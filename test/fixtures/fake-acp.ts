import { appendFileSync, existsSync, readFileSync } from "node:fs";

const logFile = process.argv[process.argv.indexOf("--log") + 1];
// biome-ignore lint/suspicious/noExplicitAny: loose JSON in a test fixture
type Msg = any;
const waiters = new Map<string, () => void>();
const permWaiters = new Map<number, (r: Msg) => void>();
const sessions = new Set<string>();
const current = new Map<string, Record<string, string>>();
let seq = 0;
let reqId = 1000;

const MODELS = ["cpa/glm-5.3", "cpa/kimi-k3", "opencode/big-pickle"];
const EFFORTS: Record<string, string[]> = {
  "cpa/glm-5.3": ["low", "medium", "high", "default"],
  "cpa/kimi-k3": ["low", "high", "default"],
};

const opt = (id: string, category: string, values: string[], currentValue: string) => ({
  id,
  name: id,
  category,
  type: "select",
  currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = (sid: string) => {
  const c = current.get(sid) as Record<string, string>;
  const efforts = EFFORTS[c.model as string];
  return [
    opt("model", "model", MODELS, c.model as string),
    ...(efforts ? [opt("effort", "thought_level", efforts, c.effort as string)] : []),
    opt("mode", "mode", ["build", "plan"], c.mode as string),
  ];
};

const out = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reply = (id: unknown, result: object) => out({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, message: string) => out({ jsonrpc: "2.0", id, error: { code: -32602, message } });
const update = (sessionId: string, u: object) =>
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const text = (sessionId: string, kind: string, t: string) =>
  update(sessionId, { sessionUpdate: kind, content: { type: "text", text: t } });
const log = (m: Msg) => logFile && appendFileSync(logFile, `${JSON.stringify(m)}\n`);
const lost = () => (existsSync(`${logFile}.lost`) ? readFileSync(`${logFile}.lost`, "utf8").split("\n") : []);
const content = (t: string) => [{ type: "content", content: { type: "text", text: t } }];

async function prompt(id: unknown, p: Msg) {
  const sid = p.sessionId as string;
  const input = p.prompt.map((b: Msg) => b.text).join(" ");
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  out({ jsonrpc: "2.0", method: "_opencode/noise", params: {} });
  if (input.includes("crash")) {
    // "crash and forget": the session is gone from opencode's store too.
    if (input.includes("forget")) appendFileSync(`${logFile}.lost`, `${sid}\n`);
    process.exit(1);
  }
  if (input.includes("slow")) {
    text(sid, "agent_message_chunk", "working");
    await new Promise<void>((r) => waiters.set(sid, r));
    return reply(id, { stopReason: "cancelled", usage });
  }
  if (input.includes("elicit")) {
    const rid = reqId++;
    out({
      jsonrpc: "2.0",
      id: rid,
      method: "elicitation/create",
      params: {
        sessionId: sid,
        toolCallId: "t9",
        mode: "form",
        message: "Which runner?",
        requestedSchema: {
          type: "object",
          required: ["runner"],
          properties: { runner: { type: "string", enum: ["arm64", "x64"] } },
        },
      },
    });
    const res = await new Promise<Msg>((r) => permWaiters.set(rid, r));
    text(sid, "agent_message_chunk", `elicitation:${res.result.action}`);
    return reply(id, { stopReason: "end_turn", usage });
  }
  if (input.includes("perm")) {
    const rid = reqId++;
    out({
      jsonrpc: "2.0",
      id: rid,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: {
          toolCallId: "t1",
          name: "shell",
          title: "ls",
          kind: "execute",
          rawInput: { command: "ls" },
        },
        options: [
          { optionId: "once", kind: "allow_once", name: "Allow once" },
          { optionId: "always", kind: "allow_always", name: "Always allow" },
          { optionId: "reject", kind: "reject_once", name: "Reject" },
        ],
      },
    });
    const res = await new Promise<Msg>((r) => permWaiters.set(rid, r));
    text(sid, "agent_message_chunk", `permission:${res.result.outcome.optionId}`);
    return reply(id, { stopReason: "end_turn", usage });
  }
  if (input.startsWith("/compact")) {
    const marker = (status: string, extra: object = {}) =>
      update(sid, {
        sessionUpdate: "session_info_update",
        _meta: { "opencode/compaction": { status, messageId: "m1", reason: "manual", ...extra } },
      });
    marker("started");
    marker("failed", { error: { type: "compaction.unavailable", message: "Nothing to compact yet" } });
    return reply(id, { stopReason: "end_turn" });
  }
  if (input.includes("retry")) {
    update(sid, {
      sessionUpdate: "session_info_update",
      _meta: {
        "opencode/retry": { attempt: 1, error: { type: "provider.rate-limit", message: "slow down" } },
      },
    });
    update(sid, { sessionUpdate: "session_info_update", _meta: { "opencode/retry": null } });
    return reply(id, { stopReason: "end_turn", usage });
  }
  if (input.includes("subagent")) {
    text(sid, "agent_message_chunk", "parent");
    update(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "CHILD" },
      _meta: { "opencode/child-session": { id: "ses_child", parentID: sid, depth: 1 } },
    });
    return reply(id, { stopReason: "end_turn", usage });
  }
  if (input.includes("fail")) {
    update(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "f1",
      name: "read",
      title: "read",
      kind: "read",
      status: "pending",
      rawInput: {},
    });
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "f1",
      status: "failed",
      content: content("no such file"),
    });
    return reply(id, { stopReason: "end_turn", usage });
  }
  update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  // live opencode: a bare "pending" announcement, then the real title and input on the first update
  update(sid, {
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    name: "shell",
    title: "shell",
    kind: "execute",
    status: "pending",
    rawInput: { cwd: "/tmp" },
  });
  const running = {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "in_progress",
    kind: "execute",
    title: "echo oops; exit 3",
    rawInput: { command: "echo oops; exit 3", cwd: "/tmp" },
  };
  update(sid, running);
  update(sid, running);
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "completed",
    content: [...content("oops\n"), ...content("Exit code: 3")],
    rawOutput: { metadata: { status: "completed", truncated: false, exit: 3 } },
  });
  update(sid, {
    sessionUpdate: "usage_update",
    used: 1234,
    size: 200000,
    cost: { amount: 0, currency: "USD" },
  });
  text(sid, "agent_message_chunk", input.includes("ping") ? "pong" : "ok");
  reply(id, { stopReason: "end_turn", usage });
}

function open(sessionId: string) {
  sessions.add(sessionId);
  if (!current.has(sessionId))
    current.set(sessionId, { model: "cpa/glm-5.3", effort: "default", mode: "build" });
}

async function handle(m: Msg) {
  if (m.method === undefined) return permWaiters.get(m.id)?.(m);
  log({ method: m.method, params: m.params });
  const { id, params } = m;
  switch (m.method) {
    case "initialize":
      return reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { close: {}, delete: {}, list: {}, resume: {} },
        },
        authMethods: [{ id: "opencode-login", name: "Login with opencode" }],
      });
    case "session/new": {
      const sessionId = `ses_fake${++seq}x${Date.now()}`;
      open(sessionId);
      return reply(id, { sessionId, configOptions: configOptions(sessionId) });
    }
    case "session/resume":
      if (!String(params.sessionId).startsWith("ses_fake") || lost().includes(String(params.sessionId)))
        return fail(id, `session not found: ${params.sessionId}`);
      open(params.sessionId);
      return reply(id, { configOptions: configOptions(params.sessionId) });
    case "session/close":
    case "session/delete":
      sessions.delete(params.sessionId);
      return reply(id, {});
    case "session/set_mode":
      return reply(id, {});
    case "session/set_config_option": {
      const c = current.get(params.sessionId);
      const option = c && configOptions(params.sessionId).find((o) => o.id === params.configId);
      if (!c || !option?.options.some((o) => o.value === params.value))
        return fail(id, `Invalid params: model not found: ${params.value}`);
      c[params.configId] = params.value;
      if (params.configId === "model") c.effort = "default";
      return reply(id, { configOptions: configOptions(params.sessionId) });
    }
    case "session/prompt":
      return prompt(id, params);
    case "session/cancel":
      return waiters.get(params.sessionId)?.();
    default:
      if (id !== undefined) out({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
  }
}

let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
}
