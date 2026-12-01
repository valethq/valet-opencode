import type { ModelInfo, Option, PluginContext } from "@valethq/sdk";
import type { Effort, OpencodeConfig } from "./config";

type Ctx = PluginContext<OpencodeConfig>;

/** Empty keeps opencode's own default agent. */
export const agent = (ctx: Ctx): string => ctx.config?.agent?.trim() ?? "";

/** On by default: opencode is started with every tool set to ask, and valet answers. */
export const gateTools = (ctx: Ctx): boolean => ctx.config?.gateTools ?? true;

/** The Utility model and its effort; no model (or an empty one) turns it off. */
export function utilityModel(ctx: Ctx): { model: string; effort?: Effort } | undefined {
  const v = ctx.config?.utilityModel;
  const model = v?.model?.trim() ?? "";
  if (model === "") return undefined;
  const effort = v?.effort?.trim();
  return effort ? { model, effort } : { model };
}

/** settings@2: model and effort pickers for the Utility model setting. */
export function registerSettings(
  ctx: Ctx,
  listModels: () => Promise<ModelInfo[]>,
  reloadModels: () => Promise<void>,
): void {
  ctx.scopes.define({ name: "settings", version: 2, cardinality: "many" });
  ctx.scopes.provide("settings", {
    options: {
      models: async (): Promise<Option[]> =>
        (await listModels()).map((m) => ({ value: m.id, label: m.name })),
      efforts: async ({ model }): Promise<Option[]> =>
        ((await listModels()).find((m) => m.id === model)?.efforts ?? []).map((e) => ({ value: e })),
    },
    views: {
      async auth() {
        try {
          const models = await listModels();
          const providers = new Set(models.map(({ id }) => id.split("/")[0]));
          if (providers.size === 0) return { text: "OpenCode reported no model providers", tone: "warning" };
          return { text: `Available providers: ${[...providers].sort().join(", ")}`, tone: "normal" };
        } catch {
          return { text: "Could not read OpenCode's model providers", tone: "warning" };
        }
      },
    },
    actions: { reloadModels },
  });
}
