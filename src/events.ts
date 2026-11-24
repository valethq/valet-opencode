import type { AgentEvent, Logger } from "@valethq/sdk";

type Obj = Record<string, unknown>;

interface Call {
  name: string;
  title?: string;
  input?: unknown;
  started: boolean;
  ran: boolean;
  ended: boolean;
}

export interface UpdateState {
  outputs: Map<string, string>;
  calls: Map<string, Call>;
  compacting: boolean;
  contextTokens?: number;
  log?: Logger;
}

export function newUpdateState(log?: Logger, contextTokens?: number): UpdateState {
  return { outputs: new Map(), calls: new Map(), compacting: false, log, contextTokens };
}

function textOf(content: unknown): string {
  const items = Array.isArray(content) ? (content as Obj[]) : [];
  return items
    .map((c) => {
      const inner = (c.type === "content" ? c.content : c) as Obj | undefined;
      return inner?.type === "text" && typeof inner.text === "string" ? inner.text : "";
    })
    .join("");
}

function chunkText(u: Obj): string {
  const c = u.content as Obj | undefined;
  return c?.type === "text" && typeof c.text === "string" ? c.text : "";
}

// Observed live: a shell call that exits 3 closes as status "completed" with the code in
// rawOutput.metadata.exit; the output text ends with an "Exit code: 3" line.
function exitCodeOf(u: Obj): number | undefined {
  const meta = ((u.rawOutput ?? {}) as Obj).metadata as Obj | undefined;
  return typeof meta?.exit === "number" ? meta.exit : undefined;
}

const isChild = (u: Obj): boolean => ((u._meta ?? {}) as Obj)["opencode/child-session"] !== undefined;

const hasInput = (v: unknown): boolean =>
  typeof v === "object" && v !== null && Object.keys(v as Obj).length > 0;

function cumulative(callId: string, full: string, state: UpdateState): AgentEvent[] {
  const prev = state.outputs.get(callId) ?? "";
  if (!full) return [];
  const delta = prev && !full.startsWith(prev) ? `\n${full}` : full.slice(prev.length);
  state.outputs.set(callId, prev + delta);
  return delta ? [{ type: "tool-update", callId, outputDelta: delta }] : [];
}

// opencode announces a call as "pending" with an empty rawInput and a bare title; the real title and input
// arrive on the first update. The start event waits for them.
function start(callId: string, call: Call): AgentEvent[] {
  if (call.started) return [];
  call.started = true;
  return [
    {
      type: "tool-start",
      callId,
      name: call.name,
      ...(call.title ? { title: call.title } : {}),
      ...(call.input === undefined ? {} : { input: call.input }),
    },
  ];
}

function mapTool(u: Obj, state: UpdateState): AgentEvent[] {
  const callId = String(u.toolCallId ?? "");
  let call = state.calls.get(callId);
  if (u.sessionUpdate === "tool_call" || !call) {
    call = { name: "tool", started: false, ran: false, ended: false };
    state.calls.set(callId, call);
    state.outputs.set(callId, "");
  }
  if (typeof u.name === "string") call.name = u.name;
  else if (typeof u.kind === "string" && call.name === "tool") call.name = u.kind;
  if (typeof u.title === "string") call.title = u.title;
  if (hasInput(u.rawInput)) call.input = u.rawInput;
  const status = u.status;
  const settled = status === "completed" || status === "failed";
  const events: AgentEvent[] = [];
  if (u.sessionUpdate === "tool_call_update" || settled) events.push(...start(callId, call));
  events.push(...cumulative(callId, textOf(u.content), state));
  if (status === "in_progress" && !call.ran) {
    call.ran = true;
    events.push({ type: "tool-update", callId, status: "running" });
  }
  if (settled && !call.ended) {
    call.ended = true;
    const exitCode = exitCodeOf(u);
    events.push({
      type: "tool-end",
      callId,
      status: status === "completed" ? "done" : "error",
      output: state.outputs.get(callId),
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }
  return events;
}

function mapInfo(u: Obj, state: UpdateState): AgentEvent[] {
  const meta = (u._meta ?? {}) as Obj;
  const compaction = meta["opencode/compaction"] as Obj | undefined;
  const events: AgentEvent[] = [];
  if (compaction) {
    const status = compaction.status;
    if (status === "started" && !state.compacting) {
      state.compacting = true;
      events.push({ type: "compaction-start" });
    } else if (status === "completed" || status === "failed") {
      // An automatic compaction can fail without a started marker, so the pair opens here.
      if (!state.compacting) events.push({ type: "compaction-start" });
      state.compacting = false;
      const message = ((compaction.error ?? {}) as Obj).message;
      events.push({
        type: "compaction-end",
        status: status === "completed" ? "completed" : "failed",
        ...(typeof message === "string" ? { error: message } : {}),
      });
    }
  }
  const retry = meta["opencode/retry"] as Obj | undefined;
  if (retry) {
    const message = ((retry.error ?? {}) as Obj).message;
    events.push({
      type: "notice",
      level: "warning",
      text: `opencode is retrying (attempt ${String(retry.attempt ?? "?")})${typeof message === "string" ? `: ${message}` : ""}`,
    });
  }
  return events;
}

export function mapUpdate(u: Obj, state: UpdateState): AgentEvent[] {
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      return isChild(u) || !chunkText(u) ? [] : [{ type: "text-delta", text: chunkText(u) }];
    case "agent_thought_chunk":
      return isChild(u) || !chunkText(u) ? [] : [{ type: "reasoning-delta", text: chunkText(u) }];
    case "tool_call":
    case "tool_call_update":
      return mapTool(u, state);
    case "session_info_update":
      return mapInfo(u, state);
    case "usage_update": {
      if (typeof u.used !== "number") return [];
      state.contextTokens = u.used;
      return [{ type: "usage", contextTokens: u.used }];
    }
    default:
      return [];
  }
}

export function mapStop(reason: unknown): {
  reason: "stop" | "cancelled" | "length" | "error";
  error?: string;
} {
  if (reason === "end_turn") return { reason: "stop" };
  if (reason === "cancelled") return { reason: "cancelled" };
  if (reason === "max_tokens" || reason === "max_turn_requests") return { reason: "length" };
  return { reason: "error", error: `stop reason: ${String(reason)}` };
}

/** Closes what a turn left open: an unfinished compaction, so valet never keeps a marker spinning. */
export function drainState(state: UpdateState): AgentEvent[] {
  if (!state.compacting) return [];
  state.compacting = false;
  return [{ type: "compaction-end", status: "failed", error: "the turn ended before compaction finished" }];
}
