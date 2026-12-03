# Tasks

## 1. Dependency and test harness

- [x] 1.1 Bump the `@earendil-works/pi-coding-agent`, `pi-ai` and `pi-tui` dev dependencies to `^1.8.0` and leave the peer range unchanged. Verify: `npm ci && npm run build && npm test` passes on the current suite.
- [x] 1.2 Add a test helper that builds a parent `pi` double recording `appendUsage` calls, plus a variant without `appendUsage`. Verify: the helper is used by the tests in groups 2–4.

## 2. Direct subagent usage (D1, D4)

- [x] 2.1 Write failing tests: a foreground run with two faux assistant messages records two `kind:"subagent"` entries with the provider, model and full usage (including cache and cost) unchanged, and a note of `"<type> <agentId>"`; a message without `usage` records nothing. Verify: the tests fail.
- [x] 2.2 In the child `message_end` branch of `extensions/agent.ts`, record each assistant message's usage through the feature-detected `appendUsage`. Verify: the 2.1 tests pass.
- [x] 2.3 Tests for outcome independence: a failed second turn, a parent abort mid-run, and an `AgentControl` cancel of a background child each still record the billed messages. Verify: the tests pass.

## 3. Extra child usage roll-up (D2)

- [x] 3.1 Write failing tests: a child whose in-memory session holds a `usage` entry and a compaction with `usage` forwards both to the parent at run end (kind `subagent`, notes carrying the original kind / `compaction`); a background child continued with `steer` forwards only entries added after the first run. Verify: the tests fail.
- [x] 3.2 Add the per-child forwarded-id set and a forwarding step on every run-end path (completed, failed, aborted, background idle). Verify: the 3.1 tests pass.

## 4. Degradation and isolation (D3)

- [x] 4.1 Tests: on a host without `appendUsage`, the `Agent` result and the `subagents:*` payloads match the snapshot from before the change; when `appendUsage` throws, the run still completes with the same result. Verify: the tests pass.
- [x] 4.2 Integration check with a real pi 1.8 `AgentSession` as the parent (faux provider): after a subagent run, the parent's session stats cost includes the child cost and the parent's rebuilt LLM context is unchanged. Verify: the test passes.

## 5. Docs

- [x] 5.1 README: describe parent cost accounting for subagents, the pi >= 1.8 requirement for it, and what happens if the session switches while a background child runs. Verify: the README section exists.
- [x] 5.2 Update the `extensions/agent.ts.AGENTS.md` sidecar and the `extensions/AGENTS.md` row with `See change: record-subagent-usage`. Verify: `kb_search "appendUsage"` finds the row.

## Workflow follow-up

- File a pi-agent-dashboard follow-up if its session cost view does not count `type:"usage"` entries.
- Archive with `openspec archive record-subagent-usage` after verify.
