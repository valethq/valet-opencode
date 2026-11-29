import { type PartData, type PluginContext, sessionResource } from "@valethq/sdk";
import type { Obj } from "./acp";
import { parseQuestionSchema, type QuestionSchema, validAnswers } from "./question-schema";

const kind = "valet-opencode/question@1";

type Pending = {
  sessionId: string;
  schema: QuestionSchema;
  finish(answer: Obj): boolean;
};

const problem = (status: number, message: string) => Response.json({ error: { message } }, { status });

export function createQuestions(ctx: PluginContext) {
  const pending = new Map<string, Pending>();
  let disposed = false;
  ctx.store.partTypes.define({
    id: kind,
    description: "A question awaiting a response in an OpenCode turn.",
    schema: {
      type: "object",
      required: ["requestId", "status", "message", "requestedSchema"],
      properties: {
        requestId: { type: "string" },
        status: { enum: ["pending", "answered", "cancelled"] },
        message: { type: "string" },
        requestedSchema: { type: "object" },
      },
    },
    view: { collapsed: false },
    wakes: false,
  });

  ctx.http.route(
    "POST",
    "/sessions/:sessionId/questions/:requestId/answer",
    async (req, { params }) => {
      if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
        return problem(415, "Send a JSON response.");
      const body: unknown = await req.json().catch(() => null);
      const question = pending.get(params.requestId ?? "");
      if (!question || question.sessionId !== params.sessionId)
        return problem(410, "This question is no longer awaiting an answer.");
      if (!body || typeof body !== "object" || !("action" in body)) return problem(400, "Invalid response.");
      let response: Obj;
      if (body.action === "cancel") response = { action: "cancel" };
      else if (body.action === "accept" && "content" in body && validAnswers(question.schema, body.content))
        response = { action: "accept", content: body.content };
      else return problem(422, "The answer does not match the requested fields.");
      return question.finish(response)
        ? Response.json({ ok: true })
        : problem(500, "Could not save the response.");
    },
    {
      permission: "core:session.write",
      resource: (req) => {
        const raw = new URL(req.url).pathname.split("/").filter(Boolean).at(-4);
        return sessionResource(ctx, decodeURIComponent(raw ?? ""));
      },
    },
  );

  const ask = async (sessionId: string, params: Obj, signal: AbortSignal): Promise<Obj> => {
    const cancel = { action: "cancel" };
    const schema = parseQuestionSchema(params.requestedSchema);
    const message = params.message;
    if (disposed || signal.aborted || params.mode !== "form" || !schema || typeof message !== "string")
      return cancel;
    const requestId = crypto.randomUUID();
    const part = (status: "pending" | "answered" | "cancelled"): PartData => ({
      type: "custom",
      kind,
      title: "Question",
      text: message,
      data: { requestId, status, message, requestedSchema: schema },
    });
    try {
      const recent = ctx.store.messages.list(sessionId, { limit: 1 })[0]?.message;
      let messageId: string;
      if (
        recent?.role === "assistant" &&
        recent.status === "streaming" &&
        recent.runId &&
        ctx.store.runs.get(recent.runId)?.status === "running"
      ) {
        messageId = recent.id;
      } else {
        const created = await ctx.store.messages.create({ sessionId, role: "system", parts: [] });
        if ("cancelled" in created) return cancel;
        messageId = created.message.id;
      }
      const writer = ctx.store.messages.openPart(messageId, part("pending"));
      return new Promise<Obj>((resolve) => {
        const finish = (answer: Obj): boolean => {
          if (!pending.delete(requestId)) return false;
          signal.removeEventListener("abort", abort);
          try {
            writer.close("complete", part(answer.action === "accept" ? "answered" : "cancelled"));
            resolve(answer);
            return true;
          } catch (error) {
            ctx.log.warn("could not close OpenCode question", { error: String(error) });
            resolve(cancel);
            return false;
          }
        };
        const abort = () => finish(cancel);
        pending.set(requestId, { sessionId, schema, finish });
        signal.addEventListener("abort", abort, { once: true });
        if (disposed || signal.aborted) abort();
      });
    } catch (error) {
      ctx.log.warn("could not display OpenCode question", { error: String(error) });
      return cancel;
    }
  };
  return {
    ask,
    dispose() {
      disposed = true;
      for (const question of pending.values()) question.finish({ action: "cancel" });
    },
  };
}
