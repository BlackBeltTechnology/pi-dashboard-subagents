## MODIFIED Requirements

### Requirement: Background subagents SHALL be given an `ask_parent` tool

Every background subagent's tool set SHALL include `ask_parent({ question })`, except children spawned through `subagents:spawn` with `ask: false`, or a bus spawn without `ask`. Foreground subagents SHALL NOT receive it. A call SHALL post a `question` entry with a fresh `question_id` and block until the parent replies or the subagent is stopped. There SHALL be no ask timeout.

#### Scenario: Foreground child has no ask tool

- **WHEN** a foreground `Agent` call spawns a subagent
- **THEN** the subagent's active tools SHALL NOT include `ask_parent`

#### Scenario: Bus spawn without ask

- **WHEN** a `subagents:spawn` request with `ask: false`, or with no `ask`, starts a child
- **THEN** the child's active tools SHALL NOT include `ask_parent`, even when `tools` lists it

#### Scenario: Answer returned as tool result

- **GIVEN** a background subagent blocked in `ask_parent` with `question_id: q1`
- **WHEN** the parent calls `AgentControl({ action: "reply", id, question_id: "q1", answer: "JWT" })`
- **THEN** the subagent's `ask_parent` call SHALL return a result containing `JWT`

#### Scenario: Late reply still delivered

- **GIVEN** a background subagent has been blocked in `ask_parent` for an hour
- **WHEN** the parent calls `reply` for that `question_id`
- **THEN** `ask_parent` SHALL return the answer and the subagent SHALL continue

#### Scenario: Manual kill while asking

- **GIVEN** a subagent has been blocked in `ask_parent` with no reply
- **WHEN** it is stopped by `cancel` from the parent, or by a `subagents:stop` event from any emitter
- **THEN** the pending ask SHALL settle with `via: "cancel"`, the subagent SHALL end `stopped`, and no slot or pending re-acquire SHALL remain

#### Scenario: Other stops while asking

- **WHEN** a subagent blocked in `ask_parent` hits its run time limit, or the session shuts down
- **THEN** the pending ask SHALL settle and SHALL NOT keep the subagent alive

### Requirement: Finished background subagents SHALL stay idle until evicted

After a background run ends, the subagent's session SHALL stay alive with status `idle` and SHALL release its concurrency slot. It SHALL be disposed when idle longer than `backgroundIdleTtlSec` (default 600; `0` disposes at once), when idle subagents exceed `maxIdleBackground` (default 4, oldest first), on `cancel`, or on `session_shutdown`. Managed keep-alive children SHALL be exempt from the TTL and the idle cap.

#### Scenario: Idle releases the slot

- **GIVEN** `maxConcurrent: 1` and background subagent `bg-a` finishing run 1
- **WHEN** another background `Agent` call is queued
- **THEN** it SHALL start once `bg-a` becomes idle

#### Scenario: Idle cap evicts oldest

- **GIVEN** `maxIdleBackground: 2` and idle subagents `bg-a` (oldest) and `bg-b`
- **WHEN** `bg-c` becomes idle
- **THEN** `bg-a` SHALL be disposed and SHALL answer `steer` with `not_alive`

#### Scenario: TTL zero keeps old behaviour

- **GIVEN** `backgroundIdleTtlSec: 0`
- **WHEN** a background run ends
- **THEN** the session SHALL be disposed immediately and the stored result SHALL stay readable

#### Scenario: Managed idle children neither evicted nor counted

- **GIVEN** `maxIdleBackground: 1`, one idle non-managed subagent `bg-a` and two idle managed keep-alive children
- **WHEN** `bg-b` (non-managed) becomes idle
- **THEN** only `bg-a` SHALL be disposed and both managed children SHALL stay idle

## ADDED Requirements

### Requirement: Managed children SHALL post no mailbox entries

A managed child's run results SHALL NOT become pending mailbox entries. For a managed child, no `subagents:mail`, `subagents:push` or `subagents:result_read` SHALL be emitted, and no message SHALL be sent to the parent. Its runs SHALL still be persisted as `subagents:run` entries. `wait` without `ids` SHALL NOT watch managed children.

#### Scenario: No push to the lead

- **GIVEN** `notifyParent: true` and an idle parent
- **WHEN** a managed child finishes a run
- **THEN** no `sendMessage` SHALL be made on the parent
- **AND** a `subagents:run` custom entry SHALL be appended

#### Scenario: Wait never returns a managed result

- **GIVEN** a managed child finished a run and a non-managed child is running
- **WHEN** `AgentControl({ action: "wait", until: "all" })` returns
- **THEN** its entries SHALL contain no entry for the managed child

#### Scenario: Default wait skips managed children

- **GIVEN** one running managed child and no other background subagent
- **WHEN** `AgentControl({ action: "wait" })` is called
- **THEN** it SHALL return at once saying there is nothing to wait for
