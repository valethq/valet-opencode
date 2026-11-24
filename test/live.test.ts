import { expect, test } from "bun:test";
import { collect, fakeCtx, input } from "./helpers";

test.skipIf(process.env.VALET_LIVE_OPENCODE !== "1")(
  "live opencode acp",
  async () => {
    const h = fakeCtx({});
    try {
      const models = await h.provider.listModels();
      expect(models.length).toBeGreaterThan(0);
      const s = await h.provider.open({
        sessionId: "s1",
        cwd: process.cwd(),
        model: process.env.VALET_LIVE_OPENCODE_MODEL ?? (models[0]?.id as string),
        tools: {
          list: () => [],
          call: async () => ({ content: [] }),
          authorize: async (_n, input) => ({ input }),
        },
        signal: new AbortController().signal,
      });
      const events = await collect(s.prompt(input("reply with the word pong"), new AbortController().signal));
      const text = events.flatMap((e) => (e.type === "text-delta" ? [e.text] : [])).join("");
      expect(text.toLowerCase()).toContain("pong");
      await s.close();
    } finally {
      await h.dispose();
    }
  },
  120_000,
);
