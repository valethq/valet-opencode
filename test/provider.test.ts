import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, childEnv } from "../src/acp";
import { calls, collect, fakeConfig, fakeCtx, input, noTools } from "./helpers";

const noop = () => {};
const fakeCtxLog = { debug: noop, info: noop, warn: noop, error: noop };
const disposers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const d of disposers) await d();
});

test("the manifest requires the transport so ctx.http.url is set before activate", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"));
  expect(manifest.optionalRequires).toContain("transport@1");
});

function setup(extra = {}, blobs: Record<string, string> = {}) {
  const { cfg, logFile } = fakeConfig(extra);
  const h = fakeCtx(cfg, blobs);
  disposers.push(h.dispose);
  const open = (o: { resumeId?: string; model?: string; effort?: string; tools?: typeof noTools } = {}) =>
    h.provider.open({
      sessionId: "s1",
      cwd: "/x",
      model: "",
      tools: noTools,
      signal: new AbortController().signal,
      ...o,
    });
  return { ...h, cfg, logFile, open };
}

const stop = () => new AbortController().signal;

test("open, prompt maps events, setModel", async () => {
  const { open, state, logFile } = setup();
  const s = await open({ model: "cpa/kimi-k3", effort: "high" });
  expect(state["s1:opencode"]).toEqual({ resumeId: s.resumeId, cwd: "/tmp", seeded: false });
  const events = await collect(s.prompt(input("ping"), stop()));
  expect(events.map((e) => e.type)).toEqual([
    "reasoning-delta",
    "tool-start",
    "tool-update",
    "tool-update",
    "tool-end",
    "usage",
    "text-delta",
    "usage",
    "finish",
  ]);
  expect(events.find((e) => e.type === "tool-start")).toEqual({
    type: "tool-start",
    callId: "c1",
    name: "shell",
    title: "echo oops; exit 3",
    input: { command: "echo oops; exit 3", cwd: "/tmp" },
  });
  expect(events.find((e) => e.type === "tool-end")).toEqual({
    type: "tool-end",
    callId: "c1",
    status: "done",
    output: "oops\nExit code: 3",
    exitCode: 3,
  });
  expect(events.at(-2)).toEqual({ type: "usage", contextTokens: 1234, inputTokens: 10, outputTokens: 5 });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  await s.setModel?.("cpa/glm-5.3", { effort: "medium" });
  await s.setModel?.("cpa/glm-5.3", {});
  const c = calls(logFile);
  expect(c.find((x) => x.method === "session/new")?.params).toEqual({
    cwd: "/tmp",
    mcpServers: [
      expect.objectContaining({
        type: "http",
        name: "valet-s1",
        url: "http://127.0.0.1:7437/plugins/valet-opencode/mcp/s1",
      }),
    ],
  });
  expect(
    c.filter((x) => x.method === "session/set_config_option").map((x) => [x.params.configId, x.params.value]),
  ).toEqual([
    ["model", "cpa/kimi-k3"],
    ["effort", "high"],
    ["model", "cpa/glm-5.3"],
    ["effort", "medium"],
    ["effort", "default"],
  ]);
  const modelError = await s.setModel?.("nope", {}).catch((e: Error) => e.message);
  expect(modelError).toBe('model "nope" is not available in opencode acp');
  await s.close();
});

test("a bare model id resolves to the provider that has it, and models without efforts skip the option", async () => {
  const { open, logFile } = setup();
  const s = await open({ model: "kimi-k3" });
  await s.setModel?.("big-pickle", { effort: "high" });
  const sets = calls(logFile)
    .filter((x) => x.method === "session/set_config_option")
    .map((x) => [x.params.configId, x.params.value]);
  expect(sets).toEqual([
    ["model", "cpa/kimi-k3"],
    ["model", "opencode/big-pickle"],
  ]);
});

test("an effort the model does not list is left alone", async () => {
  const { open, logFile } = setup();
  await open({ model: "cpa/kimi-k3", effort: "medium" });
  expect(
    calls(logFile)
      .filter((x) => x.method === "session/set_config_option")
      .map((x) => x.params.configId),
  ).toEqual(["model"]);
});

test("the configured agent is set when the session has it", async () => {
  const { open, logFile } = setup({ agent: "plan" });
  await open();
  const sets = calls(logFile).filter((x) => x.method === "session/set_config_option");
  expect(sets.map((x) => [x.params.configId, x.params.value])).toEqual([["mode", "plan"]]);
  const none = setup({ agent: "nope" });
  await none.open();
  expect(calls(none.logFile).some((x) => x.method === "session/set_config_option")).toBe(false);
});

test("resume reattaches without replay; a missing session reseeds", async () => {
  const { open, logFile } = setup();
  const first = await open();
  const resumed = await open({ resumeId: first.resumeId });
  expect(resumed.resumeId).toBe(first.resumeId);
  expect((resumed as { reseeded?: boolean }).reseeded).toBe(false);
  expect(calls(logFile).filter((x) => x.method === "session/load")).toHaveLength(0);
  const fresh = await open({ resumeId: "ses_gone" });
  expect(fresh.resumeId).not.toBe("ses_gone");
  expect((fresh as { reseeded?: boolean }).reseeded).toBe(true);
});

test("permission policy", async () => {
  const text = async (extra: object, tools = noTools) => {
    const s = await setup(extra).open({ tools });
    const ev = await collect(s.prompt(input("perm"), stop()));
    return ev.find((e) => e.type === "text-delta");
  };
  expect(await text({})).toMatchObject({ text: "permission:once" });
  expect(await text({ denyKinds: ["execute"] })).toMatchObject({ text: "permission:reject" });
  const seen: unknown[] = [];
  const deny = {
    ...noTools,
    authorize: async (name: string, input: unknown) => {
      seen.push([name, input]);
      return { denied: "policy says no" };
    },
  };
  expect(await text({}, deny)).toMatchObject({ text: "permission:reject" });
  expect(seen).toEqual([["shell", { command: "ls" }]]);
});

test("cancel", async () => {
  const s = await setup().open();
  const ac = new AbortController();
  const p = collect(s.prompt(input("slow"), ac.signal));
  await Bun.sleep(200);
  ac.abort();
  expect((await p).at(-1)).toEqual({ type: "finish", reason: "cancelled" });
});

test("process exit fails the prompt, then the session is resumed in the restarted child", async () => {
  const { open, logFile } = setup();
  const s = await open();
  const events = await collect(s.prompt(input("crash"), stop()));
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const again = await collect(s.prompt(input("ping"), stop()));
  expect(again.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(calls(logFile).filter((x) => x.method === "session/resume")).toHaveLength(1);
}, 15_000);

test("a session lost with its child is replaced, stored, and the next turn sends valet's reseed", async () => {
  const { open, logFile, state } = setup();
  const s = await open();
  const before = s.resumeId;
  await collect(s.prompt({ ...input("ping"), preamble: "persona" }, stop()));
  const crashed = await collect(s.prompt(input("crash and forget"), stop()));
  expect(crashed.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const reseed = async () => [...input("persona").content, ...input("ping, with history").content];
  const events = await collect(s.prompt({ ...input("hello"), reseed }, stop()));
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(s.resumeId).not.toBe(before);
  expect(state["s1:opencode"]).toEqual({ resumeId: s.resumeId, cwd: "/tmp", seeded: false });
  const prompts = calls(logFile).filter((x) => x.method === "session/prompt");
  expect(((prompts.at(-1)?.params.prompt ?? []) as { text: string }[]).map((b) => b.text)).toEqual([
    "persona",
    "ping, with history",
  ]);
}, 15_000);

test("a failed tool call ends as an error", async () => {
  const s = await setup().open();
  const events = await collect(s.prompt(input("fail"), stop()));
  expect(events.filter((e) => e.type.startsWith("tool-"))).toEqual([
    { type: "tool-start", callId: "f1", name: "read", title: "read" },
    { type: "tool-update", callId: "f1", outputDelta: "no such file" },
    { type: "tool-end", callId: "f1", status: "error", output: "no such file" },
  ]);
});

test("child session output stays out of the parent's reply", async () => {
  const s = await setup().open();
  const events = await collect(s.prompt(input("subagent"), stop()));
  expect(events.filter((e) => e.type === "text-delta")).toEqual([{ type: "text-delta", text: "parent" }]);
});

test("a retry becomes a notice", async () => {
  const s = await setup().open();
  const events = await collect(s.prompt(input("retry"), stop()));
  expect(events.filter((e) => e.type === "notice")).toEqual([
    { type: "notice", level: "warning", text: "opencode is retrying (attempt 1): slow down" },
  ]);
});

test("preamble file sections are sent as separate blocks", async () => {
  const { open, logFile } = setup();
  const s = await open();
  await collect(s.prompt({ ...input("go"), preamble: "context\n## a.ts\nfoo\n## b.ts\nbar" }, stop()));
  const sent = calls(logFile)
    .filter((x) => x.method === "session/prompt")
    .map((x) => (x.params.prompt as { text: string }[]).map((b) => b.text));
  expect(sent.at(-1)).toEqual(["context", "## a.ts\nfoo", "## b.ts\nbar", "go"]);
});

test("image content is sent as an ACP image block with the blob's bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "blob-"));
  const path = join(dir, "pic.png");
  await Bun.write(path, new Uint8Array([1, 2, 3]));
  const { open, logFile } = setup({}, { blb_1: path });
  const s = await open();
  const events = await collect(
    s.prompt(
      {
        content: [
          { type: "text", text: "see" },
          { type: "image", mime: "image/png", blobId: "blb_1" },
        ],
      },
      stop(),
    ),
  );
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  const sent = calls(logFile).filter((x) => x.method === "session/prompt");
  expect(sent.at(-1)?.params.prompt).toEqual([
    { type: "text", text: "see" },
    { type: "image", mimeType: "image/png", data: "AQID" },
  ]);
});

test("an unreadable image fails the prompt instead of dropping it", async () => {
  const s = await setup().open();
  const events = await collect(
    s.prompt({ content: [{ type: "image", mime: "image/png", blobId: "blb_missing" }] }, stop()),
  );
  expect(events).toEqual([{ type: "finish", reason: "error", error: 'unknown blob "blb_missing"' }]);
});

test("rpc errors carry data", async () => {
  const { cfg } = fakeConfig();
  const client = new AcpClient({
    command: cfg.command as string[],
    denyKinds: [],
    gate: false,
    log: fakeCtxLog,
  });
  disposers.push(async () => client.dispose());
  const { sessionId } = await client.request("session/new", { cwd: "/tmp", mcpServers: [] });
  const message = await client
    .request("session/set_config_option", { sessionId, configId: "model", value: "x" })
    .catch((e: Error) => e.message);
  expect(message).toBe("Invalid params: model not found: x");
});

test("spawn settings are refused before the save", async () => {
  const { cfg, ctx, reconfigure } = setup();
  await reconfigure({ ...cfg, agent: "plan" });
  await expect(reconfigure({ ...cfg, agent: "plan", denyKinds: ["execute"] })).rejects.toThrow(
    "set them in the config file and restart",
  );
  await expect(reconfigure({ ...cfg, gateTools: false })).rejects.toThrow("set them in the config file");
  expect(ctx.config.denyKinds).toEqual(cfg.denyKinds);
  await reconfigure({ ...cfg, agent: "build" });
  expect(ctx.config.agent).toBe("build");
});

test("/compact is a turn that reports the compaction start and end", async () => {
  const { open } = setup();
  const s = await open();
  if (!s.compact) throw new Error("opencode session should support compact");
  const events = await collect(s.compact("keep the todo list", stop()));
  expect(events).toContainEqual({ type: "compaction-start" });
  expect(events).toContainEqual({
    type: "compaction-end",
    status: "failed",
    error: "Nothing to compact yet",
  });
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
});

test("utility completes in a throwaway plan-agent session, deleted afterwards", async () => {
  const { provider, logFile } = setup({ utilityModel: { model: "cpa/kimi-k3", effort: "low" } });
  expect(provider.utility?.model()).toBe("cpa/kimi-k3");
  const out = await provider.utility?.complete({ system: "Say pong.", prompt: "ping" }, stop());
  expect(out).toBe("pong");
  const c = calls(logFile);
  expect(
    c.filter((x) => x.method === "session/set_config_option").map((x) => [x.params.configId, x.params.value]),
  ).toEqual([
    ["mode", "plan"],
    ["model", "cpa/kimi-k3"],
    ["effort", "low"],
  ]);
  const sent = c.find((x) => x.method === "session/prompt")?.params.prompt as { text: string }[];
  expect(sent[0]?.text).toContain("Say pong.");
  expect(sent[0]?.text).toContain("ping");
  expect(c.at(-1)?.method).toBe("session/delete");
});

test("utility is off without a model", async () => {
  const { provider } = setup();
  expect(provider.utility?.model()).toBeUndefined();
  await expect(provider.utility?.complete({ system: "s", prompt: "p" }, stop())).rejects.toThrow(
    "no utility model",
  );
});

test("utility rejects when the model is unavailable", async () => {
  const { provider } = setup({ utilityModel: { model: "nope" } });
  await expect(provider.utility?.complete({ system: "s", prompt: "p" }, stop())).rejects.toThrow(
    'model "nope" is not available',
  );
});

test("closing a session closes it in opencode and keeps it saved", async () => {
  const { open, logFile } = setup();
  const s = await open();
  await s.close();
  expect(calls(logFile).at(-1)).toMatchObject({ method: "session/close", params: { sessionId: s.resumeId } });
});

test("the provider names the opencode logo for UIs", () => {
  expect((setup().provider as { icon?: string }).icon).toBe("opencode");
});

test("gating starts opencode with every tool set to ask, keeping any inline rules", () => {
  expect(childEnv({ A: "1" }, false)).toEqual({ A: "1" });
  expect(JSON.parse(childEnv({}, true).OPENCODE_CONFIG_CONTENT as string)).toEqual({
    permission: { "*": "ask", question: "allow", subagent: "deny" },
  });
  const kept = childEnv(
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "x/y", permission: { bash: "deny" } }) },
    true,
  );
  expect(JSON.parse(kept.OPENCODE_CONFIG_CONTENT as string)).toEqual({
    model: "x/y",
    permission: { "*": "ask", question: "allow", subagent: "deny", bash: "deny" },
  });
  expect(childEnv({ OPENCODE_CONFIG_CONTENT: "{broken" }, true).OPENCODE_CONFIG_CONTENT).toContain(
    '"*":"ask"',
  );
});

test("elicitation/create becomes an input interaction and accept carries the form values", async () => {
  const { open } = setup();
  const s = await open();
  const events: import("@valethq/sdk").AgentEvent[] = [];
  for await (const e of s.prompt(input("elicit"), stop())) {
    if (e.type === "interaction") {
      expect(e.validateResponse?.({ type: "values", values: { runner: "mips" } })).toBe(false);
      void e.respond({ type: "values", values: { runner: "arm64" } });
    }
    events.push(e);
  }
  const ix = events.find((e) => e.type === "interaction");
  if (ix?.type !== "interaction") throw new Error("expected an interaction");
  expect(ix.request).toMatchObject({
    kind: "input",
    title: "Which runner?",
    callId: "t9",
    inputSchema: { type: "object" },
    options: [
      { id: "deny", label: "Skip", tone: "deny" },
      { id: "cancel", label: "Cancel" },
    ],
  });
  expect(events.some((e) => e.type === "text-delta" && e.text === "elicitation:accept")).toBe(true);
});

test("a declined elicitation answers decline", async () => {
  const { open } = setup();
  const s = await open();
  const events: import("@valethq/sdk").AgentEvent[] = [];
  for await (const e of s.prompt(input("elicit"), stop())) {
    if (e.type === "interaction") void e.respond({ type: "option", optionId: "deny" });
    events.push(e);
  }
  expect(events.some((e) => e.type === "text-delta" && e.text === "elicitation:decline")).toBe(true);
});

test("aborting a turn cancels its pending ACP form", async () => {
  const { open, logFile } = setup();
  const session = await open();
  const controller = new AbortController();
  const events: import("@valethq/sdk").AgentEvent[] = [];
  for await (const event of session.prompt(input("elicit"), controller.signal)) {
    if (event.type === "interaction") controller.abort();
    events.push(event);
  }
  expect(events.at(-1)).toEqual({ type: "finish", reason: "cancelled" });
  expect(events).toContainEqual({ type: "text-delta", text: "elicitation:cancel" });
  expect(calls(logFile)).toContainEqual({
    method: "session/cancel",
    params: { sessionId: session.resumeId },
  });
});
