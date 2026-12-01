# valet-opencode

`inference@1` agent provider `opencode`, built on OpenCode's ACP server (`opencode acp`, JSON-RPC over stdio).

A [valet](https://github.com/valethq/valet-core) plugin. Imports `@valethq/sdk` only. It uses whatever providers and models `opencode` already has (`opencode auth login`, `~/.config/opencode/opencode.json`), so there is no API key in valet.

For local development, check out the matching SDK source in the sibling `valet-core` directory and run `bun install --frozen-lockfile`. [Valet Core source](https://github.com/pyhuee/valet-core/tree/3f6f15d0ecf1dbbc6b7a052c8988e74db095a27c)

## How it works

- One long-lived `opencode acp` child serves every session. `open()` creates a session (`session/new`) or reattaches one (`session/resume`), and the remote id is stored as `resumeId`. If a restarted child loses the remote session, a fresh session replaces it and receives Valet's current preamble, bounded history and current message through `reseed`.
- OpenCode permissions and ACP questions appear as Valet interactions. A user with session write access can answer the form, skip it, or cancel it. Cancelling a run closes its pending requests.
- Models are ACP's `model` option, listed as `provider/model`. Effort is the separate `effort` option, which opencode offers only for models with variants. Valet's unset effort maps to opencode's `default`. `listModels` merges ACP's list with `opencode api GET /api/model` for display names, context windows and image support, and falls back to defaults when that call fails.
- Abort calls `session/cancel`; the child stays up for the next turn. `compact()` sends `/compact`; opencode reports it as a `session_info_update` marker.
- Subagent (child session) updates are dropped from the reply text. Their tool calls still show.
- Each session's valet tools are served over MCP under the name `valet-<sessionId>`. opencode shares MCP servers across sessions in one directory and a repeated name replaces the earlier one, so a shared name would send one session's calls to another.

## Tool gating

By default the child starts with `OPENCODE_CONFIG_CONTENT={"permission":{"*":"ask"}}`, so opencode asks before every tool call. Each request goes through valet's `tool.call` gate and a denial rejects it. Rules already in `OPENCODE_CONFIG_CONTENT` are kept and win over the `*` default. Calls that opencode's own config explicitly allows or denies in a project `opencode.json` never reach the gate: opencode applies that file first and only asks about the rest.

opencode reaches MCP tools through its `execute` tool, so a valet tool call arrives as a request for `execute`. Valet gates the underlying call in `ToolSurface.call` too, so it is checked twice.

Set `gateTools` to `false` to leave opencode's own permission rules alone.

## Config

Settings are this plugin's config (`plugins.valet-opencode.config`). The UI edits them through core.

| Key            | Meaning                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------- |
| `agent`        | opencode agent a session starts in (`build`, `plan`, ...). Empty keeps opencode's default.                          |
| `utilityModel` | `{ model, effort }` for side jobs such as naming sessions, run in the read-only `plan` agent. Unset turns them off. |
| `gateTools`    | Default `true`. Starts opencode with every tool set to ask. Needs a restart.                                        |
| `denyKinds`    | ACP tool kinds refused when opencode asks, e.g. `["execute"]`. Needs a restart.                                     |
| `command`      | ACP child command. Default `["opencode", "acp"]`. Needs a restart.                                                  |

## Tests

`bun test` runs against a fake ACP child (`test/fixtures/fake-acp.ts`) whose message shapes were captured from `opencode acp` 2.3.2. A live test against the real child is skipped unless `VALET_LIVE_OPENCODE=1`.
