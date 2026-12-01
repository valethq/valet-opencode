import {
  type AgentProvider,
  type AgentSession,
  type McpServerEntry,
  type PluginContext,
  toolEndpoint,
} from "@valethq/sdk";
import { AcpClient } from "./acp";
import { type OpencodeConfig, spawnCommand } from "./config";
import { modelLister, optionList } from "./models";
import { sessionProject } from "./session-project";
import { OpencodeSession } from "./session";
import { agent, gateTools } from "./settings";
import { createUtility } from "./utility";

export const PROVIDER_KEY = "opencode";

/** ACP's shape for an HTTP MCP server (`mcpCapabilities.http` on initialize). */
export const acpMcpServer = (e: McpServerEntry): Record<string, unknown> => ({
  type: "http",
  name: e.name,
  url: e.url,
  headers: Object.entries(e.headers).map(([name, value]) => ({ name, value })),
});

// opencode adds a session's MCP servers to its directory for the life of the process and a repeated name
// replaces the earlier one, so two sessions in one directory need two names.
const serverName = (sessionId: string) => `valet-${sessionId}`;

export function createProvider(ctx: PluginContext<OpencodeConfig>): {
  provider: AgentProvider;
  dispose(): void;
} {
  const cfg = () => ctx.config ?? {};
  const client = new AcpClient({
    command: spawnCommand(cfg()),
    denyKinds: cfg().denyKinds ?? [],
    gate: gateTools(ctx),
    log: ctx.log,
  });
  const spawned = (c: OpencodeConfig) => JSON.stringify([c.command, c.denyKinds, c.gateTools]);
  const spawnDrift = "command, denyKinds and gateTools can't change while valet runs";
  // The ACP client is spawned once: refuse a save that changes how (the pre-save veto, so applied config never
  // drifts from what is running). The config file plus a restart still changes them.
  ctx.onConfigCheck((next, prev) => {
    if (spawned(next) !== spawned(prev))
      throw new Error(`${spawnDrift}: set them in the config file and restart`);
  });
  // spec-gap: file reloads skip onConfigCheck; throwing here keeps applied config on what is running and
  // flags restartRequired. Everything else is read from ctx.config when it is used.
  ctx.onConfigChange((next, prev) => {
    if (spawned(next) !== spawned(prev)) throw new Error(`${spawnDrift}: restart valet to apply them`);
  });
  const sessions = new Set<OpencodeSession>();
  const tools = toolEndpoint(ctx.http, {
    serverName: "valet",
    version: ctx.plugin.version,
    readBlob: (blobId) => Bun.file(ctx.store.blobs.path(blobId)).bytes(),
  });
  const acpModels = async () => {
    const live = [...sessions].map((s) => optionList(s.options, "model")).find((v) => v.length);
    if (live) return live;
    const r = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    await client.release(String(r.sessionId), "session/delete");
    return optionList(r.configOptions, "model");
  };

  const provider: AgentProvider & { supportsRunnerWorktree: true } = {
    supportsRunnerWorktree: true,
    kind: "agent",
    id: PROVIDER_KEY,
    label: "OpenCode",
    icon: "opencode",
    listModels: modelLister(acpModels),
    utility: createUtility(ctx, client),
    async open(opts): Promise<AgentSession> {
      const session = ctx.store.sessions.get(opts.sessionId);
      const project = session && sessionProject(ctx, session);
      const cwd = project?.workspaceDir ?? opts.cwd;
      await client.ensure();
      const mcpServers = [
        acpMcpServer({ ...tools.expose(opts.sessionId, opts.tools), name: serverName(opts.sessionId) }),
      ];
      let id: string | undefined;
      let configOptions: unknown;
      if (opts.resumeId && client.resumeSupported) {
        try {
          configOptions = (await client.resumeSession(opts.resumeId, cwd, mcpServers)).configOptions;
          id = opts.resumeId;
        } catch (e) {
          ctx.log.warn("session/resume failed, reseeding", { resumeId: opts.resumeId, error: String(e) });
        }
      }
      if (!id) {
        const r = await client.request("session/new", { cwd, mcpServers });
        id = String(r.sessionId);
        configOptions = r.configOptions;
      }
      const guard = async (toolCall: Record<string, unknown>) => {
        const name = String(toolCall.name ?? toolCall.kind ?? "tool");
        const verdict = await opts.tools.authorize(name, toolCall.rawInput ?? {}, {
          callId: String(toolCall.toolCallId ?? ""),
        });
        return "denied" in verdict ? verdict.denied : undefined;
      };
      const oc: OpencodeSession = new OpencodeSession({
        client,
        id,
        cwd,
        model: opts.model,
        ...(opts.effort === undefined ? {} : { effort: opts.effort }),
        configOptions,
        mcpServers,
        agent: agent(ctx),
        reseeded: id !== opts.resumeId && opts.resumeId !== undefined,
        log: ctx.log,
        disposal: "session/close",
        blobPath: (blobId) => ctx.store.blobs.path(blobId),
        guard,
        onNewId: (newId) =>
          ctx.store.sessions.setProviderState(opts.sessionId, PROVIDER_KEY, {
            resumeId: newId,
            cwd,
            seeded: false,
          }),
        onClose: () => {
          sessions.delete(oc);
          tools.revoke(opts.sessionId);
        },
      });
      try {
        await oc.configure();
      } catch (error) {
        await oc.close();
        throw error;
      }
      sessions.add(oc);
      if (id !== opts.resumeId)
        ctx.store.sessions.setProviderState(opts.sessionId, PROVIDER_KEY, {
          resumeId: id,
          cwd,
          seeded: false,
        });
      return oc;
    },
  };
  return { provider, dispose: () => client.dispose() };
}
