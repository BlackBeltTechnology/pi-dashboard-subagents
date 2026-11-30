# Design

## Context

`waitAction` (`extensions/agent-control.ts`) builds each throttled progress frame from `watched()` records: text = `progressLine(r)` per record, `details = { progress: ids, counts }`. `watched()` resolves explicit `ids` via `registry.lookup` (misses dropped, duplicates kept) or, without `ids`, lists non-managed records that are queued, running or asking. The final return already has `details.agents = statusOf(...)` (full, with `result`). `statusOf` and `progressLine` both call `askLineOf`, which embeds the ask age in seconds from `Date.now()`. See proposal.md for motivation; requirements are in `specs/subagent-orchestration/spec.md`.

## Goals / Non-Goals

**Goals:**
- One roster entry per record in the same frame, from the same `recs` array as text and `progress` (no drift between them).
- Progress entries are a subset of the final-return `details.agents` entry shape, under the same key.

**Non-Goals:**
- Adding the roster to `steer`/`reply` returns.
- Changing throttle, text-line content or `counts`.
- Adding the latest assistant-text tail to the roster (text lines keep it).
- Bounding `description`/`activity` length (already present in the final return unbounded).

## Decisions

- **D1 — `progressStatusOf(record, now)` helper next to `statusOf`.** Calls `statusOf` and drops `result` and `error`. Return type `BackgroundAgentProgress = Omit<BackgroundAgentStatus, "result" | "error">`. Alternative: an option flag on `statusOf` — rejected; widens a shared signature for one caller and weakens the return type.
- **D2 — Drop only the unbounded fields.** `result` and `error` can be kilobytes and arrive in the final return. `durationMs`, `stopReason`, `stoppedBy` are a number and two enums; keeping them keeps parity with `progressLine` (which prints "stopped by") at no cost. Supersedes the earlier five-field drop.
- **D3 — Compute inside the existing throttled closure, one `now`.** `const now = Date.now()`; text uses `progressLine(r, now)`, roster uses `progressStatusOf(r, now)`, so `asking` is byte-equal to the text's ask form. `statusOf` gains an optional `now` passed to `askLineOf` (default unchanged).
- **D4 — De-duplicate `watched()` explicit ids** with `new Set(ids)`, matching `progressOf`. Keeps "one entry per covered child" true for text, `progress` and `agents` alike. The final return's per-id `agents` list is left as is (out of scope).
- **D5 — No work without `onUpdate`.** The roster is built only inside `push`, which exists only when `onUpdate` is given.

## Risks / Trade-offs

- [Payload ~200–300 B per child per frame] → bounded by the ~1 s throttle and the covered set; `result`/`error` excluded.
- [Same key `agents` with different completeness in partial vs final] → intended: the subset lets one renderer read both; consumers must treat `result`/`error` as optional (already optional in the type).
- [Fields added to `BackgroundAgentStatus` later appear in progress] → intended (roster follows status); exclusions live in one helper.
- [Duplicate-id de-dup changes text for duplicate input] → only removes repeated lines for malformed input; no caller relies on duplicates.

## Migration Plan

Additive, no setting. Rollback = revert the commit; the dashboard card falls back to `progress` + `counts`.
