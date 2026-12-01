import type { PluginContext, Session } from "@valethq/sdk";

declare module "@valethq/sdk" {
  interface ValetScopes {
    "session-workspace": { directory(sessionId: string): string };
    "chauffeur-workspace": { directory(sessionId: string): string };
  }
}

/** Preserve the project's identity and settings while using the session's assigned checkout. */
export function sessionProject(ctx: Pick<PluginContext, "store" | "scopes">, session: Session) {
  const project = ctx.store.projects.get(session.projectId);
  if (session.settings?.chauffeurWorktree === true) {
    if (!project) throw new Error("The isolated Runner's project is unavailable");
    return { ...project, workspaceDir: ctx.scopes.get("chauffeur-workspace").directory(session.id) };
  }
  if (!project?.settings?.sessionWorkspaces) return project;
  return { ...project, workspaceDir: ctx.scopes.get("session-workspace").directory(session.id) };
}
