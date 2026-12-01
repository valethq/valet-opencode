import type {
  AgentEvent,
  AgentInteractionRequest,
  AgentInteractionResponse,
  AgentSession,
  Logger,
  ModelContent,
  ModelOptions,
} from "@valethq/sdk";
import type { AcpClient, Guard } from "./acp";
import { currentValue, effortValue, optionValues, resolveModel } from "./models";
import { drainState, mapStop, mapUpdate, newUpdateState } from "./events";
import { parseQuestionSchema, validAnswers } from "./question-schema";

export interface SessionInit {
  client: AcpClient;
  id: string;
  cwd: string;
  model: string;
  effort?: string;
  /** opencode agent to switch to, or empty to keep its default. */
  agent: string;
  configOptions: unknown;
  reseeded: boolean;
  /** ACP MCP servers the session was opened with; reattaching after a child restart passes them again. */
  mcpServers: Record<string, unknown>[];
  log: Logger;
  /** What close() tells opencode: `session/close` keeps the saved session, `session/delete` removes it. */
  disposal: "session/close" | "session/delete";
  blobPath(id: string): string;
  /** Guards the session's tool calls; registered again when the session is replaced. */
  guard: Guard;
  /** The session was replaced by a new opencode session; valet stores its id as the resumeId. */
  onNewId(id: string): void;
  onClose(): void;
}

type Block = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export class OpencodeSession implements AgentSession {
  readonly reseeded: boolean;
  private generation: number;
  /** The session was replaced before the next turn, so that turn sends valet's reseed content. */
  private fresh = false;
  private preamble?: string;
  private lastUsed?: number;
  private effort?: string;
  private active?: {
    push(event: AgentEvent): void;
    asks: Set<() => void>;
  };

  constructor(private init: SessionInit) {
    this.reseeded = init.reseeded;
    this.generation = init.client.generation;
    this.effort = init.effort;
    this.attach();
  }

  /** Registers the guard and interaction callbacks under the current opencode session id. */
  private attach(): void {
    this.init.client.guard(this.init.id, this.init.guard);
    this.init.client.asker(this.init.id, (params) => this.askPermission(params));
    this.init.client.elicitor(this.init.id, (params) => this.askElicitation(params));
  }

  private detach(id: string): void {
    this.init.client.unlisten(id);
    this.init.client.unguard(id);
    this.init.client.unask(id);
    this.init.client.unelicit(id);
  }

  get options(): unknown {
    return this.init.configOptions;
  }

  get resumeId(): string {
    return this.init.id;
  }

  async configure(): Promise<void> {
    const { agent, model } = this.init;
    if (agent && optionValues(this.init.configOptions, "mode").includes(agent))
      await this.setOption("mode", agent);
    if (model) await this.applyModel(model, { effort: this.effort });
  }

  private async setOption(configId: string, value: string): Promise<void> {
    const r = await this.init.client.request("session/set_config_option", {
      sessionId: this.init.id,
      configId,
      value,
    });
    if (r.configOptions) this.init.configOptions = r.configOptions;
  }

  private async applyModel(id: string, options: ModelOptions): Promise<void> {
    const resolved = resolveModel(id, optionValues(this.init.configOptions, "model")) ?? id;
    if (currentValue(this.init.configOptions, "model") !== resolved) {
      try {
        await this.setOption("model", resolved);
      } catch {
        throw new Error(`model "${id}" is not available in opencode acp`);
      }
    }
    // The effort choices belong to the model just set, so they are read after it.
    const effort = effortValue(options, optionValues(this.init.configOptions, "effort"));
    if (effort !== undefined && currentValue(this.init.configOptions, "effort") !== effort)
      await this.setOption("effort", effort);
  }

  private async ready(): Promise<void> {
    const { client, cwd } = this.init;
    await client.ensure();
    if (this.generation === client.generation) return;
    const before = this.init.id;
    try {
      this.init.configOptions =
        (await client.resumeSession(before, cwd, this.init.mcpServers)).configOptions ??
        this.init.configOptions;
    } catch (e) {
      this.init.log.warn("opencode session/resume failed, starting a new session", {
        resumeId: before,
        error: String(e),
      });
      const created = await client.request("session/new", { cwd, mcpServers: this.init.mcpServers });
      this.detach(before);
      this.init.id = String(created.sessionId);
      this.init.configOptions = created.configOptions ?? this.init.configOptions;
      this.attach();
      this.init.onNewId(this.init.id);
      this.fresh = true;
    }
    await this.configure();
    this.generation = client.generation;
  }

  async setModel(model: string, options: ModelOptions): Promise<void> {
    await this.ready();
    this.effort = options.effort;
    await this.applyModel(model, options);
    this.init.model = model;
  }

  async close(): Promise<void> {
    this.detach(this.init.id);
    this.init.onClose();
    if (this.generation === this.init.client.generation)
      await this.init.client.release(this.init.id, this.init.disposal);
  }

  private askPermission(params: Record<string, unknown>): Promise<AgentInteractionResponse | undefined> {
    const active = this.active;
    if (!active) return Promise.resolve(undefined);
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const title = String(toolCall.title ?? toolCall.name ?? toolCall.kind ?? "Tool call");
    const rawOptions = Array.isArray(params.options) ? (params.options as Record<string, unknown>[]) : [];
    const options: NonNullable<AgentInteractionRequest["options"]> = rawOptions.map((option) => {
      const kind = String(option.kind ?? "");
      return {
        id: String(option.optionId ?? option.id ?? ""),
        label: String(option.name ?? option.label ?? option.optionId ?? "Choose"),
        tone: kind.startsWith("allow")
          ? ("allow" as const)
          : kind.startsWith("reject")
            ? ("deny" as const)
            : ("neutral" as const),
        ...(kind.endsWith("_once")
          ? { persistence: "once" as const }
          : kind.endsWith("_always")
            ? { persistence: "always" as const }
            : {}),
      };
    });
    return new Promise<AgentInteractionResponse | undefined>((resolve) => {
      const respond = (response: AgentInteractionResponse | undefined) => {
        if (!active.asks.delete(cancel)) return;
        resolve(response);
      };
      const cancel = () => respond(undefined);
      active.asks.add(cancel);
      active.push({
        type: "interaction",
        request: {
          kind: "permission",
          title,
          summary: title,
          callId: String(toolCall.toolCallId ?? ""),
          detail: toolCall,
          ...(options.length ? { options } : {}),
        },
        respond,
        cancel,
      });
    });
  }

  /** An `elicitation/create` form as an input interaction; the response is the elicitation result. */
  private askElicitation(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cancel: Record<string, unknown> = { action: "cancel" };
    const active = this.active;
    if (!active) return Promise.resolve(cancel);
    const schema = parseQuestionSchema(params.requestedSchema);
    if (!schema) return Promise.resolve(cancel);
    const title = String(params.message ?? "Input requested");
    return new Promise<Record<string, unknown>>((resolve) => {
      const respond = (response: AgentInteractionResponse) => {
        if (response.type === "values" && !validAnswers(schema, response.values)) return;
        if (!active.asks.delete(abort)) return;
        if (response.type === "values") resolve({ action: "accept", content: response.values });
        else if (response.type === "option" && response.optionId === "deny") resolve({ action: "decline" });
        else resolve(cancel);
      };
      const abort = () => respond({ type: "option", optionId: "cancel" });
      active.asks.add(abort);
      active.push({
        type: "interaction",
        request: {
          kind: "input",
          title,
          summary: title,
          ...(params.toolCallId !== undefined && { callId: String(params.toolCallId) }),
          inputSchema: { ...schema },
          options: [
            { id: "deny", label: "Skip", tone: "deny" },
            { id: "cancel", label: "Cancel" },
          ],
        },
        respond,
        validateResponse: (response) => response.type !== "values" || validAnswers(schema, response.values),
        cancel: abort,
      });
    });
  }

  private async promptBlocks(input: { content: ModelContent[]; preamble?: string }): Promise<Block[]> {
    const head = input.preamble?.split(/\n(?=## )/) ?? [];
    const content = await Promise.all(input.content.map((c) => this.contentBlock(c)));
    return [
      ...head.filter((t) => !!t).map((text): Block => ({ type: "text", text })),
      ...content.filter((b): b is Block => b !== undefined),
    ];
  }

  private async contentBlock(c: ModelContent): Promise<Block | undefined> {
    if (c.type === "text") return { type: "text", text: c.text };
    if (c.type !== "image") return undefined;
    if (!this.init.client.imageSupported) {
      return { type: "text", text: "[image not sent: opencode does not accept images]" };
    }
    const bytes = await Bun.file(this.init.blobPath(c.blobId)).bytes();
    return { type: "image", mimeType: c.mime, data: Buffer.from(bytes).toString("base64") };
  }

  async *prompt(
    input: Parameters<AgentSession["prompt"]>[0],
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    let blocks: Block[];
    try {
      if (signal.aborted) {
        yield { type: "finish", reason: "cancelled" };
        return;
      }
      if (input.preamble) this.preamble = input.preamble;
      await this.ready();
      const fresh = this.fresh;
      const reseed = fresh ? input.reseed : undefined;
      const content = reseed ? await reseed() : input.content;
      const preamble = reseed ? undefined : (input.preamble ?? (fresh ? this.preamble : undefined));
      blocks = await this.promptBlocks({ content, ...(preamble ? { preamble } : {}) });
    } catch (e) {
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    if (signal.aborted) {
      yield { type: "finish", reason: "cancelled" };
      return;
    }
    this.fresh = false;
    yield* this.turn(blocks, signal);
  }

  /** `/compact` is one of opencode's built-in commands, so it goes through the same session/prompt. */
  async *compact(instructions: string | undefined, signal: AbortSignal): AsyncIterable<AgentEvent> {
    try {
      await this.ready();
    } catch (e) {
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    yield* this.turn(
      [{ type: "text", text: instructions ? `/compact ${instructions}` : "/compact" }],
      signal,
    );
  }

  private async *turn(blocks: Block[], signal: AbortSignal): AsyncIterable<AgentEvent> {
    const { client, id } = this.init;
    const state = newUpdateState(this.init.log, this.lastUsed);
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    const push = (e: AgentEvent) => {
      queue.push(e);
      wake?.();
    };
    const asks = new Set<() => void>();
    this.active = { push, asks };
    client.listen(id, (u) => {
      for (const e of mapUpdate(u, state)) push(e);
    });
    const cancel = () => {
      if (this.active?.asks === asks) this.active = undefined;
      client.notify("session/cancel", { sessionId: id });
      for (const cancelAsk of asks) cancelAsk();
    };
    signal.addEventListener("abort", cancel);
    client
      .request("session/prompt", { sessionId: id, prompt: blocks })
      .then(
        (r) => {
          const usage = (r.usage ?? {}) as Record<string, number>;
          push({
            type: "usage",
            contextTokens: state.contextTokens,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          });
          for (const e of drainState(state)) push(e);
          push(
            signal.aborted
              ? { type: "finish", reason: "cancelled" }
              : { type: "finish", ...mapStop(r.stopReason) },
          );
        },
        (e: Error) => {
          for (const ev of drainState(state)) push(ev);
          push({ type: "finish", reason: "error", error: e.message });
        },
      )
      .finally(() => {
        done = true;
        wake?.();
      });
    if (signal.aborted) cancel();
    try {
      while (true) {
        const next = queue.shift();
        if (next) yield next;
        else if (done) return;
        else await new Promise<void>((r) => (wake = r));
      }
    } finally {
      this.lastUsed = state.contextTokens;
      signal.removeEventListener("abort", cancel);
      client.unlisten(id);
      if (this.active?.asks === asks) this.active = undefined;
      for (const cancelAsk of asks) cancelAsk();
    }
  }
}
