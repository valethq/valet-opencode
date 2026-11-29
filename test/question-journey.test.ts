import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const suite = resolve(import.meta.dir, "../..");
const plugins = [
  "valet-opencode",
  "valet-agent",
  "valet-contextmanager",
  "valet-auth",
  "valet-core/plugins/http",
  "valet-core/plugins/policy",
];
const hasSuite = plugins.every((p) => existsSync(join(suite, p, "manifest.json")));

type StoredPart = {
  type: string;
  data: { kind?: string; text?: string; data?: { requestId: string; status: string; message: string } };
};
type Entry = { message: { role: string; status: string }; parts: StoredPart[] };

async function until<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  description: string,
): Promise<T> {
  const end = Date.now() + 10000;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await Bun.sleep(25);
  } while (Date.now() < end);
  throw Error(`Timed out waiting for ${description}`);
}

test.skipIf(!hasSuite)(
  "an authenticated answer resumes the waiting OpenCode turn",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "valet-question-"));
    const pluginPath = join(home, "plugins");
    mkdirSync(pluginPath);
    for (const path of plugins) {
      symlinkSync(join(suite, path), join(pluginPath, basename(path)), "junction");
    }
    const log = join(home, "fixture.jsonl");
    const command = [process.execPath, join(import.meta.dir, "fixtures/fake-acp.ts"), "--log", log];
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        pluginPaths: [pluginPath],
        plugins: {
          "valet-http": { config: { host: "127.0.0.1", port: 0 } },
          "valet-opencode": { config: { command } },
          "valet-agent": { config: { defaultModel: { provider: "opencode", model: "cpa/glm-5.3" } } },
        },
      }),
    );

    // Limit catalog discovery to the test profile, even when OpenCode is installed on the host.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"),
    );
    const cli = Bun.spawn(
      [process.execPath, join(suite, "valet-core/packages/core/src/cli.ts"), "start", "--home", home],
      {
        env: { ...env, PATH: home },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      const logPath = join(home, "logs/valet.log");
      const url = await until((): string | undefined => {
        if (cli.exitCode !== null) throw Error("Test kernel exited before listening");
        if (!existsSync(logPath)) return;
        for (const line of readFileSync(logPath, "utf8").split("\n")) {
          if (line.includes("control plane listening")) return JSON.parse(line).url;
        }
      }, "the test control plane");
      let cookie = "";
      const request = (path: string, body?: unknown, auth = true) =>
        fetch(url + path, {
          method: body === undefined ? "GET" : "POST",
          headers: { "content-type": "application/json", ...(auth && cookie ? { cookie } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      await until(
        async () => (await request("/plugins/valet-auth/status")).ok || undefined,
        "plugin activation",
      );
      const tokenPath = join(home, "data/valet-auth/setup-token");
      const token = await until(
        () => (existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : undefined),
        "owner setup",
      );
      const setup = await request("/plugins/valet-auth/setup", { token, password: crypto.randomUUID() });
      if (!setup.ok) throw Error(`Test owner setup failed: ${setup.status} ${await setup.text()}`);
      cookie = setup.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).toBeTruthy();
      const create = async (path: string, body: unknown) => {
        const res = await request(`/api/core/${path}`, body);
        expect(res.ok).toBe(true);
        return ((await res.json()) as { id: string }).id;
      };
      const projectId = await create("projects", { workspaceDir: home });
      const session = await create("sessions", { projectId });
      const other = await create("sessions", { projectId });
      const chat = `/api/core/sessions/${session}/messages`;
      const history = async () => (await (await request(chat)).json()) as Entry[];
      const answerRoute = (sid: string, rid: string) =>
        `/plugins/valet-opencode/sessions/${sid}/questions/${rid}/answer`;
      for (const answer of [{ action: "accept", content: { q0: "City" } }, { action: "cancel" }]) {
        expect(
          (await request(chat, { role: "user", parts: [{ type: "text", text: "ask:journey" }] })).ok,
        ).toBe(true);
        const card = await until(
          async () =>
            (await history())
              .flatMap((m) => m.parts)
              .find((p) => p.data.kind === "valet-opencode/question@1" && p.data.data?.status === "pending")
              ?.data.data,
          "the pending question",
        );
        expect(card.message).toBe("Location");
        const endpoint = answerRoute(session, card.requestId);
        expect([401, 403]).toContain((await request(endpoint, answer, false)).status);
        expect((await request(answerRoute(other, card.requestId), answer)).status).toBe(410);
        expect(
          (await request(endpoint, { action: "accept", content: { q0: "invalid choice" } })).status,
        ).toBe(422);
        expect((await request(endpoint, answer)).ok).toBe(true);
        expect((await request(endpoint, answer)).status).toBe(410);
        const stored = await until(async () => {
          const entries = await history();
          if (
            entries.some(
              (e) =>
                e.message.role === "assistant" &&
                e.message.status === "complete" &&
                e.parts.some((p) => p.type === "text" && p.data.text === JSON.stringify(answer)),
            )
          )
            return entries;
        }, "the same turn to echo its ACP response");
        expect(
          stored.flatMap((e) => e.parts).find((p) => p.data.data?.requestId === card.requestId)?.data.data
            ?.status,
        ).toBe(answer.action === "accept" ? "answered" : "cancelled");
      }
      const handshake = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((v) => v.method === "initialize");
      expect(handshake.params.clientCapabilities.elicitation.form).toEqual({});
    } finally {
      cli.kill();
      await cli.exited;
      rmSync(home, { recursive: true, force: true });
    }
  },
  45000,
);
