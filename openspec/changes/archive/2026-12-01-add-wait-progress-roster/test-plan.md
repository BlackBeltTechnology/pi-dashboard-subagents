# Test plan — add-wait-progress-roster

Unit level, vitest, `extensions/__tests__/agent-control.test.ts`, existing `setup()` harness with fake timers. `frames` = captured `onUpdate` payloads; `D(u)` = `u.details`. Each case names the spec scenario it covers.

## A. `progressStatusOf` (helper)

| # | Given | Expect | Spec scenario |
|---|---|---|---|
| A1 | `live("1.2k", 3)` | equals `statusOf(r)`; has `run: 1, turns: 3, activity: "reading", tokens: "1.2k"` | Roster mirrors the progress line |
| A2 | `runEnded` with text "R"×800 and `error: "boom"` | no `result`, no `error` key (`"result" in e === false`); `durationMs` is a number | Finished child carries no result or error |
| A3 | record stopped with `stopReason`/`stoppedBy` set | both keys equal `statusOf(r)` values | Finished child… |
| A4 | `orch.ask(r, "JWT?")`, `now` fixed | `asking === askLineOf(r, now)` and `progressLine(r, now)` contains it | Asking child |
| A5 | any record | `Object.values(e).includes(undefined) === false` | absent fields omitted |
| A6 | queued: `registry.create` + sink `{status:"queued", queuePosition: 2, activity: "x"}` | `status: "queued"`, `queuePosition: 2`, no `activity` | Queued child |

## B. `wait` progress frames

| # | Given / When | Expect | Spec scenario |
|---|---|---|---|
| B1 | running `bg-a`; `wait` (timeout 60, abort later) | `frames[0]`: `D.agents.length === 1`, `D.agents[0]` matches A1 fields; `D.progress` = `[id]`; `D.counts` defined | Roster mirrors the progress line |
| B2 | B1, then sink turn 4, `advanceTimersByTime(1000)` | last frame entry `turns: 4`; `frames[0]` entry still `turns: 3` (snapshot, not live ref) | Roster follows changes |
| B3 | every frame of B2 | `D.agents.map(a => a.id)` deep-equals `D.progress` | same order and length |
| B4 | `bg-a` idle (error + stoppedBy), `bg-b` running; `wait ids:[a,b], until:"all"` | `bg-a` entry: no `result`/`error`, has `stoppedBy`; `bg-b` running | Finished child carries no result or error |
| B5 | `bg-a` asking | entry `asking` is a substring of the same frame's text | Asking child |
| B6 | running `bg-a`; `wait ids:[bg-a, "bg-nope"]` | first frame `D.agents` ids = `[bg-a]`, `D.progress` = `[bg-a]` | Unknown and ambiguous ids… |
| B7 | running `bg-a`; `wait ids:[bg-a, bg-a]` | `D.progress` = `[bg-a]`, one entry, text has one `bg-a:` line | Duplicate ids are covered once |
| B8 | `bg-a`, `bg-b` running; `wait until:"all"` (no ids); `runEnded(bg-a)`; advance 1 s | last frame `D.agents` ids = `[bg-b]` | Child leaves the default roster… |
| B9 | managed `bg-m` running (`create({ managed: { owner, keepAlive: true } })`) + plain `bg-a` running; `wait` no ids | `bg-m` absent; second run with `ids:[bg-m]`: `isError`, `managed_child`, zero frames | Managed child |
| B10 | only `bg-a` finished-unread; `wait` no ids | `frames[0]`: `D.agents` = `[]`, text "Waiting…" | Nothing covered |
| B11 | 20 sink changes in < 1 s | frame count ≤ 2 in that second (existing throttle test still green); each frame has `agents` | throttle unchanged |
| B12 | B1 aborted; further sink + advance 2 s | no new frames | no updates after wait ended (existing) |

## C. Compatibility / regression

| # | Check | Expect |
|---|---|---|
| C1 | final `wait` return | `details.agents` still full `statusOf` (has `result` when finished) — existing test unchanged |
| C2 | existing progress-text test | passes unmodified (text lines unchanged) |
| C3 | `wait` without `onUpdate` | resolves normally; no throw |
| C4 | `npm run typecheck` | `BackgroundAgentProgress` exported, type-checks |

## Out of scope (documented, not tested)

- Payload size limits on `description`/`activity`.
- Dashboard rendering of the roster (pi-agent-dashboard change `add-agent-control-renderer`).
