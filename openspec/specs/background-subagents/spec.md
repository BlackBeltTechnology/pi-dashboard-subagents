# background-subagents Specification

## Purpose
Lets the parent LLM start subagents that run without blocking it, then check, wait on, read the messages of, list and cancel them, with safeguards against forgotten queued work.

## Requirements

### Requirement: Background support SHALL be controlled by the `allowBackground` setting

`DashboardAgentSettings` SHALL gain `allowBackground: boolean` (default `true`), read once at activation. When `false`, the `Agent` schema SHALL NOT include `run_in_background` or `timeout_s`, and `AgentControl` SHALL NOT be registered. When `true`, both parameters and `AgentControl` SHALL be present. Changes SHALL apply only after re-activation.

#### Scenario: Enabled by default

- **GIVEN** no `allowBackground` key in the config file
- **WHEN** the extension activates
- **THEN** the `Agent` schema SHALL include optional `run_in_background` and `timeout_s`
- **AND** the tool `AgentControl` SHALL be registered

#### Scenario: Disabled hides the feature entirely

- **GIVEN** `allowBackground: false`
- **WHEN** the extension activates
- **THEN** only the `Agent` tool SHALL be registered
- **AND** its schema SHALL NOT contain `run_in_background` or `timeout_s`

#### Scenario: Setting change needs reload

- **GIVEN** the extension activated with `allowBackground: true`
- **WHEN** the config file is edited to `false` without `/reload`
- **THEN** the registered tools and schema SHALL stay unchanged

### Requirement: `Agent` with `run_in_background: true` SHALL return immediately with an id

The call SHALL register the subagent and return without awaiting it. The text result SHALL contain a short id (`bg-` prefix), the queue position or `running`, and the counts of running, queued and finished-unread background subagents, managed children excluded. The run SHALL proceed as a foreground run (same events, semaphore, queue info, `subagents:stop`). Interrupting the parent turn SHALL NOT abort it.

#### Scenario: Immediate return while the run continues

- **WHEN** the LLM calls `Agent` with `run_in_background: true`
- **THEN** the tool call SHALL resolve before the subagent reaches a terminal state
- **AND** the result text SHALL include an id starting with `bg-`
- **AND** `subagents:created`, `subagents:started`, `subagents:entry` and the terminal event SHALL still be emitted for that subagent with `details.background === true`

#### Scenario: Several background subagents at once

- **GIVEN** `maxConcurrent: 2`
- **WHEN** 3 background `Agent` calls are made
- **THEN** all 3 calls SHALL return ids immediately
- **AND** at most 2 SHALL run at once, the third reporting `queued`

#### Scenario: Parent interrupt does not cancel background work

- **GIVEN** a running background subagent
- **WHEN** the parent turn's abort signal fires
- **THEN** the background subagent SHALL keep running

#### Scenario: The early tool result does not carry the run id

- **WHEN** a background `Agent` call returns
- **THEN** its result `details` SHALL NOT contain `agentId`
- **AND** SHALL contain `background: true` and the short `id`

#### Scenario: Counts exclude managed children

- **GIVEN** two running managed children and no other background subagent
- **WHEN** a background `Agent` call returns
- **THEN** its counts SHALL read 1 running

### Requirement: The `messages` action SHALL return a paged, bounded view of a subagent's timeline

`AgentControl({ action: "messages", id, from?, limit?, kinds? })` SHALL work on queued, running, idle and finished background subagents. Without `from` it SHALL return the last `limit` (default 20) entries, with `total` and `next_from`. `kinds` SHALL filter before paging. Each entry field SHALL be cut to `entryFieldMaxChars` and the response bounded by `resultMaxChars`. The tool description SHALL mark this action as debug-only, and point orchestration to `wait`, `status` and `steer`.

#### Scenario: Tail by default

- **GIVEN** a subagent with 50 timeline entries
- **WHEN** `AgentControl({ action: "messages", id })` is called
- **THEN** entries 30–49 SHALL be returned with `total: 50`

#### Scenario: Incremental read of a running subagent

- **GIVEN** a previous call returned `next_from: 12`
- **WHEN** `AgentControl({ action: "messages", id, from: 12 })` is called after more steps ran
- **THEN** only entries from index 12 onward SHALL be returned

#### Scenario: Kind filter

- **WHEN** `AgentControl({ action: "messages", id, kinds: ["text"] })` is called
- **THEN** only `text` entries SHALL be returned

#### Scenario: Debug-only description

- **WHEN** `AgentControl` is registered
- **THEN** its description SHALL call `messages` a debug view and direct orchestration to `wait`, `status` and `steer`

### Requirement: The `list` action SHALL list the session's background subagents

`AgentControl({ action: "list" })` SHALL return every background subagent of the current activation except managed children, with id, `subagent_type`, description, status (including `idle`), run, age, token total, cwd and whether a finished result is unread. It SHALL end with counts of running, queued, idle and finished-unread, managed children excluded.

#### Scenario: Mixed states listed

- **GIVEN** one running, one queued, one idle and one completed background subagent
- **WHEN** `AgentControl({ action: "list" })` is called
- **THEN** all four SHALL be listed with their statuses and cwds
- **AND** the counts line SHALL read 1 running, 1 queued, 1 idle, and the finished-unread count

#### Scenario: List hides managed children

- **GIVEN** one managed and one non-managed background subagent
- **WHEN** `AgentControl({ action: "list" })` is called
- **THEN** only the non-managed subagent SHALL be listed and counted

### Requirement: The `cancel` action SHALL stop background subagents through the shared stop path

`cancel` SHALL take `ids` (list, `"all"` = non-managed) and optional `status` (`queued`|`running`|`idle`). For calls with no managed id (else `managed_child`), queued/running ones SHALL stop via `subagents:stop` (`stoppedBy: "tool"`), settling any `ask_parent`; idle ones SHALL be disposed, keeping the last result; each id SHALL get `stopped`, `disposed`, `already_finished` or `not_found` at once. Partial timelines SHALL stay readable. The return SHALL end with touched children's progress lines.

#### Scenario: Cancel a running subagent

- **WHEN** `AgentControl({ action: "cancel", ids: ["bg-a"] })` is called on a running subagent
- **THEN** the outcome SHALL be `stopped`
- **AND** the subagent SHALL emit `subagents:completed` with `details.status: "stopped"`, `stopReason: "running"`, `stoppedBy: "tool"`
- **AND** the `messages` action SHALL still return its entries

#### Scenario: Progress line in the return

- **GIVEN** `bg-a` is running with 1.2k tokens
- **WHEN** `AgentControl({ action: "cancel", ids: ["bg-a"] })` is called
- **THEN** the return SHALL include `bg-a`'s progress line with `1.2k tokens`

#### Scenario: Bulk-cancel the queue

- **GIVEN** 2 running and 5 queued background subagents
- **WHEN** `AgentControl({ action: "cancel", ids: "all", status: "queued" })` is called
- **THEN** the 5 queued SHALL end `stopped` with `stopReason: "queued"` without starting
- **AND** the 2 running SHALL be unaffected

#### Scenario: Dispose an idle subagent

- **GIVEN** `bg-a` is `idle`
- **WHEN** `AgentControl({ action: "cancel", ids: ["bg-a"] })` is called
- **THEN** the outcome SHALL be `disposed`, its last result SHALL stay readable, and `steer` on it SHALL return `not_alive`

#### Scenario: Already finished

- **WHEN** `cancel` targets a disposed subagent
- **THEN** its outcome SHALL be `already_finished` and its stored result SHALL be unchanged

#### Scenario: Bus stop on a background subagent

- **WHEN** `subagents:stop` names a running background subagent
- **THEN** it SHALL end `stopped` with `stoppedBy: "event"` and its stored result SHALL reflect that

#### Scenario: Cancel all keeps managed children

- **GIVEN** a running managed child and a running non-managed background subagent
- **WHEN** `AgentControl({ action: "cancel", ids: "all" })` is called
- **THEN** only the non-managed subagent SHALL be stopped

#### Scenario: Cancel naming a managed id

- **GIVEN** a managed child `bg-m` and a running non-managed `bg-a`
- **WHEN** `AgentControl({ action: "cancel", ids: ["bg-a", "bg-m"] })` is called
- **THEN** it SHALL return the `managed_child` error with no per-id outcome, and `bg-a` SHALL keep running

### Requirement: Outstanding background subagents SHALL be capped by `maxBackgroundPending`

`DashboardAgentSettings` SHALL gain `maxBackgroundPending` (default `8`, `0` = unlimited), read per call. A background spawn while queued+running background subagents ≥ the cap SHALL be rejected as an error result naming the outstanding ids and suggesting the `AgentControl` `status` or `cancel` action. No record or events SHALL be created. Foreground calls, idle subagents and managed children SHALL NOT count.

#### Scenario: Ninth spawn rejected

- **GIVEN** `maxBackgroundPending: 8` and 8 background subagents queued or running
- **WHEN** another background `Agent` call is made
- **THEN** it SHALL return an error result listing the 8 ids
- **AND** no `subagents:created` SHALL be emitted for it

#### Scenario: Foreground unaffected

- **GIVEN** 8 outstanding background subagents and `maxBackgroundPending: 8`
- **WHEN** a foreground `Agent` call is made
- **THEN** it SHALL NOT be rejected by the pending cap

#### Scenario: Managed children not counted

- **GIVEN** `maxBackgroundPending: 2` and 3 running managed children
- **WHEN** a background `Agent` call is made
- **THEN** it SHALL be accepted

### Requirement: Background subagents SHALL honor an optional run-time limit

`DashboardAgentSettings` SHALL gain `backgroundTimeoutSec` (default `0` = off); `Agent` SHALL accept `timeout_s` overriding it per call. A managed child SHALL use only its own `timeout_s`, if given, and never `backgroundTimeoutSec`. The limit SHALL count from slot grant. On expiry the subagent SHALL be stopped through the shared stop path with `stopReason: "running"` and `stoppedBy: "timeout"`.

#### Scenario: Timeout aborts a long run

- **GIVEN** a background spawn with `timeout_s: 60`
- **WHEN** the run is still going 60 s after starting
- **THEN** it SHALL end `stopped` with `stoppedBy: "timeout"`

#### Scenario: Queue time not counted

- **GIVEN** `timeout_s: 60` and the subagent waited 120 s in `queued`
- **WHEN** it starts running
- **THEN** it SHALL still have 60 s before the limit applies

#### Scenario: Managed child ignores the global limit

- **GIVEN** `backgroundTimeoutSec: 60` and a managed child spawned without `timeout_s`
- **WHEN** its run is still going 90 s after starting
- **THEN** it SHALL NOT be stopped

### Requirement: Background subagents SHALL be stopped on session shutdown

On `session_shutdown`, every queued or running background subagent of the activation SHALL be stopped through the shared stop path with `stoppedBy: "shutdown"`. Every idle one SHALL be disposed, every pending `ask_parent` SHALL be settled, and no push SHALL be sent afterwards. The handler SHALL be idempotent.

#### Scenario: Shutdown with work outstanding

- **GIVEN** 1 running, 1 queued and 1 idle background subagent
- **WHEN** `session_shutdown` fires
- **THEN** the running and queued SHALL end `stopped` with `stoppedBy: "shutdown"`, the idle SHALL be disposed, and no slot SHALL stay held

#### Scenario: No push after shutdown

- **GIVEN** a batch push is pending
- **WHEN** `session_shutdown` fires
- **THEN** no `sendMessage` SHALL be made on the parent

### Requirement: Background subagents SHALL be managed through one `AgentControl` tool

Every parent-side background operation SHALL be an `action` of one tool, `AgentControl`: `wait`, `list`, `messages`, `cancel`, `reply`, `steer`. Each action SHALL accept only its own parameters. An unknown action or missing required parameters SHALL return an error naming the valid actions. `AgentStatus`, `AgentMessages`, `AgentList`, `AgentCancel` and a `status` action SHALL NOT be registered. Naming a managed child by id SHALL return a `managed_child` error with the owner, acting on no id.

#### Scenario: One tool for every action

- **WHEN** the extension activates with `allowBackground: true`
- **THEN** exactly two tools SHALL be registered: `Agent` and `AgentControl`

#### Scenario: Unknown action

- **WHEN** `AgentControl({ action: "explode" })` is called
- **THEN** it SHALL return an error result listing `wait`, `list`, `messages`, `cancel`, `reply` and `steer`

#### Scenario: Former status action

- **WHEN** `AgentControl({ action: "status", ids: ["bg-a"] })` is called
- **THEN** it SHALL return an error result naming the valid actions and pointing to `wait` with `until: "none"`

#### Scenario: Missing parameters

- **WHEN** `AgentControl({ action: "reply" })` is called without `id`, `question_id` and `answer` or `replies`
- **THEN** it SHALL return an error result naming the missing parameters

#### Scenario: Explicit managed id refused

- **GIVEN** a managed child `bg-m` owned by `agent-teams`
- **WHEN** `AgentControl({ action: "steer", id: "bg-m", message: "x" })` is called
- **THEN** it SHALL return an error result with `reason: "managed_child"` naming `agent-teams`
- **AND** no `subagents:steer` SHALL be emitted

#### Scenario: Mixed ids refused as a whole

- **GIVEN** a managed child `bg-m` and a running non-managed `bg-a`
- **WHEN** `AgentControl({ action: "cancel", ids: ["bg-a", "bg-m"] })` is called
- **THEN** it SHALL return the `managed_child` error and `bg-a` SHALL keep running

### Requirement: Finished background results SHALL be stored and readable

At the end of every run, the extension SHALL store status, result text or error, token usage, turns, duration, run number and the timeline, readable for the rest of the session through `wait` with explicit `ids`. Delivery into the parent is governed by the `subagent-orchestration` push requirement and the `notifyParent` setting.

#### Scenario: Result available later

- **GIVEN** a background subagent completed while the parent was idle
- **WHEN** the LLM later calls `AgentControl({ action: "wait", ids, until: "none" })` with its id
- **THEN** the stored result text SHALL be returned, together with its turns and tokens
