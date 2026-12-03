# Design

## Context

- Each subagent runs in `SessionManager.inMemory(cwd)` (`extensions/agent.ts`). Its assistant messages never reach the parent session file, so pi's footer cost, session stats and `/session` breakdown leave them out.
- The child event loop already sees every `message_end`. `createUsageAccumulator()` keeps only `{input, output, total}` for `AgentDetails.tokensUsage`; cache tokens, cost, provider and model are thrown away.
- Children load the extension set (minus the stripped settlement handlers) but never get the `Agent` tool (`SUBAGENT_MANAGEMENT_TOOLS` is stripped), so our own nesting cannot happen. A child session can still account usage outside its assistant messages: `usage` entries written by other extensions loaded in the child, and auto-compaction summary usage (`CompactionEntry.usage`, which has no provider/model). Both are lost with the in-memory child today.
- pi 1.8.0 `pi.appendUsage(record: UsageRecord)` writes a `type: "usage"` entry (`kind`, `provider`, `model`, `usage`, optional `note`) to the session it is bound to. pi counts these entries in cost and stats and hides them from context and the tree. Our peer range is `>=0.80.8 <2`.

## Goals / Non-Goals

**Goals:**
- Parent cost and stats include direct and nested subagent spend, for every outcome.
- No behaviour change on pi versions without `appendUsage`.

**Non-Goals:**
- Changing `AgentDetails.tokens` / `tokensUsage` or the `subagents:*` payloads.
- Dashboard-side cost display. That is a follow-up in pi-agent-dashboard if it does not already count `usage` entries.
- Per-subagent cost budgets or limits.

## Decisions

### D1: Record per child assistant `message_end`, live

Call `pi.appendUsage` from the existing `message_end` branch of the child event loop, once per assistant message that has `usage`.

- *Why:* it covers completed, failed, aborted and cancelled runs without touching each exit path. It also keeps the true provider and model when a run changes model (for example a fallback). Long background runs update the parent footer as they go, and a parent crash mid-run loses nothing already billed.
- *Alternative:* one aggregated entry per run end, grouped by provider and model. This writes fewer entries, but every terminal path (completed, failed, abort, cancel, background idle) would need a flush, and a crash would lose the whole run. Rejected: usage entries are small, and correctness matters more than the entry count.

### D2: Forward the child's extra usage at each run end, deduped by entry id

When a child's run ends (any outcome, including a background run going `idle`), scan `sessionManager.getEntries()` for `type === "usage"` entries and `type === "compaction"` entries with `usage`, skip ids already forwarded (a `Set<string>` per child), and append each to the parent with `kind: "subagent"`:
- usage entry → its own `provider`/`model`/`usage`, note `"<type> <agentId> <origKind>[: <origNote>]"`;
- compaction → the child's current `session.model` provider/id, note `"<type> <agentId> compaction"` (pi stores no model on compaction entries; the child model is the best attribution available).

- *Why:* pi emits no event we can watch for these entries; the child's session is the only place this usage exists. Id-dedupe (rather than an index cursor) is robust to compaction rewriting what `getEntries` returns and stops a `steer`-continued child from forwarding twice.
- *Why `kind: "subagent"` for all:* consumers can sum all subagent spend by one kind; the original kind survives in the note.
- *Alternative:* forward live. Rejected: no event to hook, and these entries are rare.

### D3: Feature-detect, never gate on version

`const appendUsage = typeof pi.appendUsage === "function" ? pi.appendUsage.bind(pi) : undefined`. If it is missing, both D1 and D2 do nothing. Each call is wrapped in `try/catch` that swallows the error. Recording is best-effort accounting and must never change a run's result (see spec).

- *Alternative:* raise the peer minimum to 1.8.0. Rejected: the feature is optional, so there's no reason to break older hosts.

### D4: Note format

`note: "<subagent_type> <agentId>"`, for example `"Explore a1b2c3"`. It's short, readable in `/session`, and lets someone tie an entry back to the `Agent` tool row. `kind` is always `"subagent"` for direct entries.

### D5: Bound to the parent's `pi` captured at activation

The calls go through the extension's `pi` handle that owns the `Agent` tool, so they land in whatever session that `pi` is bound to at the time. That is the parent session for foreground runs, and also for background runs, because background children share the activating session's `pi`.

## Risks / Trade-offs

- [The parent session changes while a background child is still running, e.g. `/new` or `/resume`] → The entry lands in whatever session `pi` is now bound to. This matches how pi binds `appendEntry`. Accepted; noted in the README.
- [Double counting by a consumer that already adds `subagents:completed.tokens` to the parent cost] → No known consumer does this today (the dashboard subagents plugin shows tokens per row only). The README documents that parent totals now include subagent spend.
- [Many entries for chatty subagents] → One small JSON line per assistant turn, the same scale as the child's own messages would have been. Accepted.
- [`appendUsage` called mid-stream of a parent assistant turn] → pi keeps usage entries out of the context and tree. A test checks the parent transcript still rebuilds the same context.

## Migration Plan

Additive and no migration. Bump the `@earendil-works/pi-coding-agent` dev dependency to `^1.8.0` for types and tests. To roll back, revert the change; entries already written stay valid usage entries.
