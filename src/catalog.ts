import type { ModelInfo } from "@valethq/sdk";

export interface CatalogEntry {
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  input?: ("text" | "image")[];
  efforts?: string[];
}

type Obj = Record<string, unknown>;

/** Reads opencode's `/api/model` response into entries keyed by `provider/model`. */
export function parseCatalog(json: unknown): Map<string, CatalogEntry> {
  const data = (json as Obj | undefined)?.data;
  const out = new Map<string, CatalogEntry>();
  for (const m of Array.isArray(data) ? (data as Obj[]) : []) {
    if (typeof m.providerID !== "string" || typeof m.modelID !== "string") continue;
    const limit = (m.limit ?? {}) as Obj;
    const input = (((m.capabilities ?? {}) as Obj).input ?? []) as unknown[];
    const variants = (Array.isArray(m.variants) ? (m.variants as Obj[]) : []).flatMap((v) =>
      typeof v.id === "string" ? [v.id] : [],
    );
    out.set(`${m.providerID}/${m.modelID}`, {
      ...(typeof m.name === "string" ? { name: m.name } : {}),
      ...(typeof limit.context === "number" ? { contextWindow: limit.context } : {}),
      ...(typeof limit.output === "number" ? { maxOutputTokens: limit.output } : {}),
      input: input.includes("image") ? ["text", "image"] : ["text"],
      ...(variants.length ? { efforts: variants } : {}),
    });
  }
  return out;
}

const DEFAULT_WINDOW = 200_000;
const DEFAULT_OUTPUT = 32_000;

/** `provider/Name` in ACP's display name drops the provider half when the id already says it. */
export function displayName(
  id: string,
  acpName: string | undefined,
  entry: CatalogEntry | undefined,
): string {
  if (entry?.name) return entry.name;
  if (acpName === undefined) return id;
  const prefix = `${id.split("/")[0]}/`;
  return acpName.startsWith(prefix) ? acpName.slice(prefix.length) : acpName;
}

export function toModelInfo(
  id: string,
  acpName: string | undefined,
  entry: CatalogEntry | undefined,
): ModelInfo {
  return {
    id,
    name: displayName(id, acpName, entry),
    contextWindow: entry?.contextWindow ?? DEFAULT_WINDOW,
    maxOutputTokens: entry?.maxOutputTokens ?? DEFAULT_OUTPUT,
    input: entry?.input ?? ["text", "image"],
    reasoning: !!entry?.efforts?.length,
    ...(entry?.efforts?.length ? { efforts: entry.efforts } : {}),
  };
}

/** `opencode api GET /api/model` through the CLI, so credentials stay with opencode. Empty when it fails. */
export async function runCatalog(command: string[] = ["opencode", "api", "GET", "/api/model"]) {
  try {
    const proc = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), 10_000);
    try {
      const text = await new Response(proc.stdout).text();
      if ((await proc.exited) !== 0) return new Map<string, CatalogEntry>();
      return parseCatalog(JSON.parse(text));
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return new Map<string, CatalogEntry>();
  }
}
