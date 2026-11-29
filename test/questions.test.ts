import { expect, test } from "bun:test";
import type { PartData, PartTypeDefinition, PluginContext, RouteAcl, RouteHandler } from "@valethq/sdk";
import { createQuestions } from "../src/questions";

const params = {
  mode: "form",
  message: "Which city?",
  requestedSchema: {
    type: "object",
    properties: { city: { type: "string", minLength: 1 } },
    required: ["city"],
  },
};
type Card = { requestId: string; status: string };

function fixture(activeMessage = true) {
  let handle!: RouteHandler;
  let acl!: RouteAcl;
  let definition!: PartTypeDefinition;
  const created: unknown[] = [];
  const cards: { messageId: string; state: Card }[] = [];
  const ctx = {
    http: {
      route(_method: string, _path: string, h: RouteHandler, opts: RouteAcl) {
        handle = h;
        acl = opts;
      },
    },
    store: {
      partTypes: {
        define(d: PartTypeDefinition) {
          definition = d;
        },
      },
      sessions: { get: () => ({ projectId: "project" }) },
      runs: { get: () => ({ status: "running" }) },
      messages: {
        list: () =>
          activeMessage
            ? [{ message: { id: "assistant", role: "assistant", status: "streaming", runId: "run" } }]
            : [],
        create: async (body: unknown) => {
          created.push(body);
          return { message: { id: "system" } };
        },
        openPart: (messageId: string, part: Extract<PartData, { type: "custom" }>) => {
          const card = { messageId, state: part.data as Card };
          cards.push(card);
          return {
            close: (_: string, updated: Extract<PartData, { type: "custom" }>) => {
              card.state = updated.data as Card;
            },
          };
        },
      },
    },
    log: { warn() {} },
  } as unknown as PluginContext;
  const broker = createQuestions(ctx);
  const submit = (sessionId: string, requestId: string, body: unknown, mime = "application/json") => {
    const url = new URL(
      "http://localhost/plugins/valet-opencode/sessions/" +
        encodeURIComponent(sessionId) +
        "/questions/" +
        requestId +
        "/answer",
    );
    const req = new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": mime },
      body: JSON.stringify(body),
    });
    return Promise.resolve(
      handle(req, {
        params: { sessionId, requestId },
        url,
        caller: { plugin: "core" },
        principal: undefined,
      }),
    );
  };
  return { broker, definition, cards, created, acl, submit };
}

test("answers are scoped to a writable session and only one valid reply resumes the question", async () => {
  const f = fixture();
  const result = f.broker.ask("ses", params, new AbortController().signal);
  const card = f.cards[0];
  if (!card) throw new Error("question card missing");
  expect(f.definition.wakes).toBe(false);
  expect(f.acl.permission).toBe("core:session.write");
  expect(
    f.acl.resource?.(new Request("http://test/plugins/valet-opencode/sessions/s%65s/questions/req/answer")),
  ).toEqual({ id: "session:ses", ancestors: ["project:project"] });
  expect(card.messageId).toBe("assistant");
  const id = card.state.requestId;
  expect((await f.submit("wrong", id, { action: "cancel" })).status).toBe(410);
  expect((await f.submit("ses", id, { action: "accept", content: { city: "" } })).status).toBe(422);
  expect((await f.submit("ses", id, { action: "cancel" }, "text/plain")).status).toBe(415);
  expect(card.state.status).toBe("pending");
  const answer = { action: "accept", content: { city: "Houston" } };
  const replies = await Promise.all([f.submit("ses", id, answer), f.submit("ses", id, answer)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 410]);
  expect(await result).toEqual(answer);
  expect(card.state.status).toBe("answered");
});

test("question arriving before assistant output uses an inert system message; abort and shutdown release all requests", async () => {
  const f = fixture(false);
  const first = new AbortController(),
    second = new AbortController();
  const one = f.broker.ask("a", params, first.signal),
    two = f.broker.ask("b", params, second.signal);
  await Promise.resolve();
  expect(f.created).toEqual([
    { sessionId: "a", role: "system", parts: [] },
    { sessionId: "b", role: "system", parts: [] },
  ]);
  first.abort();
  f.broker.dispose();
  expect(await Promise.all([one, two])).toEqual([{ action: "cancel" }, { action: "cancel" }]);
  expect(f.cards.map((c) => c.state.status)).toEqual(["cancelled", "cancelled"]);
  expect(
    (await f.submit("a", f.cards[0]?.state.requestId ?? "", { action: "accept", content: { city: "x" } }))
      .status,
  ).toBe(410);
  expect(await f.broker.ask("b", params, second.signal)).toEqual({ action: "cancel" });
});

test("unsupported forms are cancelled and a user can skip an individual valid form", async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  expect(await f.broker.ask("a", { ...params, mode: "url" }, signal)).toEqual({ action: "cancel" });
  expect(f.cards.length).toBe(0);
  const one = f.broker.ask("a", params, signal);
  expect((await f.submit("a", f.cards[0]?.state.requestId ?? "", { action: "cancel" })).status).toBe(200);
  expect(await one).toEqual({ action: "cancel" });
});
