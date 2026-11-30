# subagents-bus-api Specification

## Purpose
Defines the in-process `pi.events` request/reply API (`subagents:capabilities`, `subagents:spawn`, `subagents:steer_request`, `subagents:interrupt_request`) that lets another extension spawn and drive managed subagent children, with validation, routing, phases and lifecycle events.

## Requirements

### Requirement: The capability query SHALL report the API version, features and live limits

The answering activation SHALL fill `subagents:capabilities` `out` with `apiVersion` 1, `features` and `limits` (`maxConcurrent`, `maxBackgroundPending`, `maxIdleBackground`, `cwdScope`) read from settings at query time. `limits.maxConcurrent` SHALL be a positive integer; an unlimited setting SHALL be reported as the ceiling. With background disabled, `features` SHALL be empty.

#### Scenario: Default install

- **WHEN** a plugin emits `subagents:capabilities` with an empty payload
- **THEN** `out.apiVersion` SHALL be 1
- **AND** `out.features` SHALL include `spawn`, `steer`, `managed`, `loader`, `loader_skills`, `interrupt` and `cwd_scope`

#### Scenario: Live limits

- **GIVEN** the config file changes `maxConcurrent` from 4 to 2
- **WHEN** the query is emitted again
- **THEN** `out.limits.maxConcurrent` SHALL be 2

#### Scenario: Unlimited concurrency

- **GIVEN** `maxConcurrent: 0`
- **WHEN** the query is emitted
- **THEN** `out.limits.maxConcurrent` SHALL be 64

#### Scenario: Background disabled

- **GIVEN** `allowBackground: false`
- **WHEN** the query is emitted
- **THEN** `out.features` SHALL be empty

### Requirement: Each activation SHALL capture the latest extension context

The activation SHALL keep the `ExtensionContext` of its most recent handler call (`session_start`, `turn_start`, `before_agent_start`, `resources_discover`, `Agent` and `AgentControl` calls). At the start of `session_shutdown`, before any other shutdown work of the extension, it SHALL mark itself shutting down and drop the context. A spawn it answers that passes validation steps 1–3 SHALL reply `no_context` while it holds no context or is shutting down.

#### Scenario: Before any handler call

- **GIVEN** an activation that has received no handler call
- **WHEN** a valid `subagents:spawn` is emitted
- **THEN** `out` SHALL be `{ ok: false, reason: "no_context" }` and nothing SHALL be created

#### Scenario: After session start

- **GIVEN** `session_start` has fired
- **WHEN** a valid `subagents:spawn` is emitted
- **THEN** the child SHALL run with the session's cwd, model and thinking level

#### Scenario: After shutdown

- **GIVEN** `session_shutdown` has fired
- **WHEN** a `subagents:spawn` is emitted
- **THEN** `out.reason` SHALL be `no_context`

#### Scenario: Spawn from a shutdown stop event

- **GIVEN** a running managed child and a `subagents:completed` handler that emits a valid `subagents:spawn`
- **WHEN** `session_shutdown` stops the child
- **THEN** that spawn's `out.reason` SHALL be `no_context`
- **AND** no further `subagents:created` SHALL be emitted

### Requirement: Bus payloads SHALL use the consumer's envelopes

`subagents:capabilities` SHALL use `{ out? }`; `subagents:spawn` `{ request, out? }` with every spawn field under `request`; `subagents:steer_request` `{ id, message, mode?, out? }`; `subagents:interrupt_request` `{ id, out? }`. A spawn whose `request` is missing or not a plain object SHALL reply `invalid` with `field: "request"`. A spawn's `field` SHALL be a path relative to `request` (e.g. `managed.owner`, `loader.noSkills`); a steer or interrupt `field` SHALL be the payload key.

#### Scenario: Missing request

- **WHEN** `subagents:spawn {}` is emitted
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "request"`

#### Scenario: Request not an object

- **WHEN** a spawn payload has `request: "go"`, `request: null` or `request: []`
- **THEN** `out.field` SHALL be `request`

#### Scenario: Fields outside the envelope

- **WHEN** a spawn payload carries `subagent_type`, `description`, `prompt` and `managed` at the top level and no `request`
- **THEN** `out.field` SHALL be `request` and nothing SHALL be created

#### Scenario: Nested field path

- **WHEN** a spawn payload has `request.loader.noSkills: "no"`
- **THEN** `out.field` SHALL be `loader.noSkills`

### Requirement: `subagents:spawn` SHALL start a managed background child with a synchronous reply

The answerer SHALL fill `out` before `emit` returns. On success it SHALL start the child through the background spawn path and reply `{ ok: true, id, agentId, status, queuePosition? }`, where `status` is `queued` or `running`. The child's `entry`, `delta` and `retry` events SHALL carry `toolCallId` `"bus:<id>"`. On rejection it SHALL reply `{ ok: false, reason, message }`, create no record, use no slot and emit no lifecycle event; only the veto path emits `subagents:before_spawn`.

#### Scenario: Accepted with a free slot

- **GIVEN** a free concurrency slot
- **WHEN** a valid spawn request is emitted
- **THEN** `out` SHALL be `{ ok: true, status: "running" }` with a `bg-` `id` and the `agentId` used on `subagents:created`

#### Scenario: Accepted while saturated

- **GIVEN** every concurrency slot is busy
- **WHEN** a valid spawn request is emitted
- **THEN** `out.status` SHALL be `queued` with `queuePosition` equal to the dock frame's

#### Scenario: Tool call id

- **WHEN** a bus-spawned child with `id` `bg-1a2b3c` appends a timeline step
- **THEN** its `subagents:entry` SHALL carry `toolCallId: "bus:bg-1a2b3c"`

#### Scenario: Background disabled

- **GIVEN** `allowBackground: false`
- **WHEN** a spawn request is emitted
- **THEN** `out.reason` SHALL be `unsupported`

### Requirement: Spawn requests SHALL be validated in a fixed order

The answerer SHALL check a spawn in this order, replying with the first failure:
1. no activation on the bus has a background registry: `unsupported`;
2. the `request` object and its fields: `invalid` with `field`, or `unsupported` for a non-whitelisted `loader` key;
3. `model` not resolvable: `invalid` with `field: "model"`;
4. no context, or shutting down: `no_context`;
5. cwd: `cwd_not_found`, `cwd_not_dir` or `cwd_out_of_scope`;
6. `before_spawn` veto: `vetoed`, with the veto reason.

#### Scenario: Missing managed

- **WHEN** a spawn's `request` has no `managed` field
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "managed"`

#### Scenario: Out-of-scope cwd

- **GIVEN** `cwdScope: "repo"` and a `cwd` outside the repository
- **WHEN** a spawn request is emitted without `cwdScope`
- **THEN** `out.reason` SHALL be `cwd_out_of_scope` and no `subagents:created` SHALL be emitted

#### Scenario: Vetoed

- **GIVEN** a `before_spawn` handler sets `veto = true, reason = "budget"`
- **WHEN** a spawn request is emitted
- **THEN** `out` SHALL be `{ ok: false, reason: "vetoed" }` with `message` containing `budget`

#### Scenario: Unknown model

- **WHEN** a spawn request names `model: "nope/none"`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "model"`, and nothing SHALL be created

#### Scenario: First failure wins

- **GIVEN** an activation with a background registry and no context
- **WHEN** a spawn's `request` has no `managed` field and names `model: "nope/none"`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "managed"`

#### Scenario: no_context only after steps 1–3

- **GIVEN** an activation with a background registry and no context
- **WHEN** a spawn's `request` is valid except `model: "nope/none"`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "model"`, not `no_context`

#### Scenario: Background check comes first

- **GIVEN** `allowBackground: false`
- **WHEN** a spawn request has an empty `prompt`
- **THEN** `out.reason` SHALL be `unsupported`

### Requirement: Spawn request fields SHALL be type-checked in a fixed order

A spawn SHALL reply `invalid` naming the first bad field in this order, type before bound. Required: `subagent_type` non-empty string; `description` string; `prompt` non-empty string; `managed` plain object; `managed.owner` non-empty string. Optional: `managed.keepAlive` boolean; `managed.idleTtlSec` finite ≥ 0; `timeout_s` finite > 0; `cwd` non-blank string; `cwdScope` `"repo"`/`"any"`; `isolated`/`inline` boolean; `tools` string[]; `ask` `false`; `model` non-empty string; `loader`.

#### Scenario: Over-long prompt

- **WHEN** a spawn request has a `prompt` of 200 001 characters
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "prompt"`

#### Scenario: Missing description

- **WHEN** a spawn's `request` has no `description`, or one of 201 characters
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "description"`

#### Scenario: keepAlive omitted

- **WHEN** a valid spawn's `managed` has no `keepAlive`
- **THEN** the spawn SHALL be accepted and the child SHALL end terminally after its run, with no `subagents:idle`

#### Scenario: Over-long owner

- **WHEN** `managed.owner` has 129 characters
- **THEN** `out.field` SHALL be `managed.owner`

#### Scenario: Bad number

- **WHEN** `managed.idleTtlSec` is `-1` or `timeout_s` is `0`
- **THEN** `out.reason` SHALL be `invalid` and `out.field` SHALL name that field

#### Scenario: Bad enum

- **WHEN** `cwdScope` is `"everywhere"`
- **THEN** `out.field` SHALL be `cwdScope`

#### Scenario: Bad boolean and array

- **WHEN** `managed.keepAlive` is `"yes"`, or `tools` is `["read", 1]`
- **THEN** `out.reason` SHALL be `invalid` and `out.field` SHALL name that field

#### Scenario: Non-string cwd

- **WHEN** `cwd` is `42`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "cwd"`
- **AND** no child SHALL be started in the parent's cwd

#### Scenario: Blank cwd

- **WHEN** `cwd` is `""` or `"   "`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "cwd"`, and no child SHALL be created

#### Scenario: Omitted cwd

- **WHEN** a valid spawn has no `cwd`
- **THEN** the spawn SHALL be accepted and the child's cwd SHALL be the parent's cwd

#### Scenario: Array managed

- **WHEN** `managed` is `[]`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "managed"`

#### Scenario: Ask true

- **WHEN** a spawn request sets `ask: true`
- **THEN** `out.field` SHALL be `ask`

### Requirement: Spawn strings, arrays and timers SHALL be bounded

A spawn SHALL reply `invalid` naming the field when a value exceeds its bound (chars = UTF-16 code units, JS `.length`): `subagent_type` 128; `description` 200; `prompt` 200 000; `managed.owner` 128; `model` 256; `cwd` 4 096; `tools` 128 entries of ≤ 128; `managed.idleTtlSec` and `timeout_s` 2 147 483 s, the largest Node timer delay. In `loader`: `extensionFactories` 16 entries; `appendSystemPrompt` 16 entries, 64 000 chars in total; `additionalSkillPaths` 64 entries of ≤ 4 096.

#### Scenario: Timer at the boundary

- **WHEN** a spawn sets `timeout_s: 2147483` and `managed.idleTtlSec: 2147483`
- **THEN** the spawn SHALL be accepted
- **AND** with `timeout_s: 2147484` instead, `out` SHALL have `reason: "invalid"` and `field: "timeout_s"`

#### Scenario: Idle TTL over the bound

- **WHEN** a spawn sets `managed.idleTtlSec: 2147484`
- **THEN** `out.field` SHALL be `managed.idleTtlSec`

#### Scenario: Over-long short strings

- **WHEN** a spawn sets `subagent_type` of 129 characters, `model` of 257, or `cwd` of 4 097
- **THEN** `out.reason` SHALL be `invalid` and `out.field` SHALL name that field

#### Scenario: Over-sized tool list

- **WHEN** a spawn sets `tools` with 129 entries, or one entry of 129 characters
- **THEN** `out.field` SHALL be `tools`

#### Scenario: Over-sized loader arrays

- **WHEN** a spawn sets `loader.appendSystemPrompt` with 17 entries, or 2 entries totalling 64 001 characters, or `loader.additionalSkillPaths` with 65 entries, or `loader.extensionFactories` with 17 entries
- **THEN** `out.reason` SHALL be `invalid` and `out.field` SHALL be `loader.<key>`

#### Scenario: Astral characters count as two

- **WHEN** `prompt` is 100 000 × `😀` (200 000 code units), or `managed.owner` is 64 × `😀`
- **THEN** the spawn SHALL be accepted
- **AND** with 100 001 × `😀` or 65 × `😀` instead, `out.field` SHALL be `prompt` or `managed.owner`

### Requirement: An array's length SHALL be checked before its entries

For `tools`, `loader.extensionFactories`, `loader.appendSystemPrompt` and `loader.additionalSkillPaths`, a spawn SHALL check that the value is an array, then its entry-count bound, and only then each entry's type and length. An over-long array SHALL reply `invalid` naming the array without reading any entry, also when an entry has a wrong type.

#### Scenario: Huge array rejected unread

- **WHEN** `tools` or `loader.additionalSkillPaths` is a 1 000 000-entry array whose first entry is a number
- **THEN** `out` SHALL have `reason: "invalid"` and `field` naming that array
- **AND** no entry SHALL be read

### Requirement: `loader` values SHALL be type-checked

`loader` SHALL be a plain object. Any key outside the whitelist SHALL reply `unsupported`, checked before value types. `extensionFactories` SHALL be an array of functions or `{ name, factory }` objects; `noExtensions`, `noContextFiles` and `noSkills` booleans; `appendSystemPrompt` and `additionalSkillPaths` string arrays; `skillsOverride` a function. A wrong type SHALL reply `invalid` with `field` `loader.<key>`.

#### Scenario: Wrong loader type

- **WHEN** a spawn request passes `loader.appendSystemPrompt: "x"`
- **THEN** `out` SHALL have `reason: "invalid"` and `field: "loader.appendSystemPrompt"`

#### Scenario: Unknown key before bad type

- **WHEN** a spawn request passes `loader: { noSkills: "no", systemPrompt: "x" }`
- **THEN** `out.reason` SHALL be `unsupported`

### Requirement: Steer and interrupt requests SHALL be validated

`subagents:steer_request` SHALL reply `invalid` unless the payload's `id` is a non-empty string ≤ 128 chars, `message` a non-empty string ≤ 200 000 chars, and `mode`, when present, `"steer"` or `"followUp"`. `subagents:interrupt_request` SHALL reply `invalid` unless `id` is a non-empty string ≤ 128 chars. The reply SHALL be a Promise of `{ ok: false, reason: "invalid", field, message }`, and no child SHALL change. Lengths count UTF-16 code units.

#### Scenario: Empty message

- **GIVEN** a managed child `bg-m` that is `idle`
- **WHEN** `subagents:steer_request { id: "bg-m", message: "" }` is emitted
- **THEN** `out` SHALL resolve to `reason: "invalid"` with `field: "message"`
- **AND** no `subagents:started` SHALL be emitted

#### Scenario: Bad mode

- **WHEN** a steer request sets `mode: "now"`
- **THEN** `out` SHALL resolve to `field: "mode"`

#### Scenario: Over-long id

- **WHEN** a steer or interrupt request names an `id` of 129 characters
- **THEN** `out` SHALL resolve to `reason: "invalid"` with `field: "id"`

#### Scenario: Interrupt without id

- **WHEN** `subagents:interrupt_request {}` is emitted
- **THEN** `out` SHALL resolve to `reason: "invalid"` with `field: "id"`

#### Scenario: Invalid interrupt changes nothing

- **GIVEN** a managed child whose prompt is in flight
- **WHEN** `subagents:interrupt_request { id: 42 }` is emitted
- **THEN** `out` SHALL resolve to `reason: "invalid"` with `field: "id"`
- **AND** the child's run SHALL continue and no `subagents:idle` with `aborted: true` SHALL be emitted

### Requirement: Synchronous request validation SHALL meet a 5 ms p99 budget

Validating one bus request runs on the emitter's stack before `emit` returns. Over 1 000 runs, validation of a maximum-size valid spawn request and each over-bound rejection SHALL take p99 ≤ 5 ms per request.

#### Scenario: Maximum-size valid request

- **WHEN** a spawn request with every string and array at its bound is validated 1 000 times
- **THEN** it SHALL be valid every time and the p99 duration SHALL be ≤ 5 ms

#### Scenario: Huge over-bound inputs

- **WHEN** a `prompt` of 50 000 000 chars, a 1 000 000-entry `tools` and a 1 000 000-entry `loader.additionalSkillPaths` are each rejected 1 000 times
- **THEN** each reply SHALL be `invalid` naming that field and each p99 duration SHALL be ≤ 5 ms

### Requirement: Per-spawn options SHALL shape the child exactly where agent `.md` values apply

- `inline: true` SHALL skip agent `.md` resolution.
- A boolean `isolated` SHALL decide context inheritance regardless of `exposeInheritanceInTool`.
- `tools` SHALL be the active-tool allowlist, intersected with the child's tools; `Agent` and `AgentControl` are always removed.
- `ask` absent or `false` SHALL give no `ask_parent`.
- `cwdScope` SHALL override the configured scope for that spawn.
- Absent `timeout_s` SHALL mean no run-time limit.

#### Scenario: Stray agent file ignored

- **GIVEN** `.pi/agents/reviewer.md` exists with a `prompt:` block
- **WHEN** a spawn request with `subagent_type: "reviewer"` and `inline: true` is emitted
- **THEN** the child's prompt SHALL NOT contain that block

#### Scenario: Isolated child

- **GIVEN** `exposeInheritanceInTool: false` and `inheritContext: true`
- **WHEN** a spawn request with `isolated: true` is emitted
- **THEN** the child's prompt SHALL NOT contain a `<parent-context>` block

#### Scenario: Tool allowlist

- **WHEN** a spawn request sets `tools: ["read", "team_send"]` and an inline extension registers `team_send`
- **THEN** the child's active tools SHALL be exactly `read` and `team_send`

#### Scenario: Any-scope cwd

- **GIVEN** `cwdScope: "repo"` in settings
- **WHEN** a spawn request sets `cwdScope: "any"` and an existing `cwd` outside the repository
- **THEN** the spawn SHALL be accepted

#### Scenario: No global run-time limit

- **GIVEN** `backgroundTimeoutSec: 60`
- **WHEN** a managed child spawned without `timeout_s` runs for 90 s
- **THEN** it SHALL NOT be stopped by the timeout

### Requirement: The `loader` subset SHALL be passed to the child resource loader

`loader` keys `extensionFactories`, `noExtensions`, `noContextFiles`, `appendSystemPrompt`, `additionalSkillPaths`, `skillsOverride` and `noSkills` SHALL be passed to the child's resource loader. `noSkills` SHALL default to `true`. The extension's own `extensionsOverride` SHALL always apply, and no other key SHALL be accepted.

#### Scenario: Inline extension loaded

- **WHEN** a spawn request passes `loader.extensionFactories: [factory]`
- **THEN** `factory` SHALL be activated on the child's own event bus and its tools SHALL be available to the child

#### Scenario: No project extensions

- **WHEN** a spawn request passes `loader.noExtensions: true`
- **THEN** no settings- or project-discovered extension SHALL load in the child

#### Scenario: No context files

- **GIVEN** an `AGENTS.md` in the child's cwd
- **WHEN** a spawn request passes `loader.noContextFiles: true`
- **THEN** the child's system prompt SHALL NOT contain that file's text

#### Scenario: Appended system prompt

- **WHEN** a spawn request passes `loader.appendSystemPrompt: ["You are teammate T."]`
- **THEN** the child's system prompt SHALL contain `You are teammate T.`

#### Scenario: Skills on request

- **WHEN** a spawn request passes `loader: { noSkills: false, additionalSkillPaths: ["/s"] }`
- **THEN** the child's loader SHALL include skills from `/s`

#### Scenario: Skills override

- **WHEN** a spawn request passes `loader: { noSkills: false, skillsOverride }` where `skillsOverride` returns only skill `a`
- **THEN** `skillsOverride` SHALL be called with the discovered skills and the child SHALL have exactly skill `a`

#### Scenario: Override key rejected

- **WHEN** a spawn request passes `loader.extensionsOverride`
- **THEN** `out.reason` SHALL be `unsupported`

### Requirement: A failing inline extension SHALL fail the run before its first prompt

When an `extensionFactories` entry throws while the child's loader loads it, the run SHALL fail before `subagents:started` and before its first prompt: `subagents:failed` SHALL be emitted with `reason: "extension_load_failed"` and an `error` containing the thrown message, the slot SHALL be released, the child SHALL be disposed, and no `subagents:idle` SHALL follow. Load errors of settings- or project-discovered extensions SHALL NOT fail the run.

#### Scenario: Throwing factory

- **GIVEN** an inline factory that throws `boom`
- **WHEN** a managed keep-alive spawn passes it in `loader.extensionFactories`
- **THEN** `subagents:failed` SHALL be emitted with `reason: "extension_load_failed"` and `error` containing `boom`
- **AND** no `subagents:started` or `subagents:idle` SHALL be emitted for it

#### Scenario: Slot freed

- **GIVEN** `maxConcurrent: 1`, a queued spawn, and a running spawn whose inline factory throws
- **WHEN** the failing child ends
- **THEN** the queued spawn SHALL start

### Requirement: A bad `skillsOverride` result SHALL fail the run before its first prompt

The extension SHALL wrap `loader.skillsOverride`. When it throws, or returns no `{ skills, diagnostics }` arrays, or more than 256 skills, the run SHALL fail before `subagents:started` and before its first prompt: `subagents:failed` with `reason: "skills_override_failed"` and an `error` naming the fault, the slot released, the child disposed, no `subagents:idle`.

#### Scenario: Too many skills

- **WHEN** a spawn's `loader.skillsOverride` returns 257 skills
- **THEN** `subagents:failed` SHALL be emitted with `reason: "skills_override_failed"`
- **AND** no `subagents:started` SHALL be emitted for it

#### Scenario: Throwing override

- **WHEN** a spawn's `loader.skillsOverride` throws `bad`
- **THEN** `subagents:failed` SHALL be emitted with `reason: "skills_override_failed"` and `error` containing `bad`

### Requirement: Inline extensions SHALL keep their non-settlement handlers

In a child, handlers that inline factory extensions register for `tool_call`, `before_agent_start` and `input` SHALL run. Only `turn_end`, `agent_end`, `agent_before_settle` and `agent_settled` handlers SHALL be removed.

#### Scenario: tool_call guard runs

- **GIVEN** an inline extension whose `tool_call` handler blocks `bash`
- **WHEN** the child calls `bash`
- **THEN** the call SHALL be blocked

#### Scenario: before_agent_start runs

- **GIVEN** an inline extension whose `before_agent_start` handler appends a system-prompt line
- **WHEN** the child's run starts
- **THEN** the handler SHALL have been called once for that run

#### Scenario: input runs

- **GIVEN** an inline extension whose `input` handler records the text it sees
- **WHEN** an idle child is continued by `subagents:steer_request { message: "next" }`
- **THEN** the handler SHALL have seen `next`

#### Scenario: Settlement handler dropped

- **GIVEN** an inline extension with an `agent_end` handler
- **WHEN** the child's run ends
- **THEN** that handler SHALL NOT be called

### Requirement: Managed children SHALL be owned by the requester

A spawn's `managed: { owner, keepAlive?, idleTtlSec? }` SHALL mark the record as managed by `owner` for its whole life. A managed child SHALL emit every lifecycle event (`created`, `started`, `entry`, `delta`, `retry`, `completed`, `failed`, `steer`, `slot`, `idle`, `disposed`). It SHALL be stopped or freed only by `subagents:stop`, its own `idleTtlSec`, its own `timeout_s`, or session shutdown.

#### Scenario: Dock row

- **WHEN** a managed child runs
- **THEN** `subagents:created` and `subagents:started` SHALL be emitted with its `agentId`, as for an `Agent` spawn

#### Scenario: Free an idle child

- **GIVEN** a managed child that is `idle`
- **WHEN** `subagents:stop { agentId }` is emitted
- **THEN** `subagents:disposed` SHALL be emitted with `reason: "cancel"`

#### Scenario: Stop a running child

- **GIVEN** a managed child that is running
- **WHEN** `subagents:stop { agentId }` is emitted
- **THEN** `subagents:completed` SHALL be emitted with `details.status: "stopped"` and no `subagents:idle` SHALL follow

#### Scenario: Stop a queued child

- **GIVEN** a managed child still `queued` before its first run
- **WHEN** `subagents:stop { agentId }` is emitted
- **THEN** `subagents:completed` SHALL be emitted with `details.status: "stopped"` and `stopReason: "queued"`
- **AND** no `subagents:started` or `subagents:idle` SHALL be emitted for it

#### Scenario: Own run-time limit

- **GIVEN** a managed child spawned with `timeout_s: 5`
- **WHEN** its run is still going 5 s after its slot was granted
- **THEN** it SHALL end `stopped` with `stoppedBy: "timeout"`

#### Scenario: Unknown child

- **WHEN** `subagents:stop` names an `agentId` no activation holds
- **THEN** no event SHALL be emitted

### Requirement: Managed keep-alive children SHALL stay idle until stopped or their own TTL elapses

With `keepAlive: true`, a managed child SHALL be parked `idle` after every run, independent of `backgroundIdleTtlSec` and `maxIdleBackground`. It SHALL be freed only by `subagents:stop`, session shutdown, or `idleTtlSec` when that is greater than 0. With `keepAlive` false or absent, it SHALL end terminally after its run.

#### Scenario: Survives the global TTL

- **GIVEN** `backgroundIdleTtlSec: 1` and a managed keep-alive child without `idleTtlSec`
- **WHEN** it idles for 5 s
- **THEN** it SHALL still be `idle` and a `steer_request` SHALL answer `started`

#### Scenario: Global TTL zero

- **GIVEN** `backgroundIdleTtlSec: 0`
- **WHEN** a managed keep-alive child finishes a run
- **THEN** it SHALL be parked `idle` and SHALL NOT be disposed

#### Scenario: Own TTL

- **GIVEN** a managed child with `idleTtlSec: 2`
- **WHEN** it idles for 2 s
- **THEN** `subagents:disposed` SHALL be emitted with `reason: "ttl"`

### Requirement: Each managed child SHALL have one bus phase and an inbox

Each managed record SHALL have one bus phase: `queued` before its first slot; `prompting` from just before `subagents:started` until the prompt returns; `settling` from then until the record is parked idle or ends; `idle` while parked; `pending-slot` from an accepted continue until its slot is granted; `terminal` once ended or disposed. It SHALL also have an inbox of steered messages. `steer_request` and `interrupt_request` SHALL act by phase; `terminal` SHALL answer `not_alive`.

#### Scenario: Phases of one run

- **GIVEN** a managed keep-alive child
- **WHEN** its first run starts, its prompt returns, it parks, and a steer continues it before a slot is free
- **THEN** its phase SHALL be `prompting`, then `settling`, then `idle`, then `pending-slot`

#### Scenario: Ended child

- **GIVEN** a managed child that was stopped
- **WHEN** a steer or interrupt request names it
- **THEN** `out` SHALL resolve to `not_alive`

### Requirement: `subagents:steer_request` SHALL steer or continue an owned child by phase

`out` SHALL be a Promise of `queued`, `started`, `not_started`, `not_alive`, `not_found`, `invalid` or `internal_error`; `mode` defaults to `steer`. By phase:
- `queued`: `not_started`;
- `prompting`: session steer/followUp, `queued` (stop requested: `not_alive`);
- `settling`: keep-alive: append to the inbox, `queued`; else `not_alive`;
- `idle`: continue with the inbox (emptied first) then the message, `started` (`queued` if no slot);
- `pending-slot`: append to the pending continue, `queued`.

#### Scenario: Continue an idle child

- **GIVEN** a managed child `idle` after run 1
- **WHEN** `subagents:steer_request { id, message }` is emitted
- **THEN** `out` SHALL resolve to `started`, `subagents:started` SHALL be emitted and the run SHALL see run 1's history

#### Scenario: Prompting child

- **GIVEN** a managed child whose prompt is in flight
- **WHEN** a steer request is emitted with `mode: "followUp"`
- **THEN** `out` SHALL resolve to `queued`

#### Scenario: Steer after a stop request

- **GIVEN** a managed keep-alive child whose prompt is in flight
- **WHEN** `subagents:stop` names it and, in the same tick, a steer request is emitted
- **THEN** `out` SHALL resolve to `not_alive`, nothing SHALL reach the session and no run 2 SHALL start
- **AND** the ending `subagents:completed` (`status: "stopped"`) SHALL carry no `discardedMessages`

#### Scenario: Queued child

- **GIVEN** a managed child still `queued` before its first run
- **WHEN** a steer request is emitted
- **THEN** `out` SHALL resolve to `not_started`

#### Scenario: Steer from the started handler

- **GIVEN** a managed child and a `subagents:started` handler that emits `subagents:steer_request { id, message: "s" }`
- **WHEN** the run starts
- **THEN** `out` SHALL resolve to `queued`
- **AND** that run SHALL deliver `s` to the model after its prompt

#### Scenario: Steer from the completed handler

- **GIVEN** a managed keep-alive child finishing run 1 and a `subagents:completed` handler that emits `subagents:steer_request { id, message: "next" }`
- **WHEN** run 1 ends
- **THEN** `out` SHALL resolve to `queued`
- **AND** `subagents:idle` for run 1 SHALL be followed by `subagents:started` for run 2, whose prompt is `next`

#### Scenario: Steer from the failed handler

- **GIVEN** a managed keep-alive child whose run 1 fails and a `subagents:failed` handler that emits a steer request
- **WHEN** run 1 ends
- **THEN** `out` SHALL resolve to `queued` and run 2 SHALL start with that message

#### Scenario: Non-keep-alive child while settling

- **GIVEN** a managed child with `keepAlive: false` and a `subagents:completed` handler that emits a steer request
- **WHEN** the run ends
- **THEN** `out` SHALL resolve to `not_alive` and no run 2 SHALL start

#### Scenario: Microtask after completed on a non-keep-alive child

- **GIVEN** a managed child with `keepAlive: false` and a `subagents:completed` handler that queues a microtask emitting a steer request
- **WHEN** the run ends
- **THEN** that `out` SHALL resolve to `not_alive`, never `queued`

#### Scenario: Steer while a continue awaits its slot

- **GIVEN** `maxConcurrent: 1` with the slot busy, and an idle managed child continued with `a` (reply `queued`)
- **WHEN** a steer request `b` is emitted
- **THEN** `out` SHALL resolve to `queued`
- **AND** when the slot frees, run 2's prompt SHALL contain `a` before `b`, and only one run SHALL start

### Requirement: Inbox messages SHALL be delivered exactly once, in order

When a managed child parks idle after a run (not an `aborted` re-park) with a non-empty inbox, the extension SHALL continue it with the whole inbox right after the `subagents:idle` emit. A steer answered in `idle`, including one from a `subagents:idle` handler, SHALL take the whole inbox before its own message. Whichever comes first SHALL empty the inbox, so each message SHALL be delivered once, in arrival order, joined with blank lines.

#### Scenario: Two inbox messages

- **WHEN** steer requests `a` then `b` land while a keep-alive run settles
- **THEN** both SHALL resolve `queued` and run 2's prompt SHALL contain `a` before `b`

#### Scenario: Steer from the idle handler with a non-empty inbox

- **GIVEN** a keep-alive child whose inbox holds `a` from its `completed` handler, and a `subagents:idle` handler that emits a steer request `b`
- **WHEN** run 1 parks
- **THEN** that `out` SHALL resolve to `started`
- **AND** exactly one run 2 SHALL start, its prompt containing `a` once, before `b`

### Requirement: A stop SHALL discard and count undelivered messages

A stop of a managed child SHALL discard its inbox and any pending continue's messages. The event ending the child SHALL carry `discardedMessages` (when > 0): `subagents:disposed` when `idle` or `settling`, or `subagents:completed` with `details.status: "stopped"` when `pending-slot`. A stop while `settling` SHALL end the child unparked, with no `subagents:idle`. The `disposed` `reason` SHALL be `shutdown` for a session-shutdown stop, `timeout` for the run timer, else `cancel`.

#### Scenario: Stop from the idle handler

- **GIVEN** a keep-alive child whose inbox holds `a`, and a `subagents:idle` handler that emits `subagents:stop`
- **WHEN** run 1 parks
- **THEN** `subagents:disposed` SHALL be emitted with `reason: "cancel"` and `discardedMessages: 1`
- **AND** no run 2 SHALL start

#### Scenario: Stop while settling

- **GIVEN** a keep-alive child and a `subagents:completed` handler that emits steer `a` and then `subagents:stop`
- **WHEN** run 1 ends
- **THEN** `subagents:disposed` SHALL be emitted with `reason: "cancel"` and `discardedMessages: 1`, and no `subagents:idle` SHALL be emitted

#### Scenario: Timeout while settling

- **GIVEN** a keep-alive child spawned with `timeout_s`, whose run timer stops it while it settles
- **WHEN** run 1 ends
- **THEN** `subagents:disposed` SHALL be emitted with `reason: "timeout"` and no `subagents:idle` SHALL be emitted

#### Scenario: Shutdown while settling

- **GIVEN** a keep-alive child stopped by session shutdown while it settles
- **WHEN** run 1 ends
- **THEN** `subagents:disposed` SHALL be emitted with `reason: "shutdown"`

#### Scenario: Stop a pending continue

- **GIVEN** `maxConcurrent: 1` with the slot busy, and an idle child continued with `a` and then steered `b`
- **WHEN** `subagents:stop` names it
- **THEN** `subagents:completed` SHALL be emitted with `details.status: "stopped"` and `discardedMessages: 2`

### Requirement: `subagents:interrupt_request` SHALL interrupt by phase without a failure

With feature `interrupt`, `out` SHALL be a Promise of `interrupted`, `not_running`, `not_alive`, `not_found`, `invalid` or `internal_error`. In `prompting` it SHALL abort the run without a stop, skipping the prompt when not yet sent, and answer `interrupted`; the run SHALL emit `subagents:completed` (partial text, never `failed`). In `queued`, `settling` and `idle` it SHALL answer `not_running` and change neither the child nor its inbox.

#### Scenario: Silent abort

- **GIVEN** a managed keep-alive child whose prompt is in flight
- **WHEN** `subagents:interrupt_request { id }` is emitted
- **THEN** `out` SHALL resolve to `interrupted`
- **AND** `subagents:completed` and then `subagents:idle` with `aborted: true` SHALL be emitted, with no `subagents:failed`

#### Scenario: Not running

- **GIVEN** a managed child that is `idle`, or `queued` before its first run
- **WHEN** an interrupt request is emitted
- **THEN** `out` SHALL resolve to `not_running` and the child SHALL be unchanged

#### Scenario: Interrupt while settling

- **GIVEN** a keep-alive child and a `subagents:completed` handler that emits steer `a` and then an interrupt request
- **WHEN** run 1 ends
- **THEN** the interrupt SHALL resolve to `not_running`
- **AND** run 2 SHALL start with `a`

#### Scenario: Stop wins

- **GIVEN** an interrupt and a `subagents:stop` land during the same run
- **WHEN** the run ends
- **THEN** it SHALL end `stopped` and no `idle` SHALL follow

### Requirement: An interrupted run SHALL park only a keep-alive child

After an interrupt in `prompting`, a keep-alive child SHALL be parked, and the `subagents:idle` after that run's `subagents:completed` SHALL carry `aborted: true`. A child without keep-alive SHALL end terminally with that `subagents:completed`, with no `subagents:idle`. A prompt the interrupt skipped SHALL go to the front of a keep-alive child's inbox, as an interrupted continue's messages do.

#### Scenario: Interrupt without keep-alive

- **GIVEN** a managed child with `keepAlive: false` whose prompt is in flight
- **WHEN** an interrupt request is emitted
- **THEN** `out` SHALL resolve to `interrupted`
- **AND** `subagents:completed` SHALL be emitted, with no `subagents:failed` and no `subagents:idle`

#### Scenario: Interrupt from the started handler

- **GIVEN** a managed keep-alive child and a `subagents:started` handler that emits an interrupt request
- **WHEN** the run starts
- **THEN** `out` SHALL resolve to `interrupted` and the model SHALL NOT be called for that run
- **AND** `subagents:completed` and then `subagents:idle` with `aborted: true` SHALL be emitted
- **AND** a later steer `n` SHALL start a run whose prompt holds the skipped prompt before `n`

#### Scenario: Interrupt from the started handler without keep-alive

- **GIVEN** a managed child with `keepAlive: false` and a `subagents:started` handler that emits an interrupt request
- **WHEN** the run starts
- **THEN** `out` SHALL resolve to `interrupted` and the model SHALL NOT be called
- **AND** `subagents:completed` SHALL be emitted and no `subagents:idle`

### Requirement: An interrupt SHALL cancel a continue that awaits its slot

In `pending-slot`, an interrupt SHALL withdraw the continue's slot request, put its messages back at the front of the inbox in order, return the record to `idle` keeping the `run` the continue drew, and emit `subagents:idle` with `aborted: true` and no `started`, `completed` or `failed`; the reply SHALL be `interrupted`. Each `subagents:idle` of a child SHALL carry a greater `run` than the one before. An `aborted` re-park SHALL NOT drain the inbox.

#### Scenario: Interrupt right after a started steer

- **GIVEN** an idle managed child at run 1, and a `steer_request` `m` that resolved `started`
- **WHEN** an interrupt request is emitted before `subagents:started` for run 2
- **THEN** `out` SHALL resolve to `interrupted`
- **AND** `subagents:idle` SHALL be emitted with `run: 2` and `aborted: true`, and no `subagents:started` for run 2 SHALL follow

#### Scenario: Idle runs strictly increase

- **GIVEN** a managed keep-alive child that emitted `subagents:idle` with `run: 1`
- **WHEN** a steer continue is interrupted before its slot, and a later steer starts a run
- **THEN** the next two `subagents:idle` emits SHALL carry `run: 2` (`aborted: true`) and then `run: 3`

#### Scenario: Interrupt a queued continue

- **GIVEN** `maxConcurrent: 1` with the slot busy, and an idle managed child whose continue resolved `queued`
- **WHEN** an interrupt request is emitted
- **THEN** `out` SHALL resolve to `interrupted` and the child SHALL NOT take the slot when it frees

#### Scenario: Interrupted messages go with the next steer

- **GIVEN** a child whose pending continue `m` was interrupted
- **WHEN** a steer request `n` is emitted
- **THEN** `out` SHALL resolve to `started` and the next run's prompt SHALL contain `m` before `n`

#### Scenario: Interrupted messages discarded by a stop

- **GIVEN** a child whose pending continue `m` was interrupted
- **WHEN** `subagents:stop` names it
- **THEN** `subagents:disposed` SHALL carry `discardedMessages: 1`

### Requirement: Queued steer and follow-up messages SHALL survive an interrupt

Messages delivered to a running child with `steer` or `followUp` (reply `queued`) that the interrupted turn did not consume SHALL stay queued in the child session, and SHALL be delivered in the child's next run after a continue.

#### Scenario: Follow-up delivered after interrupt

- **GIVEN** a running managed keep-alive child holding a queued follow-up `f`
- **WHEN** the child is interrupted and then continued with `steer_request { message: "g" }`
- **THEN** the next run SHALL see both `g` and `f`

### Requirement: Exactly one activation SHALL answer each bus request

The four request handlers (`capabilities`, `spawn`, `steer_request`, `interrupt_request`) SHALL act only while `out` is unset and SHALL set it before returning, with no await before the assignment. The claimer SHALL be picked from activation state alone; no payload field but `out` SHALL be read before the claim. Activations in one process SHALL share one registry on `globalThis` under `Symbol.for("pi-dashboard-subagents.bus")` and SHALL route only among activations on the same bus.

#### Scenario: Duplicate activation

- **GIVEN** the extension is activated twice on one bus, both with context
- **WHEN** one `subagents:spawn` is emitted
- **THEN** exactly one `subagents:created` SHALL be emitted and `out` SHALL be the first activation's reply

#### Scenario: Other bus ignored

- **GIVEN** a capable activation in a child session on its own bus, and a lead activation without context
- **WHEN** a spawn request is emitted on the lead bus
- **THEN** the lead activation SHALL answer `no_context`

### Requirement: Spawn and capability requests SHALL be answered by a capable activation

A spawn SHALL be answered by the first activation to run that has a context and a background registry and is not shutting down; one lacking either SHALL NOT claim while such an activation is on its bus. Otherwise the first to run SHALL answer by the fixed order, applying step 1 (`unsupported`) only when no activation on the bus has a registry. `subagents:capabilities` SHALL be answered by the first non-disposed activation with a registry, else by the first to run with `features: []`.

#### Scenario: Context-less activation runs first

- **GIVEN** activation A without context subscribed before activation B with context, both with a registry
- **WHEN** a valid spawn request is emitted
- **THEN** B SHALL answer `ok: true` and exactly one `subagents:created` SHALL be emitted

#### Scenario: Capable activation runs first

- **GIVEN** activation B with context subscribed before activation A without context
- **WHEN** a valid spawn request is emitted
- **THEN** B SHALL answer `ok: true`

#### Scenario: None capable, one with a registry

- **GIVEN** activation A with background off subscribed before activation B with a registry and no context
- **WHEN** a valid spawn request is emitted
- **THEN** A SHALL answer and `out.reason` SHALL be `no_context`, not `unsupported`

#### Scenario: No registry on the bus

- **GIVEN** activations A and B, both with background off
- **WHEN** a valid spawn request is emitted
- **THEN** `out.reason` SHALL be `unsupported`

#### Scenario: Capabilities from the registry holder

- **GIVEN** activation A with background off subscribed before activation B with background on
- **WHEN** `subagents:capabilities` is emitted
- **THEN** `out.features` SHALL include `spawn`

### Requirement: Id-addressed requests SHALL act on the exact owner's child

`steer_request` and `interrupt_request` SHALL be claimed by the first non-disposed activation on the bus (the first to run when all are disposed), then validated. The claimer SHALL act on the managed child with the exact `id` through its owner, never by prefix, `agentId` or session entries. A disposed owner or a tombstoned id SHALL get `not_alive`; an id nobody holds SHALL leave `out` unset. With every activation disposed, a valid request SHALL get `not_alive`.

#### Scenario: Id owned elsewhere

- **GIVEN** activation A holds `bg-a` and activation B does not
- **WHEN** a steer request for `bg-a` is emitted and B's handler runs first
- **THEN** B SHALL claim, A's child `bg-a` SHALL be steered, and `out` SHALL resolve to A's reply

#### Scenario: Finished run with two activations

- **GIVEN** activations A and B in one session, and A's managed child `bg-a` idle after a persisted run 1
- **WHEN** a steer request for `bg-a` is emitted and B's handler runs first
- **THEN** `out` SHALL resolve to `started`

#### Scenario: Prefix id

- **GIVEN** a managed child `bg-a1b2c3`
- **WHEN** a steer request names `bg-`, or `bg-a` while `bg-a1b2c3` and `bg-a9f8e7` exist
- **THEN** `out` SHALL stay unset

#### Scenario: Unknown id

- **WHEN** a steer or interrupt request names an id no activation on the bus owns
- **THEN** `out` SHALL stay unset

#### Scenario: Owner disposed

- **GIVEN** activation A owned `bg-a` and has shut down, and activation B is live on the bus
- **WHEN** a steer request for `bg-a` is emitted
- **THEN** `out` SHALL resolve to `not_alive`

#### Scenario: Interrupt unknown id

- **WHEN** `subagents:interrupt_request { id: "bg-zzzzzz" }` names an id no activation on the bus owns
- **THEN** `out` SHALL stay unset

#### Scenario: Interrupt invalid id

- **WHEN** `subagents:interrupt_request { id: "" }` is emitted
- **THEN** `out` SHALL resolve to `reason: "invalid"` with `field: "id"`

#### Scenario: Every activation disposed

- **GIVEN** the only activation on the bus owned `bg-a` and is in `session_shutdown`
- **WHEN** a steer request for `bg-a` or for an unknown id is emitted
- **THEN** `out` SHALL resolve to `not_alive`

### Requirement: A shut-down activation SHALL leave bounded tombstones

At the end of its `session_shutdown` work an activation SHALL remove itself from the registry's activations and turn its managed ids into tombstones, keeping the newest 1 000. A tombstoned id SHALL answer `not_alive` to steer and interrupt from the first non-disposed activation to run, matched by id regardless of bus. A handler of a removed activation SHALL answer only when no listed activation shares its bus. A newly minted managed id SHALL match no live managed id or tombstone.

#### Scenario: Old id after reload

- **GIVEN** an activation that spawned managed child `bg-a`, then a reload
- **WHEN** the new activation receives a steer or interrupt request for `bg-a`
- **THEN** `out` SHALL resolve to `not_alive`

#### Scenario: Activations do not grow

- **WHEN** the session reloads 3 times
- **THEN** the registry SHALL list exactly one activation for the bus

#### Scenario: Minted id avoids tombstones

- **GIVEN** a tombstoned id `bg-a1b2c3` and an id source whose first draw is `bg-a1b2c3`
- **WHEN** a spawn request is accepted
- **THEN** its `id` SHALL differ from `bg-a1b2c3`
- **AND** a steer request for `bg-a1b2c3` SHALL still resolve to `not_alive`

#### Scenario: Tombstone bound

- **GIVEN** 1 001 managed ids tombstoned in spawn order
- **WHEN** a steer request names the oldest
- **THEN** `out` SHALL stay unset, and for the newest `not_alive`

### Requirement: Activations of disposed sessions SHALL be retired

pi disposes a session without `session_shutdown`. Each activation SHALL give the registry a liveness probe that fails once pi has invalidated its extension runtime. Every registry access SHALL first retire, as at shutdown (ids tombstoned), each listed activation whose probe fails; an activation whose own captured context reads as stale SHALL retire itself and not claim. The activations list SHALL hold only live activations after each access.

#### Scenario: Disposed child sessions

- **GIVEN** 50 child sessions that each loaded the extension and were disposed
- **WHEN** the lead emits any bus request
- **THEN** the registry SHALL list only the lead's activation

#### Scenario: Stale answerer

- **GIVEN** activation A whose runtime pi invalidated, subscribed before a capable activation B on the same bus
- **WHEN** a valid spawn request is emitted
- **THEN** B SHALL answer `ok: true`, and A SHALL be gone from the registry

### Requirement: A handler exception after claiming SHALL become `internal_error`

Each bus request handler SHALL catch exceptions thrown after it decided to answer and SHALL set `out` to `{ ok: false, reason: "internal_error", message }`; for `steer_request` and `interrupt_request`, `out` SHALL be a Promise resolving to it, also when the exception occurs after the Promise was assigned. `out` SHALL NOT be left unset.

#### Scenario: Throwing context getter

- **GIVEN** a captured context whose `cwd` getter throws `gone`
- **WHEN** a valid spawn request is emitted
- **THEN** `out` SHALL be `{ ok: false, reason: "internal_error" }` with `message` containing `gone`
- **AND** no `subagents:created` SHALL be emitted

#### Scenario: Throw inside steer

- **GIVEN** an owned managed child and an orchestrator steer path that throws `x` after the reply Promise was assigned
- **WHEN** a steer request is emitted
- **THEN** `out` SHALL resolve, not reject, to `{ ok: false, reason: "internal_error" }` with `message` containing `x`

#### Scenario: Throwing id getter

- **WHEN** a steer request is emitted whose `id` getter throws `evil`
- **THEN** the first non-disposed activation SHALL claim it, `emit` SHALL return normally, and `out` SHALL resolve to `internal_error` with `message` containing `evil`

### Requirement: A run's settle event and its idle event SHALL be emitted in the same tick

For a background run that parks idle, `subagents:completed` or `subagents:failed` and the following `subagents:idle` of the same run SHALL be emitted synchronously one after the other, with no microtask or timer in between. A run that ends terminally SHALL emit no `idle`.

#### Scenario: Completed then idle

- **GIVEN** a managed keep-alive child finishing a run
- **WHEN** `subagents:completed` is observed
- **THEN** `subagents:idle` for the same `run` SHALL have been emitted before any microtask queued in the `completed` handler runs

#### Scenario: Failed then idle

- **GIVEN** a managed keep-alive child whose final reply errors
- **WHEN** `subagents:failed` is observed
- **THEN** `subagents:idle` SHALL follow in the same tick

### Requirement: Typed helpers SHALL wrap the bus API

The package entry SHALL export the payload and reply types of the four request channels, `SUBAGENTS_BUS_API_VERSION`, the feature names, and helpers that emit each request and return its `out`, so plugins need not hand-write channel names.

#### Scenario: Helper round-trip

- **WHEN** a plugin calls the exported capabilities helper with its `pi` handle
- **THEN** it SHALL receive the same object a raw `subagents:capabilities` emit would fill
