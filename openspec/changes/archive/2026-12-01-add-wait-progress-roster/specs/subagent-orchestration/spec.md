# Spec Delta

## ADDED Requirements

### Requirement: `wait` progress updates SHALL carry a structured per-child roster

Each `wait` progress update SHALL include `details.agents`: one entry per covered child, same order and length as `details.progress`. An entry SHALL hold the fields of that child's final-return `details.agents` entry except `result` and `error`. Absent fields SHALL be omitted, never `undefined`. `details.progress`, `details.counts` and the text lines SHALL keep their existing shape.

#### Scenario: Roster mirrors the progress line

- **GIVEN** `bg-a` is running at turn 3 with 1.2k tokens and activity "reading"
- **WHEN** `AgentControl({ action: "wait" })` blocks
- **THEN** the first update's `details.agents` SHALL equal one entry with `id: "bg-a"`, `status: "running"`, `run: 1`, `turns: 3`, `activity: "reading"` and `tokens: "1.2k"`
- **AND** `details.progress` SHALL equal `["bg-a"]` and `details.counts` SHALL be present

#### Scenario: Roster follows changes

- **GIVEN** a blocking `wait` covering running `bg-a`
- **WHEN** `bg-a` reaches turn 4 and the next update is sent
- **THEN** that update's `bg-a` entry SHALL have `turns: 4`
- **AND** the entry from the earlier update SHALL still have `turns: 3`

#### Scenario: Finished child carries no result or error

- **GIVEN** `bg-a` is idle after a run that failed with error "boom" and was stopped by the user
- **WHEN** `AgentControl({ action: "wait", ids: ["bg-a", "bg-b"] })` sends a progress update while `bg-b` runs
- **THEN** the `bg-a` entry SHALL have no `result` and no `error` field
- **AND** it SHALL carry `durationMs`, `stopReason` and `stoppedBy` as in the final return

#### Scenario: Queued child

- **GIVEN** `bg-q` is queued at position 2
- **WHEN** `wait` sends a progress update
- **THEN** the `bg-q` entry SHALL have `status: "queued"` and `queuePosition: 2` and no `activity`

#### Scenario: Asking child

- **GIVEN** `bg-a` is asking question `q1`
- **WHEN** `wait` sends a progress update
- **THEN** the `bg-a` entry's `asking` SHALL equal the ask form shown in the same update's `bg-a` text line

#### Scenario: Unknown and ambiguous ids are not in the roster

- **GIVEN** `bg-a` is running and `bg-nope` resolves to no child
- **WHEN** `AgentControl({ action: "wait", ids: ["bg-a", "bg-nope"] })` sends a progress update
- **THEN** `details.agents` SHALL hold only the `bg-a` entry and `details.progress` SHALL equal `["bg-a"]`

#### Scenario: Duplicate ids are covered once

- **GIVEN** `bg-a` is running
- **WHEN** `AgentControl({ action: "wait", ids: ["bg-a", "bg-a"] })` sends a progress update
- **THEN** `details.progress`, `details.agents` and the text lines SHALL each hold `bg-a` once

#### Scenario: Child leaves the default roster when it stops being live

- **GIVEN** a `wait` without `ids` covering running `bg-a` and `bg-b`
- **WHEN** `bg-a` finishes and the wait keeps blocking (until `"all"`)
- **THEN** the next update's `details.agents` SHALL hold only `bg-b`

#### Scenario: Managed child

- **GIVEN** managed child `bg-m` is running
- **WHEN** `wait` without `ids` sends a progress update
- **THEN** `bg-m` SHALL NOT be in `details.agents`
- **AND** `ids: ["bg-m"]` SHALL still be refused with `managed_child` before any progress update

#### Scenario: Nothing covered

- **GIVEN** no child is queued, running or asking, and `bg-a` is finished-unread
- **WHEN** `AgentControl({ action: "wait" })` sends its first progress update
- **THEN** `details.agents` SHALL be an empty array and the text SHALL be "Waiting…"
