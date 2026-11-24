/** Effort levels opencode's model variants use, lowest first. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export type Effort = string;

export interface OpencodeConfig {
  command?: string[];
  /** Agent a new session starts in (opencode's `mode`, e.g. build or plan). Empty keeps opencode's own default. */
  agent?: string;
  /** Ask valet before every tool call, so its tool.call gate covers opencode's own tools. Default true. */
  gateTools?: boolean;
  denyKinds?: string[];
  /** Model for small side jobs such as session naming. No model turns them off. */
  utilityModel?: { model?: string; effort?: Effort };
}

export function spawnCommand(cfg: OpencodeConfig): string[] {
  return cfg.command?.length ? cfg.command : ["opencode", "acp"];
}
