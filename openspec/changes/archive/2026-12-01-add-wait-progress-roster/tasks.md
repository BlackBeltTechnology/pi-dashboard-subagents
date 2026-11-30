# Tasks

## 1. Progress status helper

- [x] 1.1 Write failing tests A1–A6 from `test-plan.md` in `extensions/__tests__/agent-control.test.ts`. Verify: `npm test` fails on the missing export.
- [x] 1.2 In `extensions/background-tools.ts` add optional `now` to `statusOf` (forwarded to `askLineOf`), and add `progressStatusOf(record, now)` + type `BackgroundAgentProgress = Omit<BackgroundAgentStatus, "result" | "error">` (design D1–D3). Verify: A1–A6 pass; existing tests pass; `npm run typecheck` clean.
- [x] 1.3 Update the `background-tools.ts` sidecar/row in `extensions/` AGENTS records (new export, `statusOf(now)`, `See change: add-wait-progress-roster`). Verify: row present.

## 2. Roster in `wait` progress frames

- [x] 2.1 Write failing tests B1–B10 from `test-plan.md`; keep B11/B12 (existing throttle test) and add an `agents` assertion to it. Verify: new tests fail before 2.2/2.3.
- [x] 2.2 In `waitAction` (`extensions/agent-control.ts`): one `now` per frame; text uses `progressLine(r, now)`; add `agents: recs.map((r) => progressStatusOf(r, now))` to `details` (design D3, D5). Verify: B1–B6, B8–B12 pass.
- [x] 2.3 De-duplicate explicit ids in `watched()` with `new Set(ids)` (design D4). Verify: B7 passes; C1–C3 pass.
- [x] 2.4 Update the `agent-control.ts` AGENTS row and add a CHANGELOG entry (additive `details.agents` on `wait` progress; duplicate ids covered once). Verify: entries present.

## 3. Integration

- [x] 3.1 Run `npm test`, `npm run typecheck` (C4; no build script) and `openspec validate add-wait-progress-roster --strict`. Verify: all pass.

## Workflow follow-up

- Sync specs and archive the change after release.
