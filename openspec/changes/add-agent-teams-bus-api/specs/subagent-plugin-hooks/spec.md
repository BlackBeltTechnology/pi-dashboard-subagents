## MODIFIED Requirements

### Requirement: `subagents:before_spawn` SHALL let a plugin veto or patch any spawn

Before any record, event or slot use, the extension SHALL emit `subagents:before_spawn` with a mutable `{ args, background, managed?, veto?, reason?, patch? }`. If a handler sets `veto: true`, `Agent` SHALL return an error result containing `reason` (`subagents:spawn` SHALL reply `vetoed` with it) and nothing SHALL be created. `patch` MAY override `prompt`, `model` and `description`, except for managed spawns, where it SHALL be ignored. It SHALL apply to foreground and background spawns.

#### Scenario: Veto

- **GIVEN** a handler sets `veto = true, reason = "budget exceeded"`
- **WHEN** `Agent` is called
- **THEN** the call SHALL return an error result containing `budget exceeded`
- **AND** no `subagents:created` SHALL be emitted

#### Scenario: Patch prompt

- **GIVEN** a handler sets `patch = { prompt: "X" }`
- **WHEN** `Agent` is called
- **THEN** the subagent SHALL run with prompt `X`

#### Scenario: Managed spawn is veto-only

- **GIVEN** a handler sets `patch = { prompt: "X", model: "m" }` without a veto
- **WHEN** a `subagents:spawn` request with `managed` is emitted
- **THEN** the handler SHALL see `managed.owner` and `background: true`
- **AND** the child SHALL run with the requested prompt and model

#### Scenario: Managed spawn vetoed

- **GIVEN** a handler sets `veto = true, reason = "budget"`
- **WHEN** a `subagents:spawn` request with `managed` is emitted
- **THEN** the reply SHALL be `vetoed` and no `subagents:created` SHALL be emitted
