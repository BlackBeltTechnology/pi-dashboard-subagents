# subagent-usage-accounting Specification

## Purpose
Attribute the model usage of every subagent run to the parent session's usage and cost accounting, so the parent's cost totals and per-model stats include subagent spend.

## Requirements

### Requirement: Subagent model usage SHALL be recorded in the parent session

For every assistant message a subagent finishes that carries usage, the extension SHALL record one usage entry in the parent session. The entry SHALL have `kind` `"subagent"`, the child message's `provider` and `model`, the child message's full `usage` (input, output, cache read, cache write, total tokens and cost) unchanged, and a `note` that names the subagent type and agent id. This SHALL apply to foreground and background subagents alike.

#### Scenario: Foreground run with two turns
- **GIVEN** a foreground subagent of type `Explore` whose run produces two assistant messages with usage
- **WHEN** the run completes
- **THEN** the parent session SHALL contain two usage entries with `kind` `"subagent"`, each carrying the provider, model and usage of its child message
- **AND** each entry's `note` SHALL contain `Explore` and the subagent's agent id

#### Scenario: Parent totals include subagent cost
- **GIVEN** a subagent run whose assistant messages cost a total of 0.12
- **WHEN** the run ends
- **THEN** the parent session's cost total SHALL be 0.12 higher than it was before the run

#### Scenario: Message without usage
- **WHEN** a subagent's assistant message ends with no `usage`
- **THEN** no usage entry SHALL be recorded for that message

### Requirement: Usage SHALL be recorded regardless of run outcome

Spend that already happened SHALL be recorded whether the run completes, fails, is aborted or is cancelled.

#### Scenario: Failed run after a billed turn
- **GIVEN** a subagent whose first assistant message completes with usage and whose second turn fails
- **WHEN** the run ends as failed
- **THEN** the parent session SHALL contain the usage entry for the first message

#### Scenario: Aborted background run
- **GIVEN** a background subagent that finished one billed assistant message
- **WHEN** it is cancelled through `AgentControl`
- **THEN** the parent session SHALL contain the usage entry for that message

### Requirement: Subagent usage outside its assistant messages SHALL roll up to the parent

When a subagent's run ends, the usage entries and usage-carrying compactions in its session SHALL be recorded in the parent with `kind` `"subagent"`, each at most once across all runs of that subagent. Usage entries keep their provider, model and usage; compactions use the subagent's current model.

#### Scenario: Extension usage inside a subagent reaches the parent
- **GIVEN** an extension loaded in a subagent records a usage entry of kind `cache_warm` in the subagent's session
- **WHEN** the subagent's run ends
- **THEN** the parent session SHALL contain a `kind` `"subagent"` usage entry with that entry's provider, model and usage, and a note containing `cache_warm`

#### Scenario: Subagent auto-compaction is billed to the parent
- **GIVEN** a subagent's session compacts with summary usage during its run
- **WHEN** the run ends
- **THEN** the parent session SHALL contain a `kind` `"subagent"` usage entry with that compaction usage and a note containing `compaction`

#### Scenario: Continued background subagent
- **GIVEN** a background subagent whose first run's extra usage was already recorded in the parent
- **WHEN** it is continued with `steer` and its second run ends
- **THEN** only extra usage accounted during the second run SHALL be recorded

### Requirement: Recording SHALL degrade silently on pi without usage entries

When the host pi does not provide a way for extensions to record usage, the extension SHALL skip recording without error, warning output or any change to spawning, results or `subagents:*` events.

#### Scenario: Older pi host
- **GIVEN** a pi host whose extension API has no usage-recording function
- **WHEN** a subagent runs to completion
- **THEN** the `Agent` result and every `subagents:*` event SHALL be the same as without this change
- **AND** no error SHALL be raised

### Requirement: Recording failures SHALL NOT affect the subagent

A failure while recording usage SHALL NOT fail, abort or change the result of the subagent run.

#### Scenario: Recording throws
- **GIVEN** recording a usage entry throws
- **WHEN** a subagent run completes
- **THEN** the `Agent` result SHALL be the completed result it would otherwise have been
