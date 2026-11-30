/**
 * Emission layer — everything the dashboard bridge needs to render
 * foreground subagent cards (with timeline) and pop them out into a
 * new tab/window.
 *
 * Scope: FOREGROUND ONLY.
 *   - No background spawning
 *   - No get_subagent_result tool
 *   - No steer_subagent tool
 *
 * The bridge intercepts pi.events.emit() and forwards via this rename map:
 *   subagents:created   → subagent_created
 *   subagents:started   → subagent_started
 *   subagents:completed → subagent_completed
 *   subagents:failed    → subagent_failed
 *
 * The dashboard reducer routes by `data.id` into SessionState.subagents
 * and reads `data.details` for the card. Timeline steps (tool calls,
 * reasoning, assistant text, errors) go out once each on `subagents:entry`;
 * progress frames carry only `entryCount`. created / completed / failed carry
 * the full `details.entries[]`; the tool result carries it size-bounded.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";

// ─── Types matching dashboard's wire contract ────────────────────────────

export type SubagentTimelineEntry =
  | { kind: "tool"; toolName: string; input: unknown; output?: unknown; isError?: boolean; ts: number }
  | { kind: "text"; text: string; ts: number }
  | { kind: "thinking"; text: string; ts: number }
  | { kind: "error"; text: string; ts: number }
  /**
   * pi scheduled an auto-retry of a failed provider call. `attempt` is the
   * 1-based retry number, `maxAttempts` the retry budget, `delayMs` the
   * scheduled backoff and `text` the provider error that triggered it. The
   * only timeline record of the failed attempt. See change:
   * surface-subagent-retries.
   */
  | { kind: "retry"; attempt: number; maxAttempts: number; delayMs: number; text: string; ts: number };

export type AgentStatus =
  | "queued" | "running" | "completed" | "aborted" | "stopped" | "error";

export type LiveTail =
  | { kind: "thinking" | "text"; text: string }
  | { kind: "none"; text: "" };

export const CLEARED_LIVE_TAIL: LiveTail = Object.freeze({ kind: "none", text: "" }) as LiveTail;

export interface AgentDetails {
  /** Stable id — drives popout URL `/session/<sid>/subagent/<agentId>` */
  agentId: string;
  displayName: string;
  description: string;
  subagentType: string;
  status: AgentStatus;
  /** Live current-activity line — e.g. "reading src/foo.ts" */
  activity?: string;
  /**
   * Bounded tail (≤ 280 chars) of the block currently streaming. Present on
   * every snapshot; `{ kind: "none", text: "" }` when nothing streams.
   * See change: stream-subagent-reasoning-and-stable-card.
   */
  liveTail?: LiveTail;
  /**
   * Full per-step timeline. OMITTED (key absent) on progress frames — steps
   * arrive once each on `subagents:entry`. Present on created, the initial
   * started frame, completed, failed, `onUpdate` and the final tool result.
   * See change: stream-subagent-entries-per-step.
   */
  entries?: SubagentTimelineEntry[];
  /** `entries.length` at snapshot time. Present on every snapshot. */
  entryCount?: number;
  /**
   * Set only on a size-bounded tool result / terminal `onUpdate`: how many
   * timeline entries were replaced by the `[N timeline entries omitted]`
   * marker. `entryCount` keeps the original count. Never set on bus events.
   * See change: harden-subagent-lifecycle.
   */
  entriesOmitted?: number;
  /** Cumulative count of completed tool calls. */
  toolUses: number;
  /** Display-only formatted token total ("12.3k"). */
  tokens: string;
  /** Raw token breakdown — populated on completion. */
  tokensUsage?: TokenUsage;
  turnCount?: number;
  maxTurns?: number;
  durationMs: number;
  /** Resolved model id used by this subagent. */
  modelName?: string;
  /**
   * Effective thinking level of the child session (e.g. "high", "off").
   * Undefined until the session exists. See change: stream-subagent-reasoning-and-stable-card.
   */
  thinkingLevel?: string;
  /** Notable config flags surfaced on the card. */
  tags?: string[];
  /**
   * Absolute filesystem path to the agent's definition file
   * (e.g. ~/.pi/agent/agents/Explore.md). The dashboard uses this to
   * show a "View source" link on the card. Undefined when the agent
   * is anonymous / inline-defined.
   */
  agentMdPath?: string;
  /**
   * Which tier of the agent-resolution chain supplied `agentMdPath`.
   * Additive in v0.2.0 — the dashboard card may render "(bundled)" /
   * "(user)" / "(project)" / "(package)" badges. Undefined when `agentMdPath` is
   * undefined or when the producer is older than v0.2.0.
   *
   * See change: add-agent-md-frontmatter-and-bundled-explore,
   *             add-package-agent-discovery-tier (`"package"` tier).
   */
  agentMdSource?: "project" | "user" | "bundled" | "package";
  /**
   * Originating package `source` string when `agentMdSource === "package"`
   * (e.g. `@acme/pi-reviewers`). Lets the dashboard card render
   * "reviewer (package: @acme/pi-reviewers)". Undefined for other tiers.
   *
   * See change: add-package-agent-discovery-tier.
   */
  agentMdPkg?: string;
  error?: string;
  /**
   * `true` when this producer honours `subagents:stop { agentId }`; the
   * dashboard offers a stop control only when set. See change:
   * manage-subagent-spawn-queue.
   */
  stoppable?: boolean;
  /** Phase a stop landed in; set only when `status === "stopped"`. */
  stopReason?: "queued" | "running";
  /** 1-based place in the spawn FIFO, without gaps. Set only while waiting. */
  queuePosition?: number;
  /** Spawn slots in use at snapshot time. Set only on queued snapshots. */
  activeSlots?: number;
  /** Effective `maxConcurrent` (`0` = unlimited). Set only on queued snapshots. */
  maxConcurrent?: number;
  /** Epoch ms the spawn slot was granted. `durationMs` still counts from call creation. */
  slotGrantedAt?: number;
  /**
   * `true` for a background subagent (`Agent` with `run_in_background`),
   * `false` for a foreground one. Set on every snapshot this producer emits.
   * See change: add-background-subagents.
   */
  background?: boolean;
  /**
   * Who stopped the run; set only when `status === "stopped"` and known.
   * See change: add-background-subagents.
   */
  stoppedBy?: "tool" | "event" | "timeout" | "shutdown";
  /**
   * Total auto-retry attempts pi scheduled in this run, summed across every
   * retry sequence. Absent until the first retry. See change:
   * surface-subagent-retries.
   */
  retries?: number;
  /**
   * The subagent's resolved working directory. See change:
   * add-subagent-orchestration.
   */
  cwd?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  total: number;
}

/**
 * Payload of `subagents:entry` — emitted exactly once per timeline step, in
 * order, the moment the step is appended. `index` is the step's stable
 * 0-based position (steps are never mutated or removed).
 * See change: stream-subagent-entries-per-step.
 */
export interface SubagentEntryEvent {
  v: 1;
  agentId: string;
  /** Parent `Agent` tool call id; `""` when unknown. */
  toolCallId: string;
  index: number;
  entry: SubagentTimelineEntry;
  /**
   * Id of the streamed block this step finishes (matches `subagents:delta`
   * `blockId`). Present only on text/thinking steps produced by a block end
   * event; omitted on tool, error and `message_end` backfill steps.
   * See change: emit-subagent-block-deltas.
   */
  blockId?: number;
}

/**
 * Payload of `subagents:delta`: one append-only piece of a thinking/text
 * block while it streams. Pieces of a block are contiguous (`offset` counts
 * UTF-16 code units from block start); each block ends with exactly one
 * `final: true` piece, emitted before the block's `subagents:entry`.
 * See change: emit-subagent-block-deltas.
 */
export interface SubagentDeltaEvent {
  v: 1;
  agentId: string;
  /** Parent `Agent` tool call id; `""` when unknown. */
  toolCallId: string;
  /** Per-run block counter, starting at 0. */
  blockId: number;
  kind: "thinking" | "text";
  offset: number;
  text: string;
  final: boolean;
}

// ─── Mapping AgentSessionEvent → SubagentTimelineEntry ───────────────────

/**
 * Convert a single pi-coding-agent session event into a timeline entry the
 * dashboard knows how to render. Returns null when the event is uninteresting
 * (start/delta events, message lifecycle markers, etc.).
 *
 * Strategy: only emit on "end"-style events so each entry is final and
 * idempotent. Live activity is conveyed separately via `details.activity`.
 */
export function mapSessionEventToEntry(event: AgentSessionEvent): SubagentTimelineEntry | null {
  const now = Date.now();

  if (event.type === "tool_execution_end") {
    return {
      kind: "tool",
      toolName: event.toolName,
      input: undefined,
      output: event.result,
      isError: event.isError,
      ts: now,
    };
  }

  if (event.type === "message_update") {
    const e = event.assistantMessageEvent;
    if (e.type === "text_end") {
      return { kind: "text", text: e.content, ts: now };
    }
    if (e.type === "thinking_end") {
      return { kind: "thinking", text: e.content, ts: now };
    }
    if (e.type === "error") {
      const errMsg = typeof e.error === "object" && e.error !== null && "content" in e.error
        ? String((e.error as { content: unknown }).content)
        : String(e.error);
      return { kind: "error", text: errMsg, ts: now };
    }
  }

  return null;
}

/**
 * Map pi's `auto_retry_start` to a `retry` timeline entry; `null` for any
 * other event. Fields are read defensively so a reshaped upstream event
 * degrades to zeros rather than throwing. See change: surface-subagent-retries.
 */
export function retryEntryFromEvent(event: AgentSessionEvent): SubagentTimelineEntry | null {
  if ((event as { type?: string }).type !== "auto_retry_start") return null;
  const e = event as { attempt?: unknown; maxAttempts?: unknown; delayMs?: unknown; errorMessage?: unknown };
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    kind: "retry",
    attempt: num(e.attempt),
    maxAttempts: num(e.maxAttempts),
    delayMs: num(e.delayMs),
    text: typeof e.errorMessage === "string" && e.errorMessage !== "" ? e.errorMessage : "Unknown error",
    ts: Date.now(),
  };
}

/**
 * Human-readable backoff delay: `4s`, `2m 30s`, `1h 5m`. Rounds to whole
 * seconds; a positive delay under a second reads `1s`.
 */
export function formatRetryDelay(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const total = Math.max(1, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return sec > 0 ? `${m}m ${sec}s` : `${m}m`;
  return `${sec}s`;
}

/**
 * tool_execution_end events arrive without args (only the final result).
 * Pair them with the matching tool_execution_start to fill in `input`.
 * Call from a subscription closure that tracks pending starts.
 */
export function createToolCallTracker() {
  const pending = new Map<string, { toolName: string; args: unknown }>();
  return {
    onEvent(event: AgentSessionEvent): { input: unknown } | null {
      if (event.type === "tool_execution_start") {
        pending.set(event.toolCallId, { toolName: event.toolName, args: event.args });
        return null;
      }
      if (event.type === "tool_execution_end") {
        const start = pending.get(event.toolCallId);
        pending.delete(event.toolCallId);
        return start ? { input: start.args } : { input: undefined };
      }
      return null;
    },
    reset() { pending.clear(); },
  };
}

// ─── Emission helpers ────────────────────────────────────────────────────

/**
 * Fire pi.events.emit() with the channel name the dashboard bridge knows.
 * pi.events may not exist if the extension loads before the bus is ready,
 * so we always check.
 */
function emit(pi: ExtensionAPI, channel: string, data: Record<string, unknown>): void {
  pi.events?.emit(channel, data);
}

export function emitSubagentCreated(
  pi: ExtensionAPI,
  args: {
    agentId: string;
    type: string;
    description: string;
    details: AgentDetails;
  },
): void {
  emit(pi, "subagents:created", {
    id: args.agentId,
    agentId: args.agentId,
    type: args.type,
    description: args.description,
    details: args.details,
  });
}

export function emitSubagentStarted(
  pi: ExtensionAPI,
  args: {
    agentId: string;
    type: string;
    description: string;
    details: AgentDetails;
  },
): void {
  emit(pi, "subagents:started", {
    id: args.agentId,
    agentId: args.agentId,
    type: args.type,
    description: args.description,
    details: args.details,
  });
}

/**
 * Throttled progress update while the subagent runs. Reuses
 * "subagents:started". The `entries` key is OMITTED (steps go out once each
 * via {@link emitSubagentEntry}); `entryCount` tells listeners how many exist.
 */
export function emitSubagentProgress(
  pi: ExtensionAPI,
  args: {
    agentId: string;
    details: AgentDetails;
  },
): void {
  const { entries: _omit, ...details } = args.details;
  emit(pi, "subagents:started", {
    id: args.agentId,
    agentId: args.agentId,
    details,
  });
}

/** One timeline step, emitted once on `subagents:entry`. Never throttled. */
export function emitSubagentEntry(pi: ExtensionAPI, event: Omit<SubagentEntryEvent, "v">): void {
  const payload: SubagentEntryEvent = { v: 1, ...event };
  emit(pi, "subagents:entry", payload as unknown as Record<string, unknown>);
}

/**
 * Payload of `subagents:retry`: pi's own auto-retry inside a subagent.
 * `scheduled` fires when a backoff starts (with the attempt, budget, delay and
 * the provider error); `ended` fires when the retry sequence finishes, with
 * `success` and, on failure, `finalError`. The producer never drives retries.
 * See change: surface-subagent-retries.
 */
export type SubagentRetryEvent =
  | {
      v: 1;
      agentId: string;
      /** Parent `Agent` tool call id; `""` when unknown. */
      toolCallId: string;
      phase: "scheduled";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      error: string;
      /** Total retry attempts scheduled so far in the run, this one included. */
      retries: number;
    }
  | {
      v: 1;
      agentId: string;
      toolCallId: string;
      phase: "ended";
      attempt: number;
      success: boolean;
      finalError?: string;
      retries: number;
    };

/** Distributes `Omit` over each member of a union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** One `subagents:retry` event; never throttled. */
export function emitSubagentRetry(pi: ExtensionAPI, event: DistributiveOmit<SubagentRetryEvent, "v">): void {
  const payload = { v: 1, ...event } as SubagentRetryEvent;
  emit(pi, "subagents:retry", payload as unknown as Record<string, unknown>);
}

/** One append-only block piece on `subagents:delta`. Batched by the caller. */
export function emitSubagentDelta(pi: ExtensionAPI, event: Omit<SubagentDeltaEvent, "v">): void {
  const payload: SubagentDeltaEvent = { v: 1, ...event };
  emit(pi, "subagents:delta", payload as unknown as Record<string, unknown>);
}

export function emitSubagentCompleted(
  pi: ExtensionAPI,
  args: {
    agentId: string;
    result: string;
    durationMs: number;
    tokens: TokenUsage;
    toolUses: number;
    details: AgentDetails;
    /** Undelivered steer messages a stop discarded; emitted only when > 0. See change: add-agent-teams-bus-api. */
    discardedMessages?: number;
  },
): void {
  emit(pi, "subagents:completed", {
    id: args.agentId,
    agentId: args.agentId,
    result: args.result,
    durationMs: args.durationMs,
    tokens: args.tokens,
    toolUses: args.toolUses,
    details: args.details,
    ...(args.discardedMessages !== undefined && args.discardedMessages > 0 ? { discardedMessages: args.discardedMessages } : {}),
  });
}

export function emitSubagentFailed(
  pi: ExtensionAPI,
  args: {
    agentId: string;
    error: string;
    durationMs: number;
    toolUses?: number;
    details: AgentDetails;
    /** Why the run failed before its first prompt (bus spawns). See change: add-agent-teams-bus-api. */
    reason?: "extension_load_failed" | "skills_override_failed";
  },
): void {
  emit(pi, "subagents:failed", {
    id: args.agentId,
    agentId: args.agentId,
    error: args.error,
    durationMs: args.durationMs,
    toolUses: args.toolUses,
    details: args.details,
    ...(args.reason ? { reason: args.reason } : {}),
  });
}

// ─── Context inheritance (default ON) ──────────────────────────────

/**
 * Spawn options affecting parent-session inheritance.
 *
 * DEFAULT: `isolated: false` — the subagent INHERITS a compressed copy of
 * the parent's recent conversation. Pass `isolated: true` to opt OUT and
 * give the subagent a fresh, empty conversation (only its own prompt).
 *
 * Rationale: most foreground subagents are spawned mid-task and benefit
 * from seeing what the parent has been doing. Isolation is the unusual
 * case (e.g. one-off research unrelated to the parent's current task).
 */
export interface InheritanceOptions {
  /** Set true to spawn WITHOUT parent context. Default: false (inherit on). */
  isolated?: boolean;
  /**
   * Number of recent (user, assistant) turn pairs to keep verbatim.
   * Older turns are masked. Default: 6.
   */
  recentTurns?: number;
  /**
   * Past this many turns from the end, tool outputs are replaced with
   * `[…tool output omitted, see earlier message]`. Keeps recent tool
   * results visible while shrinking older noise. Default: 2.
   */
  toolOutputWindow?: number;
  /**
   * Hard cap on the compressed context's character count. If exceeded,
   * older content is truncated. Default: 24_000 (~6k tokens).
   */
  maxChars?: number;
}

/**
 * Compress a parent's message history into a concise prefix the subagent
 * can read as its first turn of context. Pure, no I/O.
 *
 * Strategy (verbatim-compaction, no LLM, zero hallucination risk):
 *   1. Drop everything older than (recentTurns * 2 + system) messages.
 *   2. For messages older than `toolOutputWindow` turns from the end,
 *      replace tool outputs and large content blocks with brief markers.
 *   3. Strip file-read bodies > 2 KB past the tool-output window.
 *   4. Hard-truncate the result from the MIDDLE if it exceeds maxChars,
 *      preserving the very first turn (often a high-signal user message)
 *      and the most recent turns.
 *
 * Returns a markdown-formatted string suitable for prepending to the
 * subagent's prompt as a `<parent-context>` block.
 */
export function compressParentContext(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
  opts: Required<Omit<InheritanceOptions, "isolated">>,
): string {
  const turnPairs: Array<{ user?: typeof messages[number]; assistant?: typeof messages[number] }> = [];
  let current: { user?: typeof messages[number]; assistant?: typeof messages[number] } = {};
  for (const m of messages) {
    if (m.role === "user") {
      if (current.user || current.assistant) turnPairs.push(current);
      current = { user: m };
    } else if (m.role === "assistant") {
      current.assistant = m;
    }
  }
  if (current.user || current.assistant) turnPairs.push(current);

  const recent = turnPairs.slice(-opts.recentTurns);
  const toolWindowStart = Math.max(0, recent.length - opts.toolOutputWindow);

  const lines: string[] = ["<parent-context>"];
  recent.forEach((pair, i) => {
    const keepFullOutputs = i >= toolWindowStart;
    if (pair.user) {
      lines.push("", "### user", renderContent(pair.user.content, { keepFullOutputs }));
    }
    if (pair.assistant) {
      lines.push("", "### assistant", renderContent(pair.assistant.content, { keepFullOutputs }));
    }
  });
  lines.push("", "</parent-context>");

  let out = lines.join("\n");
  if (out.length > opts.maxChars) {
    // Truncate from middle, keep head + tail. Preserves the first user turn
    // (high signal) and most recent activity.
    const headLen = Math.floor(opts.maxChars * 0.4);
    const tailLen = opts.maxChars - headLen - 32; // 32 for the ellipsis marker
    out = out.slice(0, headLen) +
          "\n\n[…middle omitted for length…]\n\n" +
          out.slice(out.length - tailLen);
  }
  return out;
}

/** Render a message content block, masking large/tool content past the window. */
function renderContent(content: unknown, opts: { keepFullOutputs: boolean }): string {
  if (typeof content === "string") {
    return opts.keepFullOutputs || content.length <= 2_000
      ? content
      : content.slice(0, 1_500) + "\n[…truncated…]";
  }
  if (!Array.isArray(content)) return String(content);
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; text?: string; content?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(opts.keepFullOutputs || b.text.length <= 2_000
        ? b.text
        : b.text.slice(0, 1_500) + "\n[…truncated…]");
    } else if (b.type === "tool_use") {
      parts.push(`[tool_use: ${(b as { name?: string }).name ?? "?"}]`);
    } else if (b.type === "tool_result") {
      parts.push(opts.keepFullOutputs
        ? `[tool_result] ${renderContent(b.content, opts)}`
        : "[…tool output omitted, see earlier message]");
    } else if (b.type === "thinking") {
      parts.push(opts.keepFullOutputs ? `[thinking] ${b.text ?? ""}` : "[…thinking omitted…]");
    }
  }
  return parts.join("\n");
}

/** Default inheritance settings — inherit ON, moderate compression. */
export const DEFAULT_INHERITANCE: Required<Omit<InheritanceOptions, "isolated">> = {
  recentTurns: 6,
  toolOutputWindow: 2,
  maxChars: 24_000,
};

/**
 * Build the parent-context block to prepend to the subagent's prompt.
 *
 * Reads parent conversation via `ctx.sessionManager.getBranch()`, which walks the
 * current branch leaf→root and returns all `SessionEntry` values (messages,
 * compactions, model changes, etc.). We:
 *   1. filter to `entry.type === "message"`
 *   2. extract `entry.message` (an `AgentMessage`)
 *   3. filter to user/assistant roles (tool results / custom messages are handled
 *      inside `compressParentContext` via the content block walker)
 *   4. reverse leaf→root → root→leaf so the compression sees chronological order.
 *
 * `buildSessionContext()` on the full `SessionManager` would be ideal but is NOT
 * part of `ReadonlySessionManager`'s `Pick` set, so we do the equivalent work
 * manually against the public `SessionEntry` union.
 *
 * Honors `isolated` for opt-out. Returns empty string when isolated, when there
 * is no session manager, or when the parent branch has no user/assistant
 * messages.
 */
export function buildInheritedContext(
  ctx: ExtensionContext,
  opts: InheritanceOptions = {},
): string {
  if (opts.isolated === true) return "";

  // Defensive optional chaining on `getBranch` so future SDK refactors fail soft.
  // The method name is the real one from `ReadonlySessionManager`.
  const sm = ctx.sessionManager as { getBranch?: (fromId?: string) => SessionEntry[] } | undefined;
  const branchEntries = sm?.getBranch?.() ?? [];
  if (branchEntries.length === 0) return "";

  // getBranch walks leaf→root; reverse for chronological order.
  const chronological = [...branchEntries].reverse();
  const messages: Array<{ role: string; content: unknown }> = [];
  for (const entry of chronological) {
    if (entry.type !== "message") continue;
    const msg = entry.message as { role: string; content: unknown };
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    messages.push(msg);
  }
  if (messages.length === 0) return "";

  const settings: Required<Omit<InheritanceOptions, "isolated">> = {
    recentTurns: opts.recentTurns ?? DEFAULT_INHERITANCE.recentTurns,
    toolOutputWindow: opts.toolOutputWindow ?? DEFAULT_INHERITANCE.toolOutputWindow,
    maxChars: opts.maxChars ?? DEFAULT_INHERITANCE.maxChars,
  };
  return compressParentContext(messages, settings);
}

// ─── Details builders ────────────────────────────────────────────────────

/**
 * Format a token count compactly: 12000 → "12.0k", 1500000 → "1.5M".
 * The dashboard renderer treats `details.tokens` as opaque display text.
 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * Build an AgentDetails snapshot from running state. Use this on every
 * progress emit so the dashboard always has the latest snapshot.
 */
export function buildDetails(snapshot: {
  agentId: string;
  displayName: string;
  description: string;
  subagentType: string;
  status: AgentStatus;
  activity?: string;
  liveTail?: LiveTail;
  entries: SubagentTimelineEntry[];
  toolUses: number;
  tokensTotal: number;
  tokensUsage?: TokenUsage;
  turnCount?: number;
  maxTurns?: number;
  startedAt: number;
  modelName?: string;
  thinkingLevel?: string;
  tags?: string[];
  agentMdPath?: string;
  /**
   * Which tier of the agent-resolution chain supplied `agentMdPath`.
   * See `AgentDetails.agentMdSource` for the wire-contract docs.
   */
  agentMdSource?: "project" | "user" | "bundled" | "package";
  /**
   * Originating package `source` string when `agentMdSource === "package"`.
   * See `AgentDetails.agentMdPkg` for the wire-contract docs.
   */
  agentMdPkg?: string;
  error?: string;
  /** Queue / stop fields; see `AgentDetails`. Omitted from the output when unset. */
  stoppable?: boolean;
  stopReason?: "queued" | "running";
  queuePosition?: number;
  activeSlots?: number;
  maxConcurrent?: number;
  slotGrantedAt?: number;
  background?: boolean;
  stoppedBy?: AgentDetails["stoppedBy"];
  retries?: number;
  cwd?: string;
}): AgentDetails {
  return {
    agentId: snapshot.agentId,
    displayName: snapshot.displayName,
    description: snapshot.description,
    subagentType: snapshot.subagentType,
    status: snapshot.status,
    activity: snapshot.activity,
    liveTail: snapshot.liveTail ?? CLEARED_LIVE_TAIL,
    entries: snapshot.entries,
    entryCount: snapshot.entries.length,
    toolUses: snapshot.toolUses,
    tokens: formatTokens(snapshot.tokensTotal),
    tokensUsage: snapshot.tokensUsage,
    turnCount: snapshot.turnCount,
    maxTurns: snapshot.maxTurns,
    durationMs: Date.now() - snapshot.startedAt,
    modelName: snapshot.modelName,
    thinkingLevel: snapshot.thinkingLevel,
    tags: snapshot.tags,
    agentMdPath: snapshot.agentMdPath,
    agentMdSource: snapshot.agentMdSource,
    agentMdPkg: snapshot.agentMdPkg,
    error: snapshot.error,
    ...(snapshot.stoppable !== undefined ? { stoppable: snapshot.stoppable } : {}),
    ...(snapshot.stopReason !== undefined ? { stopReason: snapshot.stopReason } : {}),
    ...(snapshot.queuePosition !== undefined ? { queuePosition: snapshot.queuePosition } : {}),
    ...(snapshot.activeSlots !== undefined ? { activeSlots: snapshot.activeSlots } : {}),
    ...(snapshot.maxConcurrent !== undefined ? { maxConcurrent: snapshot.maxConcurrent } : {}),
    ...(snapshot.slotGrantedAt !== undefined ? { slotGrantedAt: snapshot.slotGrantedAt } : {}),
    ...(snapshot.background !== undefined ? { background: snapshot.background } : {}),
    ...(snapshot.stoppedBy !== undefined ? { stoppedBy: snapshot.stoppedBy } : {}),
    ...(snapshot.retries !== undefined && snapshot.retries > 0 ? { retries: snapshot.retries } : {}),
    ...(snapshot.cwd !== undefined ? { cwd: snapshot.cwd } : {}),
  };
}
