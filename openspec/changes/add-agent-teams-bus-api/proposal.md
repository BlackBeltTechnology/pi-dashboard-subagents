# Proposal

## Why

The pi-agent-dashboard change `add-agent-teams-in-process` runs team members as background children of the lead session. Its lead-side bridge is another extension in the same pi runtime. It must spawn, steer, interrupt and stop children without a lead-model tool call. Today the only way to spawn is the `Agent` tool (`extensions/agent.ts:1510-1575`). It needs a live tool call, has no per-spawn tool allowlist, loader options or isolation override, and pushes every outcome to the lead model (`extensions/orchestration.ts:250-276`). A second module instance cannot share this extension's registries, so a bus request is the only seam. The consumer contract (`agent-teams-subagents-contract` in the dashboard change) is the acceptance criteria for this change.

## What Changes

- New bus query `subagents:capabilities`: `apiVersion` (1), `features` and live `limits`.
- Each activation captures the latest `ExtensionContext` from its handler calls and drops it at the start of `session_shutdown`, before its shutdown stops run. Spawns answer `no_context` until one exists and once shutdown has begun.
- Payload envelopes match the consumer exactly: spawn `{ request: {...}, out? }`, steer `{ id, message, mode?, out? }`, interrupt `{ id, out? }`, capabilities `{ out? }`.
- New bus request `subagents:spawn` with a synchronous reply (`id`, `agentId`, `status`, `queuePosition`, or a `reason`). It reuses the background spawn path (`spawnInBackground`, `runAgentTool`) and the `before_spawn` veto. `before_spawn` patches are ignored for managed spawns. Bus children's events carry `toolCallId: "bus:<id>"`.
- Every request string, array and timer has a type and bound (e.g. `prompt` ≤ 200 000 chars, `managed.owner` ≤ 128, `cwd` ≤ 4 096, `tools` ≤ 128 entries, `timeout_s` / `idleTtlSec` ≤ 2 147 483 s, the Node timer maximum); a violation replies `invalid` naming the field. Spawn checks run in one fixed order, `unsupported` first, and only when no activation on the bus has background on (otherwise `no_context`).
- A throwing inline `extensionFactories` entry fails the run before its first prompt with `subagents:failed` `reason: "extension_load_failed"`; a `loader.skillsOverride` that throws, is malformed or returns more than 256 skills does the same with `reason: "skills_override_failed"`.
- Per-spawn options: `inline` (no agent `.md` lookup), `isolated`, `tools`, `ask: false`, optional `cwdScope`, and a whitelisted `loader` subset passed into the child resource loader.
- **Managed children** (`managed: { owner, keepAlive?, idleTtlSec? }`, `keepAlive` default `false`):
  - never pushed to the lead model and never in the mailbox;
  - excluded from `AgentControl` default coverage, and every model-initiated `AgentControl` action naming one is refused with `managed_child`;
  - outside the `maxBackgroundPending` and `maxIdleBackground` caps;
  - kept alive when idle regardless of the global idle TTL until stopped or `idleTtlSec` elapses.
  They still emit every `subagents:*` lifecycle event.
- New bus request `subagents:steer_request` (Promise reply), backed by the orchestrator steer and idle continue. Steer and interrupt act on one per-record bus phase (`prompting` from just before `subagents:started`, `settling`, `idle`, `pending-slot`), tracked by the bus layer itself: a steer while a keep-alive run settles goes to an inbox that is delivered once, in order, when the child parks; a non-keep-alive child refuses it (`not_alive`). A stop discards undelivered messages and reports `discardedMessages` on its ending event; a stop while settling reports `shutdown`, `timeout` (new `subagents:disposed` reason) or `cancel`. `IdleHandle.continueWith` keeps its public signature.
- Optional feature `interrupt`: `subagents:interrupt_request` aborts the current turn (or skips a prompt not yet sent) without a failed outcome; a keep-alive child parks idle, any other ends `completed`. It also cancels a continue still waiting for its slot (its messages return to the inbox; the re-park keeps the continue's `run`, so `idle` runs strictly increase); while a run settles it answers `not_running`. Queued steer/follow-up messages survive it. `subagents:idle` gains `aborted: true`.
- Claim rule on every new request: act only while `out` is unset and set it synchronously. A process-wide registry (`globalThis`, `Symbol.for`) scoped per bus picks the answerer: spawns go to an activation with context and background on; steer/interrupt match the exact id and go to its owner, with `not_alive` for a disposed owner and `not_found` for an unknown id. On shutdown an activation leaves the registry and its ids become bounded tombstones that answer `not_alive` after a reload and are never re-minted. Activations of sessions pi disposed without `session_shutdown` (child sessions) are retired by a liveness probe on every registry access, so the list stays bounded.
- A handler exception after claiming replies `internal_error` instead of leaving `out` unset.
- Acceptance tests pin the same-tick `completed`/`failed` → `idle` ordering per run, and that inline factory extensions keep their `tool_call`, `before_agent_start` and `input` handlers.
- Release 0.9.0 (semver minor): CHANGELOG, README section, exported types and helpers.

Purely additive for callers that do not use the new channels. No existing tool schema or setting changes; existing events gain only optional fields, and `subagents:disposed` `reason` gains the value `timeout` (managed children only).

## Capabilities

### New Capabilities

- `subagents-bus-api`: capability handshake, context capture and shutdown, `subagents:spawn`, request schemas, per-spawn options, loader whitelist and load failure, managed children, payload envelopes, bus phase, inbox and stop discard, `subagents:steer_request`, `subagents:interrupt_request` (incl. pending-continue cancel), process-wide routing, claim rule, reload tombstones and retirement of disposed sessions' activations, field and timer bounds, `internal_error`, same-tick settle guarantee, typed helpers.

### Modified Capabilities

- `background-subagents`: MODIFIED, base text kept, only the managed exception added: `Agent` background counts, `list`, `cancel "all"`, the `maxBackgroundPending` cap, the run-time limit (managed children use only their own `timeout_s`), and the one-`AgentControl`-tool dispatch (explicit managed ids refused with `managed_child`).
- `subagent-orchestration`: `ask_parent` is withheld for bus spawns with `ask: false` or without `ask`. Idle eviction (TTL and idle cap) does not apply to managed keep-alive children. Mailbox and `wait` coverage exclude managed children; these are added as new requirements because the existing ones are over the 500-character limit.
- `subagent-plugin-hooks`: `subagents:before_spawn` also runs for bus spawns, with `managed` on the payload, and is veto-only for them; it still applies to foreground and background spawns. (`subagents:idle`'s new `aborted` flag and `subagents:failed`'s new `reason` are specified in `subagents-bus-api`, because the observe-event requirement is over the length limit.)

## Impact

- Code: `extensions/agent.ts` (activation handlers, context capture, spawn request, run options for managed / tools / loader / inline / interrupt), `extensions/orchestration.ts` (managed idle keep-alive, no mailbox/push for managed, interrupted park), `extensions/background.ts` (record `managed`, filtered counts, `mintId`, `cancelRun`), `extensions/events.ts` (`subagents:failed` `reason`, `subagents:completed` `discardedMessages`), `extensions/agent-control.ts` + `extensions/background-tools.ts` (coverage filter, `managed_child` refusals), `extensions/hooks.ts` (channels, payload types, `DisposedEvent.discardedMessages`, helpers), `extensions/index.ts` (re-exports), new `extensions/bus-api.ts` (request handlers, validation, process-wide registry).
- Tests: new `extensions/__tests__/bus-api.test.ts`; additions to `orchestration-spawn.test.ts`, `agent-control.test.ts`, `plugin-hooks.test.ts`.
- Docs: `README.md` (new "Bus API for extensions" section), `CHANGELOG.md`, `extensions/AGENTS.md` and sidecar rows.
- Version: `package.json` 0.8.1 → 0.9.0.
- Downstream: pi-agent-dashboard `agent-teams` gates its in-process driver on `apiVersion >= 1` plus the required features.

## Discipline Skills

- `doubt-driven-review`: a new public cross-extension bus API that is hard to change after 0.9.0 ships.
- `security-hardening`: bus input is untrusted shape. Covers the loader whitelist, `cwdScope` override and the `extensionFactories` injection point.
- `observability-instrumentation`: new request channels.
- `systematic-debugging`: if the same-tick or claim-rule tests expose an ordering bug.
- `code-simplification`: after the managed filters land across the registry, orchestrator and `AgentControl`.
