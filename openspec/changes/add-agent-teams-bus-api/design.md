# Design

## Context

Consumer: pi-agent-dashboard change `add-agent-teams-in-process`. Acceptance criteria: its `agent-teams-subagents-contract` spec, `design.md` § "Required upstream API" and D2, and `tasks.md` §1 (1.2–1.10, 1.12). Its lead bridge shares the lead session's `pi.events` bus with this extension. It cannot import our registries: a second module instance has its own state. So the only seam is a bus request with a mutable payload that a handler fills synchronously. That is the existing `subagents:list` / `subagents:get` pattern (handlers `extensions/agent.ts:2717-2736`, helpers `extensions/hooks.ts:298-317`).

Current mechanisms this change reuses (verified in code, v0.8.1 `d1b5939`). "pi" paths are relative to the installed `node_modules/@earendil-works/pi-coding-agent/dist/`; "pi-agent-core" paths to `node_modules/@earendil-works/pi-agent-core/dist/`.

| Mechanism | Where |
|---|---|
| Activation, per-activation registries (`controls`, `background`, `orchestrator`) | `agent.ts:2674-2692` |
| Background spawn path: pending cap, record wiring, `runAgentTool` unawaited, synchronous `queuePosition` | `agent.ts:1588-1716` (`spawnInBackground`), cap at `agent.ts:1598-1613` |
| `Agent.execute`: cwd resolve → `before_spawn` → background branch | `agent.ts:1544-1570` |
| `before_spawn` emit, veto, patch (prompt/model/description) | `hooks.ts:262-281` |
| `.md` resolution, frontmatter `tools` / `inherit_context` | `agent.ts:1878-1887`, `agent.ts:2230-2237`, `agent.ts:2311-2320` |
| Model-facing `isolated` gated by `exposeInheritanceInTool` | `settings.ts:340-345` |
| Child resource loader (`noSkills: true`, `extensionsOverride` strips settlement handlers) | `agent.ts:558-595` |
| pi applies `extensionsOverride` to inline factory extensions too | pi `core/resource-loader.js:418,561-563` |
| `ask_parent` given iff `runOpts.ask` set | `agent.ts:2268`, `agent.ts:1660-1672` |
| `ctx` uses inside a run (model runtime, model, thinking level, inheritance) | `agent.ts:1795-1806`, `agent.ts:2237`, `agent.ts:2268-2292` |
| Run loop: `prompt` → stop check → `runOutcome` (emits `completed`/`failed`) → `keepAlive` → `parkIdle` → `onIdle` | `agent.ts:2552-2580`, `parkIdle` `agent.ts:2503-2550` |
| Global keep-alive predicate (`backgroundIdleTtlSec > 0 && maxIdleBackground > 0`) | `agent.ts:1649` |
| Orchestrator `runEnded`: finish, persist, mailbox `announce`, idle park, TTL timer, `idle` emit, cap | `orchestration.ts:296-314`, cap `orchestration.ts:188-195` |
| Push to lead model (`pi.sendMessage` followUp + triggerTurn) | `orchestration.ts:250-276` |
| Steer / idle continue | `orchestration.ts:336-343`, `orchestration.ts:536-556` |
| Default `wait` coverage | `orchestration.ts:423-424`, `agent-control.ts:119-124` |
| `AgentControl` dispatch | `agent-control.ts:426-448` |
| `list`, `cancel ids:"all"` | `background-tools.ts:323`, `background-tools.ts:383-387` |
| Stop: `subagents:stop` → `controls.stop` → `requestStop` (idle → dispose) | `agent.ts:2737-2743`, `agent.ts:1846-1857`, `agent.ts:885-905` |
| Stop outcome = `subagents:completed` with `details.status: "stopped"` | `agent.ts:2055-2077` |
| Session shutdown (background on only) | `agent.ts:2708-2713` |
| Concurrency semaphore (module-level) | `agent.ts:713-719`, dispatch `agent.ts:771-792` |
| pi bus: `emit` → `EventEmitter.emit`; handlers run synchronously up to their first `await` | pi `core/event-bus.js:5-17` |
| `lookup`: exact id, exact `agentId`, else unique prefix of either | `background.ts:272-282` |
| Background id minting (`bg-` + 6 hex, re-drawn on collision) | `background.ts:165-176` |
| `isPersistedRun`: id appears in this session's `subagents:run` entries | `agent-control.ts:222-236` |
| `onGuarded` logs and swallows a handler throw (leaves `out` unset) | `hooks.ts:246-256` |
| Non-string or blank `cwd` → parent cwd, unchecked | `cwd.ts:55-56` |
| `failWith` (emits `subagents:failed`), `stopWith` (queued/running stop → `completed` `stopped`), `finally` (slot release, session dispose) | `agent.ts:2031-2048`, `agent.ts:2055-2077`, `agent.ts:2587-2605` |
| Idle continue: `continueWith` takes a slot promise, `parkIdle` awaits it | `agent.ts:2512-2528`, `agent.ts:2538` |
| pi runs one extension's handlers for an event in registration order, awaiting each | pi `core/extensions/loader.js:213-218` (push), `core/extensions/runner.js:813-818` |
| `pi.events` is a per-extension wrapper; each child loader makes its own bus | pi `core/extensions/loader.js:417-427`, `core/resource-loader.js:244`; `createChildLoader` passes no bus (`agent.ts:558-568`) |
| Reload invalidation drops an extension's bus subscriptions | pi `core/extensions/loader.js:141-150` |
| Throwing inline factory → loader `errors` entry with path `<inline:…>` | pi `core/resource-loader.js:871-889`, merged at `core/resource-loader.js:512-514` |
| `input` handlers run on `prompt` and on `steer`/`followUp` | pi `core/agent-session.js:1534`, `core/agent-session.js:1690` |
| `abort()` keeps steer/followUp queues; only `reset`/`clearQueue` empty them; next run drains them | pi `core/agent-session.js:1905-1917`, `core/agent-session.js:1878-1882`; pi-agent-core `agent.js:218-220`, `agent.js:229-242`, `agent.js:331-338` |
| `toolCallId` is a pass-through on `entry`/`delta`/`retry` (`""` when unknown); the dashboard bridge keys these channels on `agentId` | `events.ts:184,207,399-411`, `README.md:851`; pi-agent-dashboard `packages/subagents-plugin/src/bridge/index.ts:56-57` |

## Goals / Non-Goals

**Goals:**
- An in-process extension can create, steer, interrupt and stop background children without a lead tool call.
- Managed children stay invisible to the lead model, while the dashboard dock still works.
- Purely additive for every existing caller.

**Non-Goals:**
- Team semantics (identity, mailboxes, tasks): owned by agent-teams.
- Persistence across reload.
- New dashboard frames.
- A stop channel other than `subagents:stop`.
- Exposing managed children to the `Agent` tool.

## Decisions

### D1. One new module `extensions/bus-api.ts`, wired from `activate`, plus a process-wide request registry

`registerBusApi(pi, { controls, background, orchestrator, ctxRef })` subscribes the four request channels. Channel names join `SUBAGENT_CHANNELS`; payload types join `hooks.ts`. Run state (registries, orchestrator, context) stays per activation, in the `activate` closure, which matches the rule at `agent.ts:1721-1725`. Handlers do not rely on `onGuarded`'s swallow (`hooks.ts:246-256`); see D12.

**Process-wide request registry.** Routing needs facts about the *other* activations on the bus, and two activations may be two module instances, so closures and module state cannot see each other. One registry lives at `globalThis[Symbol.for("pi-dashboard-subagents.bus")]` (`Symbol.for` is process-wide; module identity is not), created on first use:
- `activations`: list in `activate` order of `{ token, busId, hasContext, hasRegistry, disposed, probe, steer, interrupt }`. `steer(id, message, mode)` / `interrupt(id)` run that activation's phase dispatch (D7) on its own managed child and return the reply Promise; the claimer of an id request calls the owner's (C6). `hasRegistry` = background on (`agent.ts:2679-2692`). `hasContext` mirrors `ctxRef.current` (D2). `disposed` is set at the start of `session_shutdown` (D2); the entry is removed at the end of it (D17), or when `probe()` fails (D18).
- `managedIds: Map<id, token>`: every bus-spawned short id of a listed activation → its owner. At the end of `session_shutdown` the owner's entries move to `tombstones` (D17).
- `tombstones: Map<id, true>`: ids of removed activations, insertion-ordered, bounded to the newest 1 000 (D17).

**Bus scoping.** One process hosts several buses: each child loader makes its own (pi `core/resource-loader.js:244`; `agent.ts:558-568` passes none), and this extension may load in children. `pi.events` is a per-extension wrapper (pi `core/extensions/loader.js:417-427`), so its identity does not name the bus. At `activate`, each activation subscribes a private `subagents:_bus_join` handler that fills `busId` when unset, then emits `subagents:_bus_join {}` synchronously: an activation already on the bus answers with its `busId`; otherwise the new one mints one. Every rule below compares only activations with the same `busId`.

**Answerer rules** (on top of the claim rule, D6). *Capable* = `hasContext && hasRegistry && !disposed`.
- `spawn`: the first capable activation whose handler runs answers. An incapable activation never claims while a capable one is on its bus. Only when none is capable does the first activation to run answer, running the D3 order: steps 1–3 (`unsupported` only when no activation on the bus has a registry, request fields, model) and only when they pass, `no_context` (step 4). Step 1 is evaluated bus-wide, not for the answerer alone: with A (background off) running before B (registry, no context yet), A answers `no_context`, because B's missing context is transient and `unsupported` would make the consumer fail closed for the whole session.
- `capabilities`: the first activation with a registry that is not disposed; when none exists, the first to run answers `features: []`.
- `steer_request` / `interrupt_request`: claim first, then read the payload (C6). The first non-disposed activation on the bus to run claims, picked from activation state alone, without reading `id`; inside its D12 guard it validates (D11) and matches the exact `id` against `managedIds` only, never `background.lookup` (prefix and `agentId` matching, `background.ts:272-282`). A live owner on the bus: the claimer calls the owner entry's `steer` / `interrupt` and returns its Promise. Otherwise: `invalid` for a bad request, `not_alive` for an id whose owner is disposed or that is tombstoned, else `not_found` (unknown id, or owned on another bus). When every activation on the bus is disposed, the first to run claims and answers `not_alive` for any valid id (`invalid` still wins), because no live activation could run it.
- Tombstones are matched by id alone, never by `busId`: a reload makes a new bus join, so the new activation may mint a new `busId` (D17).
- A handler of an activation already removed from `activations` (D17) answers only when no listed activation shares its `busId`, by the rules above (spawn `no_context` after steps 1–3, capabilities `features: []`, id requests `not_alive` / `not_found`), so `out` is never left unset while the extension is present. The `isPersistedRun` session-entry check (`agent-control.ts:222-236`) is not used for bus requests: in a session with two activations it made the non-owner answer `not_alive` for a live child after its first persisted run.
- Bus steer and interrupt therefore address only managed children (every bus spawn is managed, D3). Non-managed ids answer `not_found`.

A stale activation invalidated by reload loses its bus subscriptions (pi `core/extensions/loader.js:141-150`), so it never answers; its ids answer `not_alive` through the tombstones (D17). Every registry access first prunes activations whose liveness probe fails (D18), so the rules above only ever see live activations.

*Alternatives:* inline the handlers in `activate` — rejected: `agent.ts` is already 2.7k lines, and the handlers need their own unit tests against a fake bus. Per-activation ownership with "leave `out` unset on a miss" (the first draft) — rejected: it made `not_found` unreachable, let an activation without context claim a spawn ahead of a capable one, and answered `not_alive` from session entries. A bus probe on every request — rejected: one extra emit per request; the join emit runs once per activation.

### D2. Context capture

Each activation keeps `ctxRef.current: ExtensionContext | undefined` in its closure. It is set from every handler call that receives a context:
- new `pi.on("session_start" | "turn_start" | "before_agent_start", (_e, ctx) => …)` handlers;
- the existing `resources_discover` handler;
- `Agent` and `AgentControl` `execute`.

A new `session_shutdown` handler, registered regardless of `allowBackground`, sets `shuttingDown`, clears `ctxRef.current` and marks the activation `disposed` in the registry (D1). From then on a spawn that passes D3 steps 1–3 answers `no_context`. A second new `session_shutdown` handler, registered last in `activate` (after the background one at `agent.ts:2708`), removes the activation from `activations` and moves its `managedIds` entries to `tombstones` (D17). **Ordering:** `activate` registers this handler before every other `session_shutdown` handler of the extension, i.e. before the background one at `agent.ts:2708` (which stops outstanding runs and calls `disposeAll`). pi keeps one extension's handlers in registration order and awaits them one by one (pi `core/extensions/loader.js:213-218`, `core/extensions/runner.js:813-818`), so the flag is set before any shutdown stop emits `subagents:completed`. A spawn emitted from such an event handler can therefore never start a child during shutdown. pi's context is a getter-backed live view (pi `core/extensions/runner.js:613-655`), so the latest captured value reads the current model, cwd and thinking level. Background runs already keep using the tool-call `ctx` after the call returns (`agent.ts:1588-1640`), so holding one is an existing pattern. `spawn` replies `no_context` while `current` is unset, but only after D3 steps 1–3 pass ("first failure wins").
*Alternative:* read context from pi at request time. Rejected: no such API; `activate` gets only `pi` (`agent.ts:2674`).

### D3. `subagents:spawn` reuses the background path; bus spawns are always managed

Extract the record/run wiring of `spawnInBackground` into `startBackgroundRun(pi, registry, controls, params, ctx, toolCallId, cwd, orchestrator, extra)`. It returns `{ record, status, queuePosition? }`. `Agent` keeps its text result on top of it, unchanged. The answering activation (D1) runs these steps, each synchronous; this is the one fixed validation order, also stated in the spec:
1. No activation on the bus has `background` / `orchestrator` (`allowBackground: false`, `agent.ts:2679-2692`; `hasRegistry` false for every entry, D1) → `unsupported`. When the answerer lacks a registry but another activation on the bus has one, step 1 passes and step 4 answers `no_context` (D1).
2. The `request` envelope and its fields (D11, D16) → `invalid` with `field`, or `unsupported` for a non-whitelisted `loader` key.
3. `resolveModelFromRef` when `model` is set (synchronous, needs only `pi`, `agent.ts:1233`) → `invalid` with `field: "model"`.
4. `ctxRef.current` unset or `shuttingDown` (D2) → `no_context`.
5. `resolveSubagentCwd(ctx.cwd, cwd, cwdScope ?? getCwdScope())` (`cwd.ts:55`) → `cwd_not_found | cwd_not_dir | cwd_out_of_scope`.
6. `runBeforeSpawn` with `background: true` and `managed` (D8) → `vetoed`.
7. Mint the id (D14; re-drawn while it is in `managedIds` or `tombstones`), record it in `managedIds`, `startBackgroundRun` with `toolCallId = "bus:<id>"` → `{ ok: true, id, agentId, status, queuePosition? }`.

Claiming (D6) precedes step 1; any throw after it becomes `internal_error` (D12).

`runAgentTool` acquires its slot synchronously before its first await (`agent.ts:2139-2164`), so `status` and `queuePosition` are exact when the reply is written, as `spawnInBackground` already relies on (`agent.ts:1694-1696`).

In `apiVersion` 1 `request` MUST carry `managed`. Without it the reply is `invalid` (`field: "managed"`). That keeps the bus out of the model-facing pending cap, so `cap` is reserved and never produced in v1 (see Open questions).

Managed spawns get no run-time limit unless `timeout_s` is given. Today an absent `timeout_s` falls back to `backgroundTimeoutSec` (`agent.ts:1577-1580`), which would kill long-lived teammates.

*Alternatives:* `ctx.executeTool("Agent")` or capturing the tool object. Both were rejected in the consumer's D2.

### D4. Per-spawn options = new `RunAgentOptions` fields, applied where the `.md` values are applied

`RunAgentOptions` (`agent.ts:1728-1768`) gains `inline`, `isolated`, `tools`, `loader`:
- `inline: true`: skip `resolveAgentMdPath` and `parseAgentMd` (`agent.ts:1878-1887`), so no stray `.md` can inject a prompt, model or tools.
- `isolated`: when set, it replaces the `.md` / `resolveIsolated` decision at `agent.ts:2230-2233`. Unlike the model-facing flag (`settings.ts:340-345`), it is not gated by `exposeInheritanceInTool`. The caller is code, not the model.
- `tools`: replaces `agentConfig.tools` in the allowlist at `agent.ts:2314-2316`. Same intersection with active tools, and `Agent` / `AgentControl` are still stripped.
- `ask: false`: `startBackgroundRun` omits `runOpts.ask`, so no `ask_parent` is built (`agent.ts:2268`). v1 accepts only `false` or absent (absent = `false`); any other value is `invalid` (`field: "ask"`). An `ask_parent` question would post a mailbox entry, which managed children do not have (D5).
- `loader`: merged into `createChildLoader` (`agent.ts:558-572`) after the fixed options.
  - Whitelist: `extensionFactories`, `noExtensions`, `noContextFiles`, `appendSystemPrompt`, plus `additionalSkillPaths`, `skillsOverride`, `noSkills`.
  - `extensionsOverride` stays ours. Settlement stripping is not negotiable: it guards `prompt()` from hanging.
  - Any other key → `unsupported`. A wrongly typed value → `invalid` (types in D11).
  - `noSkills` defaults to `true` as today.

### D5. Managed children

`BackgroundRecord` gains `readonly managed?: { owner: string; keepAlive: boolean; idleTtlSec?: number }`, set by `create`; a request without `managed.keepAlive` is stored as `keepAlive: false` (D11). Behaviour:

| Concern | Change |
|---|---|
| Pending cap | Cap check filters `!r.managed` (`agent.ts:1598-1600`). `outstanding()` is unchanged because shutdown needs it (`agent.ts:2710`). |
| Model-facing counts | `counts()` skips managed records (`background.ts:292-303`). Otherwise never-read managed results inflate `finishedUnread` in every `AgentControl` text. |
| Keep-alive | `keepAlive: () => managed ? managed.keepAlive : <global predicate>` (`agent.ts:1649`). |
| Idle TTL | `runEnded` uses `managed.idleTtlSec` (absent or `0` = no timer) instead of `opts.idleTtlSec()`, and skips the immediate dispose at `orchestration.ts:312`. |
| Idle cap | `enforceCap` counts and evicts only non-managed idle entries (`orchestration.ts:188-195`). |
| What ends one | Only `subagents:stop`, its own `idleTtlSec`, its own `timeout_s`, and session shutdown (plus a run failure). Never `backgroundTimeoutSec`, the global idle TTL or the idle cap. |
| Mailbox / push | `runEnded` skips `announce` (`orchestration.ts:300`). `entriesOf` returns `[]` for managed, so there is no `subagents:mail`, no push and no `result_read`. `persistRun` stays. |
| `wait` | Default coverage filters `!r.managed` (`orchestration.ts:423-424`, `agent-control.ts:119-124`). |
| `list` / `cancel "all"` | Filter `!r.managed` (`background-tools.ts:323,383-387`). |
| Explicit ids | One guard before dispatch (`agent-control.ts:445`) resolves every named id (`id`, `ids`, `replies[].id`). If any is managed, the whole call returns an error result with `reason: "managed_child"` and "managed by `<owner>`". |
| Bus queries | `subagents:list` / `get` keep returning managed records: plugin surface, not model. |
| Events | Unchanged: created / started / entry / delta / retry / completed / failed / steer / slot / idle / disposed, and the dashboard frames derived from them. |

### D6. Claim rule

Every handler returns at once when `payload.out !== undefined`. It then asks the registry (D1) whether it is the answerer; if not, it returns with `out` unset. The registry decides from activation state only (context, registry, disposed, bus); no payload field but `out` is read before the claim, so a throwing getter is always caught by the claimer's D12 guard (C6). If it is, it sets `out` before it returns, with no `await` before the assignment. pi calls handlers in subscription order and synchronously (pi `core/event-bus.js:5-17`), so exactly one activation answers, and which one does not depend on handler order except where D1 says "first to run" among equals.

The registry replaces the first draft's per-activation `background.lookup` + `isPersistedRun` ownership test. `subagents:list` / `get` (`agent.ts:2717-2736`) keep their own per-activation logic unchanged.

### D7. Steer and interrupt: one per-record bus phase

The first draft's "settle window" hold is replaced by one phase model. It closes three gaps of the draft: a steer issued from an `idle` handler raced the hold's drain, a non-keep-alive child could accept (`queued`) a message while being disposed, and an interrupt while settling had no defined answer.

**Phase.** `runAgentTool` tracks a bus phase per managed run, exposed on the per-run control (`AgentControl`, `agent.ts:865-869`) as `busPhase(): "queued" | "prompting" | "settling" | "idle" | "pending-slot" | "terminal"`. The bus layer keeps its own `busPhase` variable, assigned at each transition below; it is never derived from the existing `phase`, because `continueWith` sets `phase = "queued"` for a continue awaiting its slot (`agent.ts:2523`), which the bus must report as `pending-slot`, not `queued`:
- `queued`: initial value; the first run's slot is not yet granted (`agent.ts:2139-2164`).
- `prompting`: set just before `emitSubagentStarted` (`agent.ts:2554-2559`), so it covers `subagents:started` handlers, and held while `await session.prompt` is in flight (`agent.ts:2562`).
- `settling`: from `prompt` return until `parkIdle`'s executor calls `onIdle` (`agent.ts:2503-2536`), or until the run returns. `subagents:completed` / `failed` handlers run here (`runOutcome`, `agent.ts:2473-2497`). This stretch is synchronous (no `await` between `prompt` return and the `parkIdle` executor), so in practice only a stop issued from a handler on that path, or a timer stop recorded just before it, reaches it.
- `idle`: set when `parkIdle`'s executor installs `idleHandle` (`agent.ts:2510-2534`).
- `pending-slot`: set by the bus continue (below) when it is accepted, until the slot is granted (`agent.ts:2512-2538`). Covers both a `started` reply (slot granted synchronously, `await next.slot` pending) and a `queued` reply.
- `terminal`: returned or disposed.

**Inbox.** The orchestrator keeps `inbox: string[]` per managed record (next to `idle`, `orchestration.ts:296-314`). The pending continue keeps its own `messages: string[]` in `parkIdle`'s closure, and the run joins the messages (arrival order, blank-line separated) when the slot is granted.

**`IdleHandle` stays compatible.** The public `IdleHandle.continueWith(message: string): "started" | "queued"` (`agent.ts:1779-1784`, exported from `extensions/index.ts:239`) keeps its signature. `parkIdle` builds the handle from one internal function, `continueWithMessages(messages: string[]): { status: "started" | "queued"; append(message: string): void; cancel(): void }`, held on an internal handle type that only the orchestrator sees; the public `continueWith(message)` delegates to `continueWithMessages([message]).status`. Existing callers (`orchestration.ts:336-343`, `AgentControl steer`) and external code typed against `IdleHandle` see no change.

**Steer** (`steer_request`, `mode ?? "steer"`), by phase:

| Phase | Action | Reply |
|---|---|---|
| `queued` | none | `not_started` |
| `prompting` | `session.steer` / `followUp` (`orchestration.ts:541-550`), also before the prompt is sent (below) | `queued` |
| `prompting`, stop requested (`endReason` set) | none; the session ends with the stop | `not_alive` |
| `settling`, keep-alive | append to `inbox` | `queued` |
| `settling`, not keep-alive | none; the session is about to be disposed | `not_alive` |
| `idle` | `continueRun([...inbox, message])`, inbox emptied first (`orchestration.ts:336-343`) | `started`, or `queued` when the slot is not free |
| `pending-slot` | `append(message)` to the pending continue | `queued` |
| `terminal` | none | `not_alive` |

`keepAlive` of a managed record is fixed at spawn (D5), so the `settling` split is deterministic. **Steer after a stop request (C5):** while the prompt still runs, `requestStop` has set `endReason`; the steer is never accepted (`not_alive`), because `queued` would hand the message to a session that is about to end, uncounted in `discardedMessages`. The existing `subagents:steer` event fires with the reply. The idle reply keeps today's `continueWith` result (`started` / `queued`, `agent.ts:2512-2528`); `not_started` is not used for an idle child, because the consumer would re-send an already accepted message.

**Drain.** `runEnded` (normal park, `orchestration.ts:296-314`) emits `subagents:idle` and then, if the record is still `idle` and its inbox is non-empty, calls `continueRun(inbox)` itself. `idle` handlers run synchronously inside that emit (pi `core/event-bus.js:5-17`), so a steer from an `idle` handler is answered in phase `idle` and takes the whole inbox before its own message; the drain then finds an empty inbox or a non-idle record and does nothing. Whichever comes first takes the whole inbox, so each message is delivered once, in order. The drain does not run after an `aborted: true` re-park (interrupt below): an interrupt must not restart the child; the inbox then goes with the next steer, or is discarded by a stop.

**Interrupt** (`interrupt_request`), by phase:

| Phase | Action | Reply |
|---|---|---|
| `queued` | none | `not_running` |
| `prompting` | set `interrupted`, `session.abort()` without touching `ctrl` (not a stop); before the prompt is sent, skip it (below) | `interrupted` |
| `settling` | none; inbox untouched | `not_running` |
| `idle` | none | `not_running` |
| `pending-slot` | abort the continue's slot request; re-park | `interrupted` |
| `terminal` | none | `not_alive` |

- Interrupted prompt: after `prompt` returns, a stop still wins (`agent.ts:2565`). Otherwise the run skips `runOutcome`'s failure mapping (`finalReplyFailure` treats `aborted` as failure, `agent.ts:2626`) and emits `subagents:completed` with the partial assistant text (or `Run interrupted.`). Then, split by keep-alive (fixed at spawn, D5): a keep-alive child parks, `onIdle` passes `{ aborted: true }`, and `runEnded` adds `aborted: true` to `subagents:idle`; a child whose keep-alive is false ends terminally with that `completed` and emits no `idle`.
- Before the prompt is sent: `prompting` starts just before the `subagents:started` emit, and pi runs bus handlers synchronously inside it (pi `core/event-bus.js:5-17`), so a `started` handler can steer or interrupt before `session.prompt` is called.
  - Steer there: pi accepts it. `session.steer` / `followUp` go through `_queueUserInput` to `agent.steer` / `agent.followUp` whether or not a run is active (pi `core/agent-session.js:1685-1697,1712-1752`); the steering queue is drained by the run's first poll (pi-agent-core `agent-loop.js:85`, a `prompt` run does not skip it, `agent.js:243-249,304,331-336`) and follow-ups at its end (`agent.js:337`). So the message is delivered in that run, after its prompt. No inbox is needed.
  - Interrupt there: `session.abort()` is a no-op without an active run (pi `core/agent-session.js:1905-1917` → pi-agent-core `agent.js:218-220`, `activeRun?.`), so the flag decides. The loop checks `interrupted` right after the `started` emit and does not call `session.prompt`; it emits `subagents:completed` (`Run interrupted.`, no `failed`) and then parks with `{ aborted: true }` (keep-alive) or ends terminally (keep-alive false), as above. The skipped prompt goes to the front of the inbox of a keep-alive child, like a pending continue's messages, so it is not lost; for a child without keep-alive it is dropped with the session. When the interrupt lands inside `session.prompt` but before pi's run is active (its `input` handlers, pi `core/agent-session.js:1534`), the run aborts on the session's first `agent_start` event (pi-agent-core `agent-loop.js:50,68`) when `interrupted` is set.
  - The run number is the one `subagents:started` carried, so its `idle` keeps a strictly greater `run` than the previous `idle`.
- Pending-slot: `continueWith` acquires the slot with a per-continue `AbortController` combined with `ctrl.signal`. `interrupt()` aborts that controller; `parkIdle` catches the rejection when no `endReason` is set (or, when the slot was already granted and `await next.slot` resolved, checks the controller after the await, before `subagents:started`, and releases the slot) and parks again through the same executor with `{ aborted: true }`. The pending continue's messages go back to the front of the inbox, in order. A new `registry.cancelRun(record)` returns the record to `idle` but keeps the `run` that `startRun` bumped (`background.ts:254-258`); it does not restore the previous number. Each `subagents:idle` of a child therefore carries a strictly greater `run` than the one before, also across an aborted re-park, and the consumer's dedupe of settles by `run` never drops the aborted `idle`. The skipped number has no `started` / `completed`; the next continue bumps again (contract note, Open questions). `runEnded` gets an aborted re-park variant that skips `finish`, `persistRun` and `announce`, re-arms the idle slot and TTL, emits `subagents:idle { aborted: true }` and skips the drain. No `started`, `completed` or `failed` is emitted.
- Queued messages survive an interrupt. pi's `AgentSession.abort()` only aborts the active run (pi `core/agent-session.js:1905-1917` → pi-agent-core `agent.js:218-220`); the steer and follow-up queues are cleared only by `reset()` (pi-agent-core `agent.js:229-242`) or `clearQueue()` (pi `core/agent-session.js:1878-1882`), which this extension never calls. The next run drains steering on its first poll and follow-ups at its end (pi-agent-core `agent.js:331-338`). No code change; a test pins it.

**Stop** (`subagents:stop`, existing path `agent.ts:1846-1857`) discards the inbox and the pending continue's messages. The event that ends the child for that stop carries `discardedMessages: n` (only when `n > 0`):
- `idle` (incl. from an `idle` handler): `idleHandle.dispose("cancel")` → `subagents:disposed { reason: "cancel", discardedMessages }` (`orchestration.ts:316-322`); the drain then finds the record disposed.
- `pending-slot`: the slot rejects (`SpawnAbortedError`; when it was already granted, `parkIdle` checks `endReason` after the await, before `subagents:started`), and `stopWith("queued")` emits `subagents:completed` `status: "stopped"` with `discardedMessages` (`agent.ts:2055-2077`).
- `settling` (managed only): today `requestStop` sets `endReason` (`agent.ts:1846-1855`) but `parkIdle` does not check it, so the child would park `idle` and the stop would be lost. For managed records `parkIdle` returns the result without parking when `endReason` is set; `runEnded` without a handle emits `subagents:disposed { reason, discardedMessages }`. No `idle`. `reason` mirrors the idle stop at `agent.ts:1849` and adds the timer: `endReason.by === "shutdown"` → `shutdown`, `"timeout"` → `timeout`, any other source → `cancel`. The run timer (`agent.ts:2171`, `2545`) calls `requestStop("timeout")`; a timer that fires while the prompt is in flight still ends the run `stopped` through `endedByAbort` (`agent.ts:2565-2569`), and settling is synchronous, so the timer reaches `settling` only if its stop is issued on that path (the test drives it with the control's `stop("timeout")` from a `completed` handler). The rule still maps it, so a later async step in settling cannot silently report `cancel`; `DisposeReason` (`agent.ts:1776`) and `DisposedEvent.reason` (`hooks.ts:156`) gain `"timeout"` for this case only.
- `prompting`: `subagents:completed` `status: "stopped"` as today; the inbox is empty in that phase.
- `queued` (first run): `stopWith("queued")`, `stopReason: "queued"`; no inbox yet.

Where the field lives: `subagents:completed` is an inline payload type (`hooks.ts:193-200`, emitted at `events.ts:434-453`) and `DisposedEvent` is an interface (`hooks.ts:153-157`); both gain an optional top-level `discardedMessages?: number`. Additive: no existing field changes, `details` (`AgentDetails`) is untouched.

`not_alive` / `not_found` / `invalid` / `internal_error` are decided before the phase (D1, D11, D12).

### D8. `before_spawn` scope

`BeforeSpawnPayload` gains optional `managed: { owner }`. Bus spawns emit it with `args = { subagent_type, description, prompt, model?, run_in_background: true, timeout_s? }`. For managed spawns, `runBeforeSpawn` returns the original args, so a veto still applies but patches are dropped. A patched prompt or model would let a third plugin rewrite a teammate's identity prompt. The veto keeps budget plugins effective.

### D9. Same-tick settle

This already holds today. `runOutcome` emits `completed`/`failed` synchronously (`agent.ts:2473-2497`). `parkIdle`'s promise executor runs `onIdle` synchronously (`agent.ts:2510-2536`), and `runEnded` emits `idle` synchronously (`orchestration.ts:311`). There is no `await` in between. This change pins it with an acceptance test and keeps the interrupted path (D7) on the same pattern.

Terminal ends emit no `idle`: stop (`agent.ts:2565-2569`), setup failure, keep-alive off.

### D10. Limits reported

`limits` comes from the settings getters at query time:
- `maxConcurrent`: `getMaxConcurrent()`, or `MAX_CONCURRENT_CEILING` when it is `0` (unlimited). See Open questions.
- `maxBackgroundPending`: `getMaxBackgroundPending()`.
- `maxIdleBackground`: `getMaxIdleBackground()`.
- `cwdScope`: `getCwdScope()`.

`features = ["spawn", "steer", "managed", "loader", "loader_skills", "interrupt", "cwd_scope"]`, or `[]` when `allowBackground` is off, so the consumer fails closed. `apiVersion` is the exported constant `SUBAGENTS_BUS_API_VERSION = 1`.

### D11. Request schemas and bounds

Bus input is untrusted shape. Pure validators in `bus-api.ts` return the first offending field; the reply is `{ ok: false, reason: "invalid", field, message }` (`unsupported` for a non-whitelisted `loader` key). Fields are checked in the order listed. Spawn fields live under `payload.request` (D16), and a spawn's `field` is a path relative to `request` (e.g. `managed.owner`, `loader.noSkills`); steer and interrupt fields are top-level payload keys, so their `field` is the key name.

| Request | Field | Rule |
|---|---|---|
| spawn | `request` | required plain object (not `null`, not an array); else `field: "request"` |
| | `subagent_type` | required, non-empty string, ≤ 128 chars |
| | `description` | required string, ≤ 200 chars |
| | `prompt` | required, non-empty string, ≤ 200 000 chars |
| | `managed` | required plain object (not `null`, not an array, C7); else `field: "managed"` |
| | `managed.owner` | required, non-empty string, ≤ 128 chars |
| | `managed.keepAlive` | optional boolean, default `false` |
| | `managed.idleTtlSec` | optional, finite number ≥ 0 and ≤ 2 147 483 |
| | `timeout_s` | optional, finite number > 0 and ≤ 2 147 483 |
| | `cwd` | optional string, non-blank, ≤ 4 096 chars (a non-string, `""` or whitespace-only value is `invalid`, never the parent cwd as `cwd.ts:55-56` would do, C2); absent = parent cwd |
| | `cwdScope` | optional, exactly `"repo"` or `"any"` |
| | `isolated`, `inline` | optional booleans |
| | `tools` | optional array of ≤ 128 strings, each ≤ 128 chars |
| | `ask` | optional; only `false` |
| | `model` | optional, non-empty string, ≤ 256 chars (then resolved, D3 step 3) |
| | `loader` | optional plain object; unknown keys first (`unsupported`), then types: `extensionFactories` array of functions or `{ name: string, factory: function }` (pi `InlineExtension`, `core/extensions/types.d.ts:1484`); `extensionFactories` ≤ 16 entries; `noExtensions`, `noContextFiles`, `noSkills` booleans; `appendSystemPrompt` string array, ≤ 16 entries and ≤ 64 000 chars in total; `additionalSkillPaths` string array, ≤ 64 entries, each ≤ 4 096 chars (pi `core/resource-loader.d.ts:76,88`); `skillsOverride` function (`core/resource-loader.d.ts:90`), bounded at call time (D13: ≤ 256 returned skills). `field` is `loader.<key>`. |
| steer_request | `id` | required, non-empty string, ≤ 128 chars |
| | `message` | required, non-empty string, ≤ 200 000 chars |
| | `mode` | optional, exactly `"steer"` or `"followUp"` |
| interrupt_request | `id` | required, non-empty string, ≤ 128 chars |

Steer and interrupt replies are Promises of a string result; the refusal objects (`invalid`, `internal_error`) are resolved values of the same Promise, so the consumer's single `await` reads both. An invalid `id` cannot name an owner, so the claiming activation (D1) answers it.

Each field's type is checked before its bound; an over-bound value replies `invalid` with that field, an over-bound array entry names the array (`tools`, `loader.appendSystemPrompt`). **Arrays (C4):** `Array.isArray`, then the entry-count bound, then entry types and lengths, so a 1 000 000-entry array is rejected in O(1) without iterating it. **Length unit (C1):** every "chars" bound counts UTF-16 code units (JS `.length`, O(1)); an astral character such as `😀` counts 2. **Budget (C3):** synchronous validation runs on the emitter's stack, so it is held to p99 ≤ 5 ms per request (maximum-size valid request, and any over-bound rejection), pinned by test-plan #P3 / #P4. 200 000 chars bounds a prompt to well above any team brief while keeping a runaway caller from pinning megabytes per child; 128 chars bounds the owner tag shown in `managed_child` refusals, agent type names, tool names and ids (`bg-` + 6 hex today); 200 chars matches a dock row description; 256 covers a `provider/model` ref; 4 096 is the common `PATH_MAX`. **Timers:** Node's `setTimeout` takes at most 2 147 483 647 ms and fires after 1 ms above it (with a `TimeoutOverflowWarning`), so a TTL or limit above 2 147 483 s would end a child at once instead of never; those values are `invalid`. `0` stays "no idle timer" for `idleTtlSec`. **Loader arrays:** 16 inline factories and 16 prompt fragments (64 000 chars, about a third of the prompt bound) cover a team extension plus helpers; 64 skill paths match a large skill tree.

### D12. Throw after claim → `internal_error`

`onGuarded` (`hooks.ts:246-256`) logs a throw and leaves `out` unset, which the consumer reads as "extension missing". Each bus handler therefore wraps its body itself: any exception after it decided to answer sets `out = { ok: false, reason: "internal_error", message }` (for steer/interrupt, a Promise of it; an exception inside the async steer path resolves that Promise to it instead of rejecting). Example: a captured context whose getter throws (pi contexts are getter-backed, pi `core/extensions/runner.js:613-655`). A hostile payload getter (spawn `request.prompt`, steer `id`) throws after the claim (D6), so it also becomes `internal_error` (C6).

### D13. Inline extension factory failure

pi catches a throwing `extensionFactories` entry and records `{ path: "<inline:…>", error }` in the loader's `errors` (pi `core/resource-loader.js:871-889,512-514`); the child would then run without the team extension and its tools. After `createChildLoader` (`agent.ts:2264`) and before `createAgentSession`, `runAgentTool` checks `resourceLoader.getExtensions().errors` for `<inline:` paths. On a hit it returns `failWith("error", …, { reason: "extension_load_failed" })`: `subagents:failed` carries the new optional `reason` and an `error` with the loader message; the `finally` block releases the slot and disposes (`agent.ts:2587-2605`). This is before the first `subagents:started` and before the first prompt; the run ends terminally, so no `idle`. Errors of settings- or project-discovered extensions keep today's behaviour (logged, run continues).

**`skillsOverride` bound.** A function cannot be size-checked at request time, so the extension wraps it before handing it to the loader (pi calls it synchronously in `reload`, `core/resource-loader.js:633`). The wrapper calls the caller's function in `try`; if it throws, returns no `{ skills: Skill[], diagnostics: ResourceDiagnostic[] }` arrays (`core/resource-loader.d.ts:90-96`), or returns more than 256 skills, it records the fault and returns pi's `base` unchanged, so the loader itself never throws on our account. The same post-`createChildLoader` check as for inline factories then sees the recorded fault and returns `failWith("error", …, { reason: "skills_override_failed" })`: `subagents:failed` before `started` and the first prompt, slot released, session disposed, no `idle`. 256 skills is well above any team's skill set while bounding what a caller can inject into the child's system prompt.

### D14. `toolCallId` for bus spawns

Bus spawns have no parent tool call. `startBackgroundRun` passes `toolCallId = "bus:<id>"`, echoed on `subagents:entry`, `delta` and `retry`. Consumers: in this repo `toolCallId` is a pass-through (`events.ts:184,207,399-411`, documented as `""` when unknown, `README.md:851`); the dashboard bridge keys these channels on `agentId` (pi-agent-dashboard `packages/subagents-plugin/src/bridge/index.ts:56-57`), so no consumer breaks. The id must exist before `runAgentTool` runs, so the registry exposes its minting (`background.ts:165-176`) as `mintId()` and `create` accepts the pre-minted `id`; the bus path also re-draws an id already in `managedIds` (another activation's registry) or in `tombstones` (D17): reusing a tombstoned id would turn a stale consumer's steer for the old child from `not_alive` into a message to a new, unrelated child. The re-draw loop is bounded like the existing one (`background.ts:165-176`); `managedIds` plus 1 000 tombstones leave the 16⁶ space practically empty.

### D15. MODIFIED deltas preserve the base text

Each MODIFIED requirement copies the full base text and scenarios and changes only the managed exception. Two base bodies exceed the 500-character strict limit once the exception is added, so they were tightened without changing meaning:
- background-subagents "The `cancel` action…" (base 578 chars): same parameters, outcomes, stop path and progress lines; shorter wording. Its per-id SHALLs are scoped to calls with no managed id; a call naming one is refused whole with `managed_child` (the one-`AgentControl`-tool requirement). Every base SHALL is kept.
- background-subagents "Background subagents SHALL be managed through one `AgentControl` tool" (base 439 chars + the refusal): the four removed tools and the `status` action folded into one sentence.

The pending-cap base still names the removed `status` action in its hint; the delta keeps that wording (out of scope here).

The first draft's ADDED "Model-initiated `AgentControl` actions…" requirement is gone. Its parts now live in MODIFIED background-subagents requirements: counts (`Agent` with `run_in_background`), `list`, `cancel "all"`, the pending cap, the run-time limit, and the explicit-id refusal (the one-`AgentControl`-tool requirement, which owns dispatch). Default `wait` coverage stays a sentence of the ADDED subagent-orchestration "Managed children SHALL post no mailbox entries" requirement, because the base `wait` requirement is 1 744 chars and cannot be copied under the limit without a rewrite.

### D16. Payload envelopes = the consumer's shapes

The payloads match the consumer's design § "Required upstream API" exactly:
- `subagents:capabilities`: `{ out? }`.
- `subagents:spawn`: `{ request: { subagent_type, description, prompt, model?, cwd?, inline?, isolated?, tools?, ask?, managed, cwdScope?, loader?, timeout_s? }, out? }`. Every spawn field is under `request`; fields placed next to `request` are ignored.
- `subagents:steer_request`: `{ id, message, mode?, out? }` (flat, no `request`).
- `subagents:interrupt_request`: `{ id, out? }` (flat).

A spawn payload whose `request` is missing or not a plain object replies `invalid` with `field: "request"` (D3 step 2, first check). `field` values are paths relative to `request` for spawn and top-level keys for steer/interrupt (D11). The exported types (`SpawnRequest`, `SteerRequest`, `InterruptRequest`, `CapabilitiesQuery`) carry these shapes.

*Alternative:* a uniform `{ request, out }` for all four channels. Rejected: the consumer's steer and interrupt shapes are flat; diverging would break its contract for no gain.

### D17. Reload and disposal: tombstones

Every reload runs `session_shutdown` on the old activation and `activate` on a new one (pi `core/extensions/loader.js:141-150` drops the old subscriptions). Without cleanup `activations` would grow per reload and the old activation's ids would look owned by a disposed entry forever.
- At the start of `session_shutdown` the activation is marked `disposed` (D2).
- At the end (a second handler registered last in `activate`, so it runs after the background shutdown handler at `agent.ts:2708-2713`; pi awaits one extension's handlers in registration order, pi `core/extensions/runner.js:813-818`), the activation removes its entry from `activations` and moves each of its `managedIds` entries to `tombstones`.
- `tombstones` keeps the newest 1 000 ids (insertion order; the oldest is dropped on overflow). An id dropped from it answers `not_found`.
- A tombstoned id answers `not_alive` to steer and interrupt from the first non-disposed activation to run, compared by id only: the new activation's bus join may mint a new `busId`, and the old id must still read as "member lost" (consumer maps `not_alive` and `not_found` alike, but `not_alive` is the true state).
- Between the two points the old activation is listed and `disposed`, so the D1 rules (`not_alive` for its ids) apply; after removal its handlers, if pi still calls them, follow the "removed activation" rule of D1.

### D18. Retiring activations of disposed sessions

A child session that loads this extension and is then disposed never runs `session_shutdown`: `AgentSession.dispose()` aborts, invalidates the extension runner and drops listeners, with no shutdown emit (pi `core/agent-session.js:988-1006`). Its activation would stay in `activations` forever, one entry per child run.
- **Probe.** Each activation registers `probe(): boolean` in its entry: `try { pi.events.emit("subagents:_bus_probe", {}); return true } catch { return false }`. `pi.events.emit` runs `assertActive` first (pi `core/extensions/loader.js:418-420`), which throws once the runtime is invalidated (`loader.js:112-116`, set by `invalidate` at `loader.js:140-150`, called from `ExtensionRunner.invalidate`, `core/extensions/runner.js:482-486`, which `dispose()` calls at `core/agent-session.js:999`) or the extension failed to load (`loader.js:194-199`). Unlike `getThinkingLevel()` it does not throw "not initialized" before the runtime is bound, so a fresh activation never reads as dead. No handler listens on `_bus_probe`, so the emit has no effect.
- **Prune on every access.** Every registry read (the pickers, `_bus_join`, mint) first retires each listed activation whose `probe()` returns `false`, exactly as at the end of `session_shutdown` (D17): entry removed, its `managedIds` moved to `tombstones`. The list therefore holds only live activations after any access, and its size is bounded by the number of live sessions that loaded the extension.
- **Stale own context.** A handler that reads its captured `ctx` and gets pi's stale-context error (`core/extensions/runner.js:488-491`, raised by every ctx getter, `runner.js:606-659`) retires its own activation and does not claim; another activation answers. This check runs before the claim, so D12's `internal_error` still covers other throws after it.
- *Alternatives:* `WeakRef` entries — rejected: retirement would wait for GC, so the bound is not testable or deterministic. Hooking `AgentSession.dispose` from the parent's `runAgentTool` `finally` — rejected: the parent does not know the child activation's token or bus, and the child may be created by other code.

## Compatibility, migration, rollback

- **Compatibility:**
  - Additive. New channels only; new optional fields `BeforeSpawnPayload.managed`, `IdleEvent.aborted`, `BackgroundRecord.managed`, `subagents:failed` `reason` (`extension_load_failed`, `skills_override_failed`), `subagents:completed` and `DisposedEvent` `discardedMessages` (D7). New `toolCallId` value `bus:<id>` on an existing field (D14).
  - One widened union: `DisposeReason` (`agent.ts:1776`) and `DisposedEvent.reason` (`hooks.ts:156`) gain `"timeout"`, emitted only for a managed child stopped by its run timer while settling (D7). Code that switches exhaustively over the reason gets a new case at compile time; nothing existing emits it.
  - `IdleHandle` keeps its public shape: `continueWith(message: string): "started" | "queued"` and `dispose(reason)` are unchanged (`agent.ts:1779-1784`, `index.ts:239`). The inbox-aware continue is an internal `continueWithMessages`, and the public method delegates to it (D7).
  - The process-wide registry (D1) is a new `globalThis` key under `Symbol.for`; it holds flags, tokens, ids (live and tombstoned) and per live activation one `probe` closure (D18), which reaches only that activation's `pi.events`, plus its `steer` / `interrupt` closures (D1), which reach only its own managed children. No context or session object is stored, and a probe is dropped with its retired entry.
  - The bus phase, inbox, drain and pending-continue interrupt (D7) are reached only through `steer_request` / `interrupt_request` on managed records; `AgentControl steer` keeps today's path. The `settling` stop fix (D7) applies to managed records only.
  - The `Agent` / `AgentControl` schemas and every setting are unchanged.
  - Non-managed behaviour is byte-identical apart from `counts()`, which differs only when managed records exist.
  - Existing plugins that patch in `before_spawn` see no change for `Agent` spawns.
- **Migration:** none. No persisted format changes; `subagents:run` entries gain nothing.
- **Rollback:**
  - Revert the release, or pin 0.8.1.
  - The consumer's capability probe then gets no answer and reports `subagents_extension_missing`, and in-process mode stays off (consumer's fail-closed handshake).
  - Managed children do not survive a reload, so no state is stranded.

## Risks / Trade-offs

- **`extensionFactories` executes caller code in the child.** Accepted: the caller already runs in-process with full `pi` access, so it gains no privilege. The whitelist keeps `extensionsOverride` ours.
- **Per-spawn `cwdScope: "any"` widens the operator's `cwdScope`.** Same trust argument as above. The README documents it.
- **Holding `ExtensionContext`** after reload is guarded by the `session_shutdown` drop. pi invalidates stale contexts (pi `core/extensions/loader.js:112-146`), so a missed drop fails loudly rather than silently.
- **Two module instances** (package loaded twice) have separate concurrency semaphores (`agent.ts:713-719`). The claim rule still prevents a duplicate child.
- **Shared `globalThis` registry** can be read or written by any code in the process. Accepted for the same trust reason as `extensionFactories`; it holds no secrets or session objects. A schema change to it must stay compatible across module versions loaded side by side, so entries carry only the fields listed in D1.
- **Liveness probes cost one `pi.events.emit` per listed activation per registry access** (D18). Accepted: pruning keeps the list at the number of live sessions that loaded the extension (typically one per bus), and the probe channel has no listeners.
- **`managedIds` grows by one entry per bus spawn** for an activation's lifetime; at shutdown the entries move to `tombstones`, capped at 1 000 (D17). Accepted: tens of bytes per teammate.

## Open questions / contract deltas

Each item is a code fact that contradicts or sharpens the consumer contract (`agent-teams-subagents-contract` + design § Required upstream API).

1. **`limits.maxConcurrent` "positive integer" vs `0` = unlimited.**
   - Code: `maxConcurrent: 0` means unlimited (`settings.ts:247-251,356-365`; dispatch `limit === 0 || …` at `agent.ts:775`).
   - `0` means unlimited: dispatch never waits when `limit === 0` (`agent.ts:775`). The clamp at `settings.ts:251` caps only values above 64 (`Math.min(MAX_CONCURRENT_CEILING, …)`); it does not turn `0` into 64.
   - Chosen: report `MAX_CONCURRENT_CEILING` (64, `settings.ts:247`) when the setting is `0`, because the consumer requires a positive integer. This is a reporting choice, not the real bound: with `0` the package admits more than 64 concurrent runs.
   - The contract ("positive integer") needs no change.
2. **No "stopped" event.**
   - Code: stopping a queued or running child emits `subagents:completed` with `details.status: "stopped"` and `stoppedBy` (`agent.ts:2055-2077`). Stopping an idle child emits `subagents:disposed { reason: "cancel" }` (`agent.ts:1847-1851` → `orchestration.ts:316-322`).
   - Ask: the consumer's "disposed or stopped event" must read `completed.details.status === "stopped"`.
3. **`no_context` + "retry after the next `session_start`" can deadlock.**
   - Code: context exists only after one of our handlers ran (D2). `session_start` handlers run in extension load order. If the bridge loads first, its own `session_start` probe sees `no_context`, and the next `session_start` comes only on reload.
   - Ask: the consumer retries on its next tick or the next `turn_start` / `subagents:*` event.
4. **`timeout_s` absent ≠ no limit today.**
   - Code: `backgroundTimeoutSec` applies (`agent.ts:1577-1580,1631`).
   - Chosen: managed spawns default to no run-time limit (D3).
   - Ask: record this in the contract.
5. **Inline factory extensions also lose settlement handlers.**
   - Code: `turn_end`, `agent_end`, `agent_before_settle`, `agent_settled` are dropped because pi runs `extensionsOverride` over inline factories too (`agent.ts:580-595`; pi `resource-loader.js:418,561-563`).
   - The contract says "only settlement events are stripped", which is consistent. The child team extension must not rely on those four events; use `message_end` or the parent-side `subagents:completed` / `idle`.
6. **Reason `cap` never occurs in v1.**
   - Bus spawns must be managed, and managed spawns are outside the pending cap (D3/D5). Concurrency overflow queues (`status: "queued"`) rather than rejecting.
   - Ask: the consumer keeps the mapping but treats `cap` as unreachable.
7. **Model errors.**
   - Code: today a bad model ref fails after the slot, as `subagents:failed` (`agent.ts:2205-2222`).
   - Chosen: pre-validate synchronously and reply `invalid` (D3).
   - Caveat: a registry change between reply and slot can still yield a later `failed`.
8. **`subagents:mail` / `push` / `result_read` are not emitted for managed children.**
   - Contract wording "still emit every `subagents:*` event" conflicts with "posts no mailbox entry". Those three channels describe mailbox entries (`orchestration.ts:199-276`).
   - Chosen: no mailbox entry → none of the three. Every lifecycle channel still fires.
9. **`AgentControl status` no longer exists.**
   - Code: it was removed in 0.8.1 (`agent-control.ts:47,430-438`).
   - The contract's "`wait`/`list`/`status` without ids" maps to `wait` without ids, `list` and `cancel ids:"all"`. Explicit-id refusal covers `wait`, `messages`, `cancel`, `reply`, `steer`.
10. **`not_found` from `steer_request` / `interrupt_request`.**
    - With per-activation ownership alone, an id no activation holds would leave `out` unset, so `not_found` would be unreachable.
    - Chosen: the process-wide registry (D1) designates one activation to answer `not_found` for an unknown id and `not_alive` for an id whose owner is disposed. The contract's `not_found` mapping applies unchanged.
    - Delta: bus steer/interrupt match the exact short `id` only (no prefix, no `agentId`), and address only managed children.
11. **`isolated` "exactly as the `.md` path".**
    - Code: the `.md` path uses frontmatter `inherit_context` (`agent.ts:2230-2233`). The model-facing flag is gated (`settings.ts:340-345`).
    - The bus flag is honoured unconditionally (D4), which matches the intent.
12. **Interrupt outcome.**
    - Code: an aborted turn maps to failure today (`agent.ts:2626`).
    - The new path emits `subagents:completed` (partial text), then `idle { aborted: true }` (D7).
    - Ask: the consumer expects `completed`, not silence, before the aborted idle.
13. **Interrupt before the first slot** (`queued`) replies `not_running`. From just before `subagents:started` the child is `prompting`: an interrupt there (e.g. from a `started` handler) replies `interrupted` and skips the prompt, because pi's `session.abort()` is a no-op before a run (`agent.ts:2265-2266` comment; pi-agent-core `agent.js:218-220`); a keep-alive child parks `idle { aborted: true }` with the skipped prompt at the front of its inbox, a non-keep-alive one ends `completed` (D7). An interrupt while an idle *continue* awaits its slot replies `interrupted` and re-parks; the continue's messages return to the inbox and are not auto-drained (D7). An interrupt while a run settles replies `not_running` (D7).
14. **The contract cites `hooks.ts:262-312` for list/get.** The handlers are `agent.ts:2717-2736`; `hooks.ts:262-281` is `runBeforeSpawn`. This is a citation fix only.
15. **`allowBackground: false`** means no registry or orchestrator (`agent.ts:2679-2692`). `capabilities` answers `features: []` and `spawn` answers `unsupported`, so the consumer's "missing required feature" path applies, not `subagents_extension_missing`.
16. **New reply values.** `invalid` (with `field`) joins the steer and interrupt replies; `internal_error` joins every reply (D11, D12). The consumer should map both like `invalid` on spawn (`invalid_args`) and treat `internal_error` as a retryable upstream fault.
17. **`subagents:failed` `reason: "extension_load_failed"`** (D13). A team member whose inline extension throws fails before its first prompt instead of running without its team tools.
18. **Steer while a run settles.** A steer that lands between `prompt` return and park (e.g. from a `completed` handler) answers `queued` for a keep-alive child (inbox, drained after `idle`) and `not_alive` for a non-keep-alive one (D7). The consumer already maps both.
19. **`subagents:stop` discards undelivered messages** and reports `discardedMessages` on the ending `subagents:disposed` / `subagents:completed` (D7). Ask: the consumer re-queues or reports that many mails as lost.
20. **Pre-existing: a stop while a non-managed run settles is lost.** `requestStop` sets `endReason` (`agent.ts:1846-1855`) but `parkIdle` (`agent.ts:2503-2536`) does not check it, so the child parks `idle`. Fixed for managed records only (D7); the non-managed case is out of scope and should get its own change.
21. **After reload** a steer/interrupt for an old child's id answers `not_alive` (tombstone, D17) for the newest 1 000 ids, `not_found` beyond.
22. **`managed.keepAlive` is optional, default `false`.** The consumer always sends `true`; no change for it.
23. **Contract note: `run` on an aborted re-park.** An interrupt that cancels a continue still waiting for its slot re-parks with the `run` that continue drew, not the previous one (D7, `cancelRun` keeps the bump from `background.ts:254-258`). Every `subagents:idle` of a child carries a strictly greater `run` than the one before, so the consumer's dedupe of settles by `run` keeps the aborted `idle`. Consequence: that `run` number never gets a `started` / `completed`, and the next real run is one higher. Ask: the consumer must not assume consecutive run numbers.
24. **`no_context` vs `unsupported` with mixed activations.** When no capable activation exists, the reply is `no_context` (retry) if any activation on the bus has a registry, and `unsupported` only when none has one (D1, D3 step 1). The consumer's retry path therefore also covers "background-on activation not yet called".
25. **New `invalid` cases from bounds.** Every request string and array is bounded (D11), including `subagent_type` 128, `model` 256, `cwd` 4 096, `tools` 128 × 128, steer/interrupt `id` 128, loader arrays, and the timers `idleTtlSec` / `timeout_s` ≤ 2 147 483 s (Node timer maximum). Ask: the consumer clamps its team-config values to these bounds or maps `invalid` with `field` to a config error.
26. **`subagents:disposed` `reason: "timeout"`.** New value, only for a managed child stopped by its own run timer while settling (D7). Ask: the consumer treats it like `cancel` (member ended).
27. **`subagents:failed` `reason: "skills_override_failed"`.** A `loader.skillsOverride` that throws, returns a malformed result or more than 256 skills fails the run before its first prompt (D13).

## Implementation notes (deviations recorded while implementing)

1. **Unknown id leaves `out` unset (revises Open question 10).** The consumer's recorded contract (agent-teams `agent-teams-subagents-contract`, design § "Claim rule", test-plan S13 and its live-upstream test) says an id-addressed request is answered only by an activation that holds the id and is otherwise left unset ("the bridge sees an empty reply, not a false ok"). Following it, `steer_request` / `interrupt_request` answer `not_alive` (owner disposed, tombstone, every activation disposed) or the owner's reply, and leave `out` unset for an id nobody holds (incl. prefixes and `agentId`). `not_found` stays in the reply union but the bus never produces it in v1, like `cap`. Invalid requests still answer `invalid`.
2. **Private channels.** The registry's join and probe emits use `pi-dashboard-subagents:bus-join` / `pi-dashboard-subagents:bus-probe` (not `subagents:_bus_*`), and run lazily at the first registry access, so `activate` itself emits nothing on the bus (existing tests assert no `subagents:*` emissions at activation).
3. **Events carry `agentId`.** `subagents:created`, `started` (progress too), `completed` and `failed` gain `agentId` next to the legacy `id` (both the agent id): the consumer keys every event on `agentId`.
4. **P2 arithmetic.** 51 probes on the first access plus 1 on each of the next 99 accesses is 150, not the 151 written in the test plan.
