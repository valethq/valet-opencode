import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "../src/acp";

test("ACP advertises form support and routes answers or cancellations to the originating turn", async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), "valet-acp-")), "messages");
  const noop = () => {};
  const client = new AcpClient({
    command: [process.execPath, join(import.meta.dir, "fixtures/fake-acp.ts"), "--log", logFile],
    denyKinds: [],
    gate: true,
    log: { debug: noop, info: noop, warn: noop, error: noop },
  });
  try {
    const session = await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
    const sessionId = String(session.sessionId);
    const init = JSON.parse(readFileSync(logFile, "utf8").split("\n")[0] ?? "{}");
    expect(init.params.clientCapabilities.elicitation).toEqual({ form: {} });
    const request = (mode: string) =>
      client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: `ask:${mode}` }] });
    const answer = { action: "accept", content: { q0: "City" } };
    let calls = 0;
    client.elicit(sessionId, async (params) => {
      calls++;
      expect(params.message).toBe("Location");
      return answer;
    });
    expect((await request("before-turn")).answer).toEqual({ action: "cancel" });
    client.listen(sessionId, noop);
    expect((await request("form")).answer).toEqual(answer);
    expect((await request("other")).answer).toEqual({ action: "cancel" });
    expect((await request("url")).answer).toEqual({ action: "cancel" });
    expect(calls).toBe(1);

    let signal: AbortSignal | undefined;
    client.elicit(sessionId, (_params, s) => {
      signal = s;
      return new Promise(() => {});
    });
    expect((await request("withdraw")).answer).toEqual({ action: "cancel" });
    expect(signal?.aborted).toBe(true);
    const next = Promise.withResolvers<void>();
    client.elicit(sessionId, (_params, s) => {
      signal = s;
      next.resolve();
      return new Promise(() => {});
    });
    const outstanding = request("form");
    await next.promise;
    client.notify("session/cancel", { sessionId });
    expect(signal?.aborted).toBe(true);
    expect((await outstanding).answer).toEqual({ action: "cancel" });
    expect((await request("late")).answer).toEqual({ action: "cancel" });
    client.listen(sessionId, noop);
    client.unelicit(sessionId);
    expect((await request("closed")).answer).toEqual({ action: "cancel" });
    const draining = Promise.withResolvers<void>();
    client.elicit(sessionId, (_params, s) => {
      signal = s;
      draining.resolve();
      return new Promise(() => {});
    });
    const orphan = request("form");
    await draining.promise;
    client.unlisten(sessionId);
    expect((await orphan).answer).toEqual({ action: "cancel" });
    expect(signal?.aborted).toBe(true);
  } finally {
    client.dispose();
  }
});
