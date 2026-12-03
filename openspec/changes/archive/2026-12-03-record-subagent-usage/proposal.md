# Proposal

## Why

A subagent runs in its own in-memory `AgentSession`, so its model spend never shows up in the parent session. The parent's footer cost, session stats and `/session` per-model breakdown under-report every session that uses `Agent`, and the cost is lost entirely once the in-memory child is gone. pi 1.8.0 added `pi.appendUsage()` for exactly this case ("record model usage that the session's messages do not carry, such as a subagent's"), so we can fix it now without a pi patch.

## What Changes

- Each assistant message a subagent finishes (foreground or background, success, failure or abort) is recorded in the **parent** session as a pi usage entry with `kind: "subagent"`, the child message's `provider`, `model` and full `usage` (including cache tokens and cost), and `note` naming the agent type and id.
- Usage the subagent's session accounted outside its assistant messages (usage entries written by other extensions loaded in the child, and auto-compaction summary usage) is forwarded to the parent when the subagent's run ends.
- On pi versions without `pi.appendUsage` (peer range starts at 0.80.8) recording is skipped silently; spawning and every existing event are unchanged.
- Our own `tokens` / `tokensUsage` fields on `AgentDetails` and `subagents:*` events keep their current shape. This is not a breaking change.

## Capabilities

### New Capabilities
- `subagent-usage-accounting`: how subagent model usage is attributed to the parent session's usage and cost accounting.

### Modified Capabilities
<!-- none: AgentDetails / subagents:* token fields are unchanged -->

## Impact

- Code: `extensions/agent.ts`, specifically the child event loop where `createUsageAccumulator().observe` already sees `message_end`, plus the run-end paths (completed, failed, aborted, background idle).
- API: depends on `pi.appendUsage` / `UsageRecord` from `@earendil-works/pi-coding-agent` >= 1.8.0. We feature-detect it, so the peer range stays as it is. The dev dependency moves to `^1.8.0` so tests can use the real type.
- Session files: parent sessions gain `type: "usage"` entries. pi hides them from the conversation tree and LLM context.
- Dashboard (follow-up, not in this change): if the dashboard computes session cost only from assistant messages, it will need to count `usage` entries too to match pi's footer.

## Discipline Skills

- `doubt-driven-review`: writing to the parent's persisted session file is cross-boundary and irreversible per session.
- `observability-instrumentation`: this makes subagent spend visible in the parent.
