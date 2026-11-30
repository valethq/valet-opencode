import { tmpdir } from "node:os";
import type { PluginContext, UtilityModel } from "@valethq/sdk";
import type { AcpClient } from "./acp";
import type { OpencodeConfig } from "./config";
import { OpencodeSession } from "./session";
import { utilityModel } from "./settings";

const RULES = "Reply with the answer only. Do not use tools.";

/** Side jobs run in a throwaway ACP session in the temp dir, in opencode's read-only plan agent, then delete it. */
export function createUtility(ctx: PluginContext<OpencodeConfig>, client: AcpClient): UtilityModel {
  return {
    model: () => utilityModel(ctx)?.model,
    async complete(req, signal) {
      const picked = utilityModel(ctx);
      if (!picked) throw new Error("no utility model is configured");
      const { model, effort } = picked;
      const cwd = tmpdir();
      await client.ensure();
      const created = await client.request("session/new", { cwd, mcpServers: [] });
      const session = new OpencodeSession({
        client,
        id: String(created.sessionId),
        cwd,
        model,
        ...(effort === undefined ? {} : { effort }),
        agent: "plan",
        configOptions: created.configOptions,
        mcpServers: [],
        reseeded: false,
        log: ctx.log,
        disposal: "session/delete",
        blobPath: (id) => ctx.store.blobs.path(id),
        guard: async () => "side jobs run without tools",
        onNewId: () => {},
        onClose: () => {},
      });
      try {
        await session.configure();
        let text = "";
        const content = [{ type: "text" as const, text: `${req.system}\n${RULES}\n\n${req.prompt}` }];
        for await (const ev of session.prompt({ content }, signal)) {
          if (ev.type === "text-delta") text += ev.text;
          if (ev.type === "finish" && ev.reason !== "stop")
            throw new Error(ev.error ?? `utility call ended: ${ev.reason}`);
        }
        return text.trim();
      } finally {
        await session.close();
      }
    },
  };
}
