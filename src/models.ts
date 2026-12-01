import type { ModelInfo, ModelOptions } from "@valethq/sdk";
import { type CatalogEntry, runCatalog, toModelInfo } from "./catalog";

const TTL_MS = 10 * 60_000;

type Option = { value?: unknown; name?: unknown; options?: Option[] };

function flat(list: Option[] = []): { value: string; name?: string }[] {
  return list.flatMap((o) =>
    o.options
      ? flat(o.options)
      : typeof o.value === "string"
        ? [{ value: o.value, ...(typeof o.name === "string" ? { name: o.name } : {}) }]
        : [],
  );
}

export function optionList(configOptions: unknown, configId: string): { value: string; name?: string }[] {
  const opt = (
    Array.isArray(configOptions) ? (configOptions as { id?: string; options?: Option[] }[]) : []
  ).find((o) => o.id === configId);
  return flat(opt?.options);
}

export const optionValues = (configOptions: unknown, configId: string): string[] =>
  optionList(configOptions, configId).map((o) => o.value);

export function currentValue(configOptions: unknown, configId: string): string | undefined {
  const opt = (
    Array.isArray(configOptions) ? (configOptions as { id?: string; currentValue?: unknown }[]) : []
  ).find((o) => o.id === configId);
  return typeof opt?.currentValue === "string" ? opt.currentValue : undefined;
}

/** The ACP model value for a valet model id: exact, or the one `provider/id` that ends in it. */
export function resolveModel(model: string, acpModels: string[]): string | undefined {
  if (acpModels.includes(model)) return model;
  const hits = acpModels.filter((m) => m.endsWith(`/${model}`));
  return hits.length === 1 ? hits[0] : undefined;
}

export interface EffortChoice {
  model: string;
  /** The `effort` option value to set, or undefined when the model has none to pick. */
  effort?: string;
}

/** Valet's effort onto opencode's `effort` option: unset means `default`. */
export function effortValue(options: ModelOptions, available: string[]): string | undefined {
  if (!available.length) return undefined;
  const want = options.effort ?? "default";
  return available.includes(want) ? want : undefined;
}

export function modelLister(
  acpModels: (force: boolean) => Promise<{ value: string; name?: string }[]>,
  catalog: () => Promise<Map<string, CatalogEntry>> = runCatalog,
) {
  let cache: { at: number; models: ModelInfo[] } | undefined;
  return async (force = false): Promise<ModelInfo[]> => {
    if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.models;
    const [models, entries] = await Promise.all([acpModels(force), catalog()]);
    const out = models.map((m) => toModelInfo(m.value, m.name, entries.get(m.value)));
    if (out.length) cache = { at: Date.now(), models: out };
    return out;
  };
}
