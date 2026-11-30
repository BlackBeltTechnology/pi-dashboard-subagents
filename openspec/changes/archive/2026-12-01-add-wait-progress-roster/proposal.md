# Proposal

## Why

pi-agent-dashboard change `add-agent-control-renderer` renders `AgentControl` calls as a card. While `wait` blocks, its progress updates carry `details: { progress: ids, counts }` only (`extensions/agent-control.ts:128-130`); the per-child figures (status, run, turn, activity, tokens, asking) exist only inside the text lines. The dashboard card can therefore show waited ids, counts and the time budget, but no live roster. The structured data is already computed by `statusOf` (`extensions/background-tools.ts:88-111`).

## What Changes

- Each `wait` progress update adds `details.agents`: one entry per covered child, `statusOf(record)` without `result` and `error` (the unbounded text fields; the final return carries them). Small fields (`durationMs`, `stopReason`, `stoppedBy`) stay, so the roster matches the text line, which already shows "stopped by".
- Same key and entry shape as the final return's `details.agents` (a subset), so one renderer reads both.
- Covered ids are de-duplicated (explicit `ids: ["bg-a", "bg-a"]` listed `bg-a` twice in progress text and `progress`).
- Additive: `progress` and `counts` keep their shape (apart from the de-duplication); the text lines are unchanged; the throttle (about once per second) is unchanged.
- No new setting, no new tool parameter.

## Capabilities

### Modified Capabilities
- `subagent-orchestration`: "Blocking `wait` SHALL stream per-child progress" — updates also carry the slim per-child status in `details.agents`.

## Impact

- `extensions/agent-control.ts` (progress push), `extensions/background-tools.ts` (slim status helper), tests in `extensions/__tests__/agent-control.test.ts`.
- Payload: about 200–300 bytes per covered child per update; bounded by the existing throttle and the covered set.
- Consumers that ignore `details` see no change. The dashboard card degrades without this field, so release order is free.
