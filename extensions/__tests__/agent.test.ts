/**
 * Tests for extensions/agent.ts
 *
 * Covers task §3.8:
 *   - Schema with exposeInheritanceInTool: false has no `isolated` field
 *   - Schema with exposeInheritanceInTool: true has optional `isolated`
 *   - resolveAgentMdPath finds project-level file, falls back to global,
 *     returns undefined for missing
 *   - Throttling: rapid progress events coalesce to ≤4/sec
 *
 * Notes:
 *   - The full execute() path needs a real AgentSession (requires
 *     pi-coding-agent installed); that's the end-to-end concern of §9.5.
 *     Here we test the synchronous pure helpers and the throttling logic.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  boundToolResult,
  buildAgentParametersSchema,
  createBlockDeltaEmitter,
  createProgressEmitter,
  createUsageAccumulator,
  parseAgentMd,
  resolveAgentMdPath,
  selectEffectiveModelRef,
  stripChildSettlementHandlers,
} from "../agent.js";
import activate, { createAgentControlRegistry, runAgentTool } from "../agent.js";
import { invalidateSettingsCache } from "../settings.js";
import { buildDetails } from "../events.js";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

// `buildDetails` is spied (not replaced) so the spawn tests can assert that a
// coalesced burst does NOT compute a details snapshot per event.
vi.mock("../events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../events.js")>();
  return { ...actual, buildDetails: vi.fn(actual.buildDetails) };
});

// Re-route getAgentDir() to a tmp dir per-test.
let tmpAgentDir: string;
let tmpCwd: string;

// Tiny YAML parser sufficient for these tests' fixtures — supports flat
// `key: value` pairs, `key: [a, b]` arrays, and `key: |` literal blocks.
// Real production code uses pi-coding-agent's `parseFrontmatter`; this stub
// keeps the test self-contained without an additional yaml dependency.
function tinyParseFrontmatter<T>(content: string): { frontmatter: T; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content);
  if (!m) return { frontmatter: {} as T, body: content };
  const yaml = m[1];
  const body = m[2] ?? "";
  const out: Record<string, unknown> = {};
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2];
    if (rest === "|") {
      const buf: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        buf.push(lines[++i].replace(/^ {2}/, ""));
      }
      out[key] = buf.join("\n");
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      out[key] = rest
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } else if (rest === "true" || rest === "false") {
      out[key] = rest === "true";
    } else if (/^-?\d+(\.\d+)?$/.test(rest)) {
      out[key] = Number(rest);
    } else if (
      (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
      (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2)
    ) {
      // Strip surrounding quotes — matches real YAML parser behaviour for
      // "@fast" style references that need quoting per YAML 1.2 reserved
      // indicators.
      out[key] = rest.slice(1, -1);
    } else {
      out[key] = rest;
    }
  }
  return { frontmatter: out as T, body };
}

// Mock resource loader: records construction options per instance so the
// spawn tests can assert per-spawn isolation + lean options (change:
// reduce-fanout-parent-stall).
const MockResourceLoader = vi.hoisted(() => {
  class MockResourceLoader {
    static instances: MockResourceLoader[] = [];
    static failReload = false;
    /** Awaited inside reload() when set — lets a test hold reload open. */
    static reloadGate: Promise<void> | undefined;
    opts: Record<string, unknown>;
    reload: ReturnType<typeof vi.fn>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
      this.reload = vi.fn(async () => {
        if (MockResourceLoader.failReload) throw new Error("reload boom");
        if (MockResourceLoader.reloadGate) await MockResourceLoader.reloadGate;
      });
      MockResourceLoader.instances.push(this);
    }
  }
  return MockResourceLoader;
});

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => tmpAgentDir,
  // The agent.ts default-export path imports several other symbols (defineTool,
  // createAgentSession, SessionManager). The schema + helper tests in this file
  // don't exercise the execute() body, so we only need to stub what we touch.
  defineTool: <T,>(t: T) => t,
  createAgentSession: vi.fn(),
  DefaultResourceLoader: MockResourceLoader,
  DefaultPackageManager: class {
    list() {
      return [];
    }
  },
  SettingsManager: { create: () => ({}) },
  SessionManager: { inMemory: vi.fn() },
  parseFrontmatter: tinyParseFrontmatter,
}));

beforeEach(() => {
  tmpAgentDir = mkdtempSync(join(tmpdir(), "pi-dashboard-subagents-agentdir-"));
  tmpCwd = mkdtempSync(join(tmpdir(), "pi-dashboard-subagents-cwd-"));
  MockResourceLoader.instances = [];
  MockResourceLoader.failReload = false;
  MockResourceLoader.reloadGate = undefined;
  invalidateSettingsCache();
});

afterEach(() => {
  if (tmpAgentDir && existsSync(tmpAgentDir)) rmSync(tmpAgentDir, { recursive: true, force: true });
  if (tmpCwd && existsSync(tmpCwd)) rmSync(tmpCwd, { recursive: true, force: true });
});

// ── Schema (conditional on exposeInheritanceInTool) ─────────────────────

describe("buildAgentParametersSchema", () => {
  it("omits the isolated property when exposeIsolated is false", () => {
    const s: any = buildAgentParametersSchema(false);
    expect(s.properties).toBeDefined();
    expect(Object.keys(s.properties)).toEqual(expect.arrayContaining(["subagent_type", "description", "prompt"]));
    expect(s.properties.isolated).toBeUndefined();
  });

  it("includes isolated as an optional boolean when exposeIsolated is true", () => {
    const s: any = buildAgentParametersSchema(true);
    expect(s.properties.isolated).toBeDefined();
    expect(s.properties.isolated.type).toBe("boolean");
    // TypeBox marks optionals via absence in the `required` array.
    expect(s.required ?? []).not.toContain("isolated");
  });

  it("always requires subagent_type, description, prompt", () => {
    const offSchema: any = buildAgentParametersSchema(false);
    const onSchema: any = buildAgentParametersSchema(true);
    for (const schema of [offSchema, onSchema]) {
      expect(schema.required).toEqual(expect.arrayContaining(["subagent_type", "description", "prompt"]));
    }
  });

  it("exposes `model` as an optional string regardless of exposeIsolated", () => {
    for (const exposeIsolated of [false, true]) {
      const s: any = buildAgentParametersSchema(exposeIsolated);
      expect(s.properties.model).toBeDefined();
      expect(s.properties.model.type).toBe("string");
      expect(s.required ?? []).not.toContain("model");
      // Description must teach the three accepted input forms.
      const desc: string = s.properties.model.description ?? "";
      expect(desc).toMatch(/@role/i);
      expect(desc).toMatch(/provider\/model/i);
      expect(desc).toMatch(/bare/i);
    }
  });
});

// ── selectEffectiveModelRef (precedence: args > config) ───────────────

describe("selectEffectiveModelRef", () => {
  it("tool-call arg wins over .md config when both are non-empty", () => {
    expect(selectEffectiveModelRef("@fast", "@coding")).toEqual({ ref: "@fast", source: "args" });
    expect(selectEffectiveModelRef("anthropic/opus", "@coding")).toEqual({
      ref: "anthropic/opus",
      source: "args",
    });
    expect(selectEffectiveModelRef("claude-haiku-4-5", "@coding")).toEqual({
      ref: "claude-haiku-4-5",
      source: "args",
    });
  });

  it(".md config used when args is absent", () => {
    expect(selectEffectiveModelRef(undefined, "@coding")).toEqual({ ref: "@coding", source: "config" });
    expect(selectEffectiveModelRef("", "@coding")).toEqual({ ref: "@coding", source: "config" });
    expect(selectEffectiveModelRef("   ", "@coding")).toEqual({ ref: "@coding", source: "config" });
  });

  it("returns 'none' when both are absent or empty", () => {
    expect(selectEffectiveModelRef(undefined, undefined)).toEqual({ ref: undefined, source: "none" });
    expect(selectEffectiveModelRef("", "")).toEqual({ ref: undefined, source: "none" });
    expect(selectEffectiveModelRef("   ", "   ")).toEqual({ ref: undefined, source: "none" });
    expect(selectEffectiveModelRef(undefined, "")).toEqual({ ref: undefined, source: "none" });
  });

  it("trims whitespace from chosen ref", () => {
    expect(selectEffectiveModelRef("  @fast  ", undefined)).toEqual({ ref: "@fast", source: "args" });
    expect(selectEffectiveModelRef(undefined, "  @coding  ")).toEqual({
      ref: "@coding",
      source: "config",
    });
  });

  it("accepts all three forms transparently in either source", () => {
    // @role
    expect(selectEffectiveModelRef("@research", undefined).ref).toBe("@research");
    // provider/model[:thinking]
    expect(selectEffectiveModelRef("anthropic/claude-haiku-4-5:high", undefined).ref).toBe(
      "anthropic/claude-haiku-4-5:high",
    );
    // bare
    expect(selectEffectiveModelRef("claude-haiku-4-5", undefined).ref).toBe("claude-haiku-4-5");
  });
});

// ── resolveAgentMdPath ──────────────────────────────────────────────────

describe("resolveAgentMdPath", () => {
  // Use a tmp dir for the bundled tier so tests never accidentally see the
  // real `<EXTENSION_ROOT>/agents/Explore.md` shipped with the package.
  let tmpBundledDir: string;
  beforeEach(() => {
    tmpBundledDir = mkdtempSync(join(tmpdir(), "pi-dashboard-subagents-bundled-"));
  });
  afterEach(() => {
    if (tmpBundledDir && existsSync(tmpBundledDir)) {
      rmSync(tmpBundledDir, { recursive: true, force: true });
    }
  });

  it("finds project-level .pi/agents/<type>.md first (source: \"project\")", () => {
    const projectAgents = join(tmpCwd, ".pi", "agents");
    mkdirSync(projectAgents, { recursive: true });
    const target = join(projectAgents, "Scout.md");
    writeFileSync(target, "# Scout");
    expect(resolveAgentMdPath("Scout", tmpCwd, tmpBundledDir)).toEqual({
      path: target,
      source: "project",
    });
  });

  it("falls back to global ~/.pi/agent/agents/<type>.md when no project file (source: \"user\")", () => {
    const globalAgents = join(tmpAgentDir, "agents");
    mkdirSync(globalAgents, { recursive: true });
    const target = join(globalAgents, "Explore.md");
    writeFileSync(target, "# Explore");
    expect(resolveAgentMdPath("Explore", tmpCwd, tmpBundledDir)).toEqual({
      path: target,
      source: "user",
    });
  });

  it("falls back to bundled <EXTENSION_ROOT>/agents/<type>.md when project + user are absent (source: \"bundled\")", () => {
    const target = join(tmpBundledDir, "Helper.md");
    writeFileSync(target, "# Helper");
    expect(resolveAgentMdPath("Helper", tmpCwd, tmpBundledDir)).toEqual({
      path: target,
      source: "bundled",
    });
  });

  it("project wins over user wins over bundled", () => {
    const projectAgents = join(tmpCwd, ".pi", "agents");
    mkdirSync(projectAgents, { recursive: true });
    const globalAgents = join(tmpAgentDir, "agents");
    mkdirSync(globalAgents, { recursive: true });
    const projectPath = join(projectAgents, "Triple.md");
    const globalPath = join(globalAgents, "Triple.md");
    const bundledPath = join(tmpBundledDir, "Triple.md");
    writeFileSync(projectPath, "# project");
    writeFileSync(globalPath, "# user");
    writeFileSync(bundledPath, "# bundled");
    expect(resolveAgentMdPath("Triple", tmpCwd, tmpBundledDir)).toEqual({
      path: projectPath,
      source: "project",
    });
  });

  it("user wins over bundled when project is absent", () => {
    const globalAgents = join(tmpAgentDir, "agents");
    mkdirSync(globalAgents, { recursive: true });
    const globalPath = join(globalAgents, "UserOverBundle.md");
    const bundledPath = join(tmpBundledDir, "UserOverBundle.md");
    writeFileSync(globalPath, "# user");
    writeFileSync(bundledPath, "# bundled");
    expect(resolveAgentMdPath("UserOverBundle", tmpCwd, tmpBundledDir)).toEqual({
      path: globalPath,
      source: "user",
    });
  });

  it("returns undefined when no file exists at any tier", () => {
    expect(resolveAgentMdPath("DoesNotExist", tmpCwd, tmpBundledDir)).toBeUndefined();
  });

  it("returns undefined for path-traversal attempts in the type name", () => {
    expect(resolveAgentMdPath("../../etc/passwd", tmpCwd, tmpBundledDir)).toBeUndefined();
    expect(resolveAgentMdPath("foo/bar", tmpCwd, tmpBundledDir)).toBeUndefined();
    expect(resolveAgentMdPath("", tmpCwd, tmpBundledDir)).toBeUndefined();
  });
});

// ── createProgressEmitter (throttle) ────────────────────────────────────

describe("createProgressEmitter throttling", () => {
  // The emitter now takes a sink (design Decision 2): one throttled fan-out
  // feeding both `emitSubagentProgress` and the tool's `onUpdate`.
  function fakePi() {
    const calls: any[] = [];
    return {
      sink: (details: any) => calls.push({ channel: "subagents:started", data: { details } }),
      calls,
    };
  }

  function snapshot(label: string) {
    return {
      agentId: "a1",
      displayName: label,
      description: "x",
      subagentType: "test",
      status: "running" as const,
      toolUses: 0,
      tokens: "0",
      durationMs: 1,
      entries: [],
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("first schedule fires synchronously, subsequent calls coalesce within the window", () => {
    const { sink, calls } = fakePi();
    const em = createProgressEmitter(sink, 250);

    em.schedule(() => snapshot("first"));
    expect(calls.length).toBe(1);

    em.schedule(() => snapshot("second"));
    em.schedule(() => snapshot("third"));
    expect(calls.length).toBe(1); // throttled

    vi.advanceTimersByTime(250);
    expect(calls.length).toBe(2); // single coalesced emission
    expect(calls[1].data.details.displayName).toBe("third"); // latest wins
  });

  it("≤4 emissions per second under continuous schedule", () => {
    const { sink, calls } = fakePi();
    const em = createProgressEmitter(sink, 250);

    // Schedule 100 times spread over 1 second
    for (let i = 0; i < 100; i++) {
      em.schedule(() => snapshot(`label-${i}`));
      vi.advanceTimersByTime(10);
    }
    // 1000ms / 250ms window = ~4 emissions max
    expect(calls.length).toBeLessThanOrEqual(5);
  });

  it("flush() always sends the latest state regardless of throttle", () => {
    const { sink, calls } = fakePi();
    const em = createProgressEmitter(sink, 250);

    em.schedule(() => snapshot("first"));
    em.schedule(() => snapshot("second"));
    expect(calls.length).toBe(1);

    em.flush();
    expect(calls.length).toBe(2);
    expect(calls[1].data.details.displayName).toBe("second");
  });

  it("flush() is a no-op when no pending update exists", () => {
    const { sink, calls } = fakePi();
    const em = createProgressEmitter(sink, 250);

    em.schedule(() => snapshot("only"));
    expect(calls.length).toBe(1);

    em.flush(); // nothing pending
    expect(calls.length).toBe(1);
  });

  it("dispose() clears the pending timer (no late emission)", () => {
    const { sink, calls } = fakePi();
    const em = createProgressEmitter(sink, 250);

    em.schedule(() => snapshot("first"));
    em.schedule(() => snapshot("queued"));
    expect(calls.length).toBe(1);
    em.dispose();
    vi.advanceTimersByTime(1000);
    expect(calls.length).toBe(1); // queued was discarded
  });
});

// ── createBlockDeltaEmitter (append-only block pieces) ──────────────────
// See change: emit-subagent-block-deltas.

describe("createBlockDeltaEmitter", () => {
  type Piece = { blockId: number; kind: string; offset: number; text: string; final: boolean };
  function recorder() {
    const pieces: Piece[] = [];
    return { sink: (p: Piece) => pieces.push(p), pieces };
  }
  const joined = (pieces: Piece[], id: number) =>
    pieces.filter((p) => p.blockId === id).map((p) => p.text).join("");

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("(a) pieces are contiguous and reconstruct the block exactly", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    em.open("thinking");
    em.push("thinking", "Let ");
    vi.advanceTimersByTime(250);
    em.push("thinking", "me ");
    vi.advanceTimersByTime(250);
    em.push("thinking", "check");
    em.close();
    expect(joined(pieces, 0)).toBe("Let me check");
    let have = 0;
    for (const p of pieces) {
      expect(p.offset).toBe(have);
      have += p.text.length;
    }
    expect(pieces[0].offset).toBe(0);
    expect(pieces.filter((p) => p.final)).toHaveLength(1);
    expect(pieces[pieces.length - 1].final).toBe(true);
  });

  it("(b) 200 deltas in 1 s with no boundary give \u2264 4 non-final pieces", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    em.open("text");
    for (let i = 0; i < 200; i++) {
      em.push("text", "x");
      vi.advanceTimersByTime(5);
    }
    expect(pieces.filter((p) => !p.final).length).toBeLessThanOrEqual(4);
    em.close();
    expect(joined(pieces, 0)).toBe("x".repeat(200));
  });

  it("(c) a 1,500-char burst in one window is one lossless piece", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    em.open("thinking");
    for (let i = 0; i < 1500; i++) em.push("thinking", "y");
    vi.advanceTimersByTime(250);
    const nonFinal = pieces.filter((p) => !p.final);
    expect(nonFinal).toHaveLength(1);
    expect(nonFinal[0].text).toBe("y".repeat(1500));
    expect(nonFinal[0].offset).toBe(0);
  });

  it("(d) open() closes the previous block with one final piece; ids increment", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    expect(em.open("thinking")).toBe(0);
    em.push("thinking", "a");
    expect(em.open("text")).toBe(1);
    em.push("text", "b");
    expect(em.open("thinking")).toBe(2);
    em.close();
    for (const id of [0, 1, 2]) {
      expect(pieces.filter((p) => p.blockId === id && p.final)).toHaveLength(1);
    }
    expect(pieces.filter((p) => p.blockId === 1)[0]).toMatchObject({ kind: "text", offset: 0 });
    expect(joined(pieces, 0)).toBe("a");
    expect(joined(pieces, 1)).toBe("b");
  });

  it("(e) close() with nothing pending emits an empty final piece and returns the id", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    em.open("text");
    em.push("text", "abc");
    vi.advanceTimersByTime(250);
    expect(em.close()).toBe(0);
    expect(pieces[pieces.length - 1]).toEqual({ blockId: 0, kind: "text", offset: 3, text: "", final: true });
    expect(em.close()).toBeUndefined(); // nothing open: no-op
    expect(pieces.filter((p) => p.final)).toHaveLength(1);
  });

  it("(f) dispose() closes the open block and nothing is emitted afterwards", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    em.open("thinking");
    em.push("thinking", "pending");
    em.dispose();
    expect(pieces).toEqual([{ blockId: 0, kind: "thinking", offset: 0, text: "pending", final: true }]);
    vi.advanceTimersByTime(1000);
    expect(pieces).toHaveLength(1);
  });

  it("(g) a delta with no open block, or of another kind, opens a block implicitly", () => {
    const { sink, pieces } = recorder();
    const em = createBlockDeltaEmitter(sink, 250);
    em.push("thinking", "t");
    em.push("text", "u");
    em.close();
    expect(joined(pieces, 0)).toBe("t");
    expect(joined(pieces, 1)).toBe("u");
    expect(pieces.find((p) => p.blockId === 0 && p.final)).toBeTruthy();
    expect(pieces.find((p) => p.blockId === 1)?.kind).toBe("text");
  });
});

// ── createUsageAccumulator ──────────────────────────────────────────────

describe("boundToolResult", () => {
  const details = (entries: any[]) =>
    ({ agentId: "a", status: "completed", toolUses: 1, tokens: "1k", durationMs: 5, entries, entryCount: entries.length }) as any;
  const L = { resultMaxChars: 10, detailsMaxChars: 0, entryFieldMaxChars: 0 };

  it("keeps head and tail of long text with a marker", () => {
    const out = boundToolResult("0123456789abcdefghij", details([]), L);
    expect(out.text).toBe("01234\n[… 10 chars truncated …]\nfghij");
  });

  it("leaves short text and disabled limits untouched", () => {
    const d = details([{ kind: "text", text: "x".repeat(50), ts: 1 }]);
    const out = boundToolResult("short", d, { resultMaxChars: 0, detailsMaxChars: 0, entryFieldMaxChars: 0 });
    expect(out.text).toBe("short");
    expect(out.details).toEqual(d);
    expect("entriesOmitted" in out.details).toBe(false);
  });

  it("cuts long entry fields, including non-string tool input/output", () => {
    const d = details([
      { kind: "tool", toolName: "Read", input: { path: "p".repeat(100) }, output: "o".repeat(100), ts: 1 },
      { kind: "text", text: "t".repeat(100), ts: 2 },
    ]);
    const out = boundToolResult("x", d, { resultMaxChars: 0, detailsMaxChars: 0, entryFieldMaxChars: 20 });
    const [tool, text] = out.details.entries as any[];
    expect(tool.output).toContain("chars truncated");
    expect(typeof tool.input).toBe("string");
    expect(tool.input).toContain("chars truncated");
    expect(text.text.startsWith("t".repeat(10))).toBe(true);
    expect(tool.toolName).toBe("Read");
    // input is not mutated
    expect((d.entries[0] as any).output).toHaveLength(100);
  });

  it("keeps head and tail entries with one marker when the timeline is too big", () => {
    const entries = Array.from({ length: 50 }, (_, i) => ({ kind: "text", text: `entry-${i}-${"x".repeat(40)}`, ts: i }));
    const out = boundToolResult("x", details(entries), { resultMaxChars: 0, detailsMaxChars: 1_000, entryFieldMaxChars: 0 });
    const kept = out.details.entries as any[];
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(1_000);
    const markers = kept.filter((e) => e.kind === "error");
    expect(markers).toHaveLength(1);
    const m = kept.indexOf(markers[0]);
    expect(kept[0].text).toMatch(/^entry-0-/);
    expect(kept.at(-1).text).toMatch(/^entry-49-/);
    expect(markers[0].text).toBe(`[${out.details.entriesOmitted} timeline entries omitted]`);
    expect(m).toBeGreaterThan(0);
    expect(kept.length - 1 + out.details.entriesOmitted!).toBe(50);
    expect(out.details.entryCount).toBe(50);
    expect(out.details.status).toBe("completed");
    expect(out.details.tokens).toBe("1k");
  });

  // See change: surface-subagent-retries.
  it("cuts a retry entry's text like other entries and keeps its numbers", () => {
    const retry = { kind: "retry", attempt: 3, maxAttempts: 18, delayMs: 7_200, text: "e".repeat(100), ts: 5 };
    const out = boundToolResult("x", details([retry]), { resultMaxChars: 0, detailsMaxChars: 0, entryFieldMaxChars: 20 });
    const [cut] = out.details.entries as any[];
    expect(cut.text).toContain("chars truncated");
    expect(cut.text.startsWith("e".repeat(10))).toBe(true);
    expect(cut).toMatchObject({ kind: "retry", attempt: 3, maxAttempts: 18, delayMs: 7_200, ts: 5 });
    expect(retry.text).toHaveLength(100);
  });

  it("passes details without entries through", () => {
    const d = { agentId: "a", status: "error", toolUses: 0, tokens: "0", durationMs: 1 } as any;
    expect(boundToolResult("x", d, L).details).toEqual(d);
  });
});

describe("createUsageAccumulator", () => {
  it("accumulates input/output across message_end events", () => {
    const acc = createUsageAccumulator();
    acc.observe({
      type: "message_end",
      message: { role: "assistant", usage: { input: 100, output: 50, totalTokens: 150 } },
    } as any);
    acc.observe({
      type: "message_end",
      message: { role: "assistant", usage: { input: 30, output: 20, totalTokens: 200 } },
    } as any);
    const totals = acc.totals();
    expect(totals.input).toBe(130);
    expect(totals.output).toBe(70);
    expect(totals.total).toBe(200); // total reflects the latest message's totalTokens
  });

  it("ignores non-message_end events", () => {
    const acc = createUsageAccumulator();
    acc.observe({ type: "agent_start" } as any);
    acc.observe({ type: "tool_execution_start", toolCallId: "x", toolName: "y", args: {} } as any);
    expect(acc.totals()).toEqual({ input: 0, output: 0, total: 0 });
  });

  it("ignores message_end without usage", () => {
    const acc = createUsageAccumulator();
    acc.observe({ type: "message_end", message: { role: "user" } } as any);
    expect(acc.totals()).toEqual({ input: 0, output: 0, total: 0 });
  });
});

// ── parseAgentMd ────────────────────────────────────────────────────────

describe("parseAgentMd", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-dashboard-subagents-parsemd-"));
  });
  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  function write(name: string, content: string): string {
    const p = join(tmpDir, name);
    writeFileSync(p, content);
    return p;
  }

  it("returns fully populated AgentMdConfig for valid frontmatter", () => {
    const path = write(
      "Full.md",
      [
        "---",
        "model: anthropic/claude-haiku-4-5",
        "tools: [read, grep, bash]",
        "inherit_context: false",
        "description: Fast read-only exploration",
        "prompt: |",
        "  You are an Explore subagent.",
        "  Stay read-only.",
        "---",
        "body content here",
      ].join("\n"),
    );
    const cfg = parseAgentMd(path);
    expect(cfg).toBeDefined();
    expect(cfg!.model).toBe("anthropic/claude-haiku-4-5");
    expect(cfg!.tools).toEqual(["read", "grep", "bash"]);
    expect(cfg!.inherit_context).toBe(false);
    expect(cfg!.description).toBe("Fast read-only exploration");
    expect(cfg!.prompt).toBe("You are an Explore subagent.\nStay read-only.");
  });

  it("returns undefined when the file is missing", () => {
    expect(parseAgentMd(join(tmpDir, "DoesNotExist.md"))).toBeUndefined();
  });

  it("treats the whole file as the prompt body when no frontmatter is present", () => {
    // Convention: a `.md` without `---` block has its entire body fall into
    // `prompt`. Power users who want metadata MUST include the `---` block.
    const path = write("NoFrontmatter.md", "You are a helper agent. Stay safe.");
    const cfg = parseAgentMd(path);
    expect(cfg).toBeDefined();
    expect(cfg!.prompt).toBe("You are a helper agent. Stay safe.");
    // No other fields populated.
    expect(cfg!.model).toBeUndefined();
    expect(cfg!.tools).toBeUndefined();
  });

  it("returns undefined when frontmatter has no recognised field AND body is empty", () => {
    const path = write(
      "EmptyAll.md",
      ["---", "unrelated: value", "---", ""].join("\n"),
    );
    expect(parseAgentMd(path)).toBeUndefined();
  });

  it("uses the markdown body as the prompt when frontmatter omits the prompt field", () => {
    const path = write(
      "BodyAsPrompt.md",
      [
        "---",
        "model: anthropic/claude-haiku-4-5",
        "tools: [read]",
        "---",
        "You are an Explore subagent. Be fast and read-only.",
      ].join("\n"),
    );
    const cfg = parseAgentMd(path);
    expect(cfg).toBeDefined();
    expect(cfg!.prompt).toBe("You are an Explore subagent. Be fast and read-only.");
    expect(cfg!.model).toBe("anthropic/claude-haiku-4-5");
  });

  it("explicit `prompt:` field wins over the markdown body", () => {
    const path = write(
      "ExplicitWins.md",
      [
        "---",
        "prompt: |",
        "  Frontmatter wins.",
        "---",
        "This body should be ignored.",
      ].join("\n"),
    );
    const cfg = parseAgentMd(path);
    expect(cfg).toBeDefined();
    expect(cfg!.prompt).toBe("Frontmatter wins.");
  });

  it("ignores empty/whitespace-only model and description fields", () => {
    const path = write(
      "EmptyFields.md",
      ["---", "model: ", "description:    ", "tools: [read]", "---"].join("\n"),
    );
    const cfg = parseAgentMd(path);
    expect(cfg).toBeDefined();
    expect(cfg!.model).toBeUndefined();
    expect(cfg!.description).toBeUndefined();
    expect(cfg!.tools).toEqual(["read"]);
  });

  it("drops non-string entries from tools and rejects empty arrays", () => {
    const path = write(
      "OddTools.md",
      ["---", "tools: []", "model: anthropic/claude-haiku-4-5", "---"].join("\n"),
    );
    const cfg = parseAgentMd(path);
    expect(cfg).toBeDefined();
    expect(cfg!.tools).toBeUndefined();
    expect(cfg!.model).toBe("anthropic/claude-haiku-4-5");
  });
});

// resolveModelFromRef tests live in extensions/__tests__/model-resolve.test.ts
// (split out as part of change `add-model-resolve-event-with-fallback`).


// ── Activation-handle isolation (change: fix-stale-pi-handle-on-reactivation) ──
//
// The `pi` handle must be bound per-activation via lexical closure. A second
// activate() (as a nested subagent session triggers when it re-loads the
// extension set) must not rebind the handle used by an already-registered tool.

describe("activation handle isolation", () => {
  function fakeHandle() {
    const emitted: any[] = [];
    const tools: any[] = [];
    const pi: any = {
      events: { emit: (channel: string, data: any) => emitted.push({ channel, data }) },
      registerTool: (t: any) => tools.push(t),
      on: () => {},
    };
    return { pi, emitted, tools };
  }

  /** Simulates AgentSession.dispose() invalidating an extension runtime. */
  function invalidate(handle: ReturnType<typeof fakeHandle>) {
    const stale = () => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    handle.pi.events = {
      get emit(): never {
        return stale();
      },
    };
    handle.pi.registerTool = stale;
  }

  const args = { subagent_type: "test", description: "d", prompt: "p" };

  it("each activation's tool emits through its own handle", async () => {
    const a = fakeHandle();
    const b = fakeHandle();
    activate(a.pi);
    activate(b.pi);

    await a.tools[0].execute("call-1", { ...args }, undefined, undefined, { cwd: tmpCwd });

    expect(a.emitted.length).toBeGreaterThan(0);
    expect(b.emitted.length).toBe(0);

    const aCount = a.emitted.length;
    await b.tools[0].execute("call-2", { ...args }, undefined, undefined, { cwd: tmpCwd });

    expect(b.emitted.length).toBeGreaterThan(0);
    expect(a.emitted.length).toBe(aCount);
  });

  it("invalidating piB does not break the tool registered by activate(piA)", async () => {
    const a = fakeHandle();
    const b = fakeHandle();
    activate(a.pi);
    activate(b.pi);
    invalidate(b);

    await expect(
      a.tools[0].execute("call-1", { ...args }, undefined, undefined, { cwd: tmpCwd }),
    ).resolves.toBeDefined();
  });

  // Guards the spec scenario "no module-level handle remains": a future edit
  // must not reintroduce a module-scoped ExtensionAPI cell (or a getPi()-style
  // accessor reading one), which is what made the handle clobberable.
  it("agent.ts holds no module-scoped ExtensionAPI", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "agent.ts"), "utf8");

    const moduleScopedHandle = /^(?:let|var|const)\s+\w+\s*:\s*ExtensionAPI\b/m;
    expect(source).not.toMatch(moduleScopedHandle);

    const piAccessor = /^\s*(?:export\s+)?function\s+getPi\s*\(/m;
    expect(source).not.toMatch(piAccessor);
  });
});

// ── Spawn path: lean per-child loader, throttled onUpdate, concurrency cap ──
// (change: reduce-fanout-parent-stall)

describe("runAgentTool spawn path", () => {
  const Loader = MockResourceLoader;

  function fakePi() {
    return { events: { emit: vi.fn() } } as any;
  }

  function fakeCtx() {
    return { cwd: tmpCwd } as any;
  }

  function makeFakeSession() {
    let listener: ((e: any) => void) | undefined;
    let finish: (() => void) | undefined;
    let fail: ((e: Error) => void) | undefined;
    const session: any = {
      model: { id: "mock-model" },
      getActiveToolNames: () => ["Read", "Agent"],
      setActiveToolsByName: vi.fn(),
      subscribe: (fn: any) => {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      prompt: vi.fn(
        (text: string) =>
          new Promise<void>((res, rej) => {
            session.lastPrompt = text;
            finish = () => res();
            fail = rej;
          }),
      ),
      dispose: vi.fn(),
      abort: vi.fn(),
    };
    // Real pi always ends a run with an assistant `message_end`; the outcome
    // is read from it (change: harden-subagent-lifecycle). `finish()` sends a
    // default successful one unless the test already sent its own.
    let sawAssistantEnd = false;
    const emit = (e: any) => {
      if (e?.type === "message_end" && e.message?.role === "assistant") sawAssistantEnd = true;
      listener?.(e);
    };
    return {
      session,
      emit,
      finish: (final?: any) => {
        if (final) emit({ type: "message_end", message: { role: "assistant", ...final } });
        else if (!sawAssistantEnd) {
          emit({
            type: "message_end",
            message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
          });
        }
        finish?.();
      },
      fail: (e: Error) => fail?.(e),
    };
  }

  function installSessions() {
    const created: Array<ReturnType<typeof makeFakeSession> & { opts?: any }> = [];
    (createAgentSession as any).mockReset();
    (createAgentSession as any).mockImplementation(async (opts: any) => {
      const h = makeFakeSession() as ReturnType<typeof makeFakeSession> & { opts?: any };
      h.opts = opts;
      created.push(h);
      return { session: h.session };
    });
    return created;
  }

  function writeConfig(patch: Record<string, unknown>): void {
    const dir = join(tmpAgentDir, "extensions", "pi-dashboard-subagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify(patch), "utf-8");
    invalidateSettingsCache();
  }

  /** Let pending microtasks + a macrotask settle. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  }

  const args = (prompt: string) => ({ subagent_type: "t", description: "d", prompt });

  // ── 1.1 lean per-spawn loader ──

  it("gives each spawn its own lean resource loader, reloaded once", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const pi = fakePi();

    const a = runAgentTool(tmpCwd, args("p0"), undefined, undefined, fakeCtx(), pi);
    const b = runAgentTool(tmpCwd, args("p1"), undefined, undefined, fakeCtx(), pi);
    await settle();

    expect(Loader.instances.length).toBe(2);
    expect(Loader.instances[0]).not.toBe(Loader.instances[1]);
    for (const l of Loader.instances) {
      expect(l.opts).toMatchObject({
        cwd: tmpCwd,
        agentDir: tmpAgentDir,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
      });
      expect(l.reload).toHaveBeenCalledTimes(1);
    }
    // Each createAgentSession receives its own loader object.
    expect(created[0].opts.resourceLoader).toBe(Loader.instances[0]);
    expect(created[1].opts.resourceLoader).toBe(Loader.instances[1]);
    expect(created[0].opts.resourceLoader).not.toBe(created[1].opts.resourceLoader);

    created.forEach((c) => c.finish());
    await Promise.all([a, b]);
  });

  it("surfaces a failing reload as an error result and retains no loader", async () => {
    writeConfig({ maxConcurrent: 0 });
    installSessions();
    Loader.failReload = true;

    const res: any = await runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), fakePi());
    expect(res.isError).toBe(true);
    expect(createAgentSession).not.toHaveBeenCalled();

    // A second call builds a brand-new loader (nothing cached from the failure).
    Loader.failReload = false;
    const created = installSessions();
    const run = runAgentTool(tmpCwd, args("p2"), undefined, undefined, fakeCtx(), fakePi());
    await settle();
    expect(Loader.instances.length).toBe(2);
    created.forEach((c) => c.finish());
    await run;
  });

  // ── thinking level + model runtime (fix-subagent-thinking-and-pi1-compat) ──

  /** pi whose model:resolve handler parses a ":<level>" suffix; "@cheap" -> off. */
  function resolvingPi() {
    return {
      events: {
        emit: vi.fn((name: string, probe: any) => {
          if (name !== "model:resolve") return;
          const ref = probe.ref === "@cheap" ? "p/m:off" : probe.ref;
          const [id, thk] = ref.split(":");
          probe.model = { provider: "p", id };
          if (thk) probe.thinkingLevel = thk;
        }),
      },
    } as any;
  }

  async function spawnOpts(model: string | undefined, ctxExtra: Record<string, unknown> = {}, pi = resolvingPi()) {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const run = runAgentTool(
      tmpCwd, { ...args("p"), ...(model ? { model } : {}) }, undefined, undefined,
      { cwd: tmpCwd, ...ctxExtra } as any, pi,
    );
    await settle();
    created[0].finish();
    await run;
    return created[0].opts;
  }

  it.each([
    ["p/m:off", "off"],
    ["@cheap", "off"],
    ["p/m:high", "high"],
    ["p/m:max", "max"],
  ])("passes the %s suffix as thinkingLevel %s", async (ref, level) => {
    expect((await spawnOpts(ref, { thinkingLevel: "low" })).thinkingLevel).toBe(level);
  });

  it("inherits the parent's live thinking level when the ref has no suffix", async () => {
    expect((await spawnOpts("p/m", { thinkingLevel: "low" })).thinkingLevel).toBe("low");
    expect((await spawnOpts(undefined, { thinkingLevel: "minimal" })).thinkingLevel).toBe("minimal");
    expect((await spawnOpts("p/m", { thinkingLevel: "max" })).thinkingLevel).toBe("max");
  });

  it("falls back to pi.getThinkingLevel() when ctx has no level", async () => {
    const pi = resolvingPi();
    pi.getThinkingLevel = () => "high";
    expect((await spawnOpts("p/m", {}, pi)).thinkingLevel).toBe("high");
  });

  // See change: stream-subagent-reasoning-and-stable-card (task 5.1).
  it("reports the session's effective thinkingLevel on details", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const onUpdate = vi.fn();
    const run = runAgentTool(tmpCwd, { ...args("p"), model: "p/m:high" }, undefined, onUpdate, { cwd: tmpCwd } as any, resolvingPi());
    await settle();
    created[0].session.thinkingLevel = "medium"; // SDK clamped
    created[0].emit({ type: "turn_start" });
    created[0].finish();
    await run;
    expect(onUpdate.mock.calls.at(-1)![0].details.thinkingLevel).toBe("medium");
  });

  it("falls back to the requested thinkingLevel when the session exposes none", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const onUpdate = vi.fn();
    const run = runAgentTool(tmpCwd, { ...args("p"), model: "p/m:low" }, undefined, onUpdate, { cwd: tmpCwd } as any, resolvingPi());
    await settle();
    created[0].finish();
    await run;
    expect(onUpdate.mock.calls.at(-1)![0].details.thinkingLevel).toBe("low");
  });

  it("omits thinkingLevel when neither suffix nor parent level exists", async () => {
    expect(await spawnOpts("p/m")).not.toHaveProperty("thinkingLevel");
  });

  it("passes the parent registry's live modelRuntime, not modelRegistry/authStorage", async () => {
    const runtime = { tag: "runtime" };
    const opts = await spawnOpts(undefined, { modelRegistry: { runtime, authStorage: {} } });
    expect(opts.modelRuntime).toBe(runtime);
    expect(opts).not.toHaveProperty("modelRegistry");
    expect(opts).not.toHaveProperty("authStorage");
  });

  // See change: inherit-parent-live-model.
  it("inherits the parent's live model when no ref is given", async () => {
    const parentModel = { provider: "anthropic", id: "parent-live" };
    expect((await spawnOpts(undefined, { model: parentModel })).model).toBe(parentModel);
  });

  it("prefers an explicit model ref over the parent's live model", async () => {
    const opts = await spawnOpts("p/m", { model: { provider: "anthropic", id: "parent-live" } });
    expect(opts.model).toEqual({ provider: "p", id: "p/m" });
  });

  it("omits model when neither a ref nor a parent model exists", async () => {
    expect(await spawnOpts(undefined)).not.toHaveProperty("model");
  });

  it("omits modelRuntime and warns once when the parent runtime is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const opts = await spawnOpts(undefined, { modelRegistry: {} });
      expect(opts).not.toHaveProperty("modelRuntime");
      await spawnOpts(undefined, { modelRegistry: {} });
      const runtimeWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("modelRuntime"));
      expect(runtimeWarnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  // ── 2.1 throttled onUpdate ──

  it("coalesces onUpdate for a burst of session events", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const onUpdate = vi.fn();
    const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), fakePi());
    await settle();

    const buildCallsBefore = (buildDetails as any).mock.calls.length;
    for (let i = 0; i < 100; i++) created[0].emit({ type: "text_delta", delta: "x" });
    expect(onUpdate.mock.calls.length).toBeLessThanOrEqual(2);
    // snapshotDetails (→ buildDetails) is NOT evaluated per coalesced event.
    expect((buildDetails as any).mock.calls.length - buildCallsBefore).toBeLessThanOrEqual(3);

    created[0].finish();
    await run;
  });

  it("delivers a terminal onUpdate carrying the final status", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();

    const onUpdate = vi.fn();
    const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), fakePi());
    await settle();
    created[0].emit({ type: "text_delta", delta: "x" });
    created[0].finish();
    await run;
    expect(onUpdate.mock.calls.at(-1)![0].details.status).toBe("completed");

    const created2 = installSessions();
    const onUpdate2 = vi.fn();
    const run2 = runAgentTool(tmpCwd, args("p"), undefined, onUpdate2, fakeCtx(), fakePi());
    await settle();
    created2[0].fail(new Error("kaboom"));
    await run2;
    expect(onUpdate2.mock.calls.at(-1)![0].details.status).toBe("error");

    const created3 = installSessions();
    const onUpdate3 = vi.fn();
    const ac = new AbortController();
    const run3 = runAgentTool(tmpCwd, args("p"), ac.signal, onUpdate3, fakeCtx(), fakePi());
    await settle();
    ac.abort();
    created3[0].finish();
    await run3;
    expect(onUpdate3.mock.calls.at(-1)![0].details.status).toBe("aborted");
  });

  // ── 3.2 concurrency cap ──

  it("caps concurrent spawns and starts waiters FIFO", async () => {
    writeConfig({ maxConcurrent: 2 });
    const created = installSessions();
    const pi = fakePi();
    const runs = [0, 1, 2, 3, 4].map((i) =>
      runAgentTool(tmpCwd, args(`p${i}`), undefined, undefined, fakeCtx(), pi),
    );
    await settle();

    expect(created.length).toBe(2);
    // Waiting calls still announced their card, with status "queued".
    const queued = pi.events.emit.mock.calls.filter(
      (c: any[]) => c[0] === "subagents:created" && c[1].details.status === "queued",
    );
    expect(queued.length).toBe(5);

    created[0].finish();
    await settle();
    expect(created.length).toBe(3);
    expect(created[2].session.lastPrompt).toContain("p2"); // FIFO

    created[1].finish();
    await settle();
    expect(created.length).toBe(4);
    expect(created[3].session.lastPrompt).toContain("p3");

    created.slice(2).forEach((c) => c.finish());
    await settle();
    created.slice(4).forEach((c) => c.finish());
    await Promise.all(runs);
    expect(created.length).toBe(5);
  });

  it("spawns everything when maxConcurrent is 0", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const runs = [0, 1, 2, 3, 4, 5, 6].map((i) =>
      runAgentTool(tmpCwd, args(`p${i}`), undefined, undefined, fakeCtx(), fakePi()),
    );
    await settle();
    expect(created.length).toBe(7);
    created.forEach((c) => c.finish());
    await Promise.all(runs);
  });

  it("aborting while queued resolves aborted without spawning or consuming a slot", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const first = runAgentTool(tmpCwd, args("p0"), undefined, undefined, fakeCtx(), fakePi());
    await settle();
    expect(created.length).toBe(1);

    const ac = new AbortController();
    const queuedRun = runAgentTool(tmpCwd, args("p1"), ac.signal, undefined, fakeCtx(), fakePi());
    await settle();
    expect(created.length).toBe(1);

    ac.abort();
    const res: any = await queuedRun;
    expect(res.details.status).toBe("aborted");
    expect(created.length).toBe(1);

    // Slot was never consumed: the next call starts as soon as the first ends.
    created[0].finish();
    await first;
    const third = runAgentTool(tmpCwd, args("p2"), undefined, undefined, fakeCtx(), fakePi());
    await settle();
    expect(created.length).toBe(2);
    created[1].finish();
    await third;
  });

  // ── liveTail + sticky activity (stream-subagent-reasoning-and-stable-card) ──

  const CLEARED = { kind: "none", text: "" };
  const mu = (type: string, delta?: string) => ({
    type: "message_update",
    assistantMessageEvent: delta === undefined ? { type } : { type, delta },
  });
  /** Force the next schedule to emit synchronously. */
  function advance(ms = 300): void {
    vi.setSystemTime(Date.now() + ms);
  }

  // See change: surface-subagent-retries.
  describe("pi auto-retry", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const retryStart = (attempt: number, maxAttempts: number, delayMs: number, errorMessage = "503") => ({
      type: "auto_retry_start",
      attempt,
      maxAttempts,
      delayMs,
      errorMessage,
    });

    it("shows the backoff on the activity line with a progress update, then returns to normal", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const onUpdate = vi.fn();
      const pi = fakePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), pi);
      await settle();
      advance();
      const before = onUpdate.mock.calls.length;
      created[0].emit(retryStart(2, 18, 4_000));
      expect(onUpdate.mock.calls.length).toBe(before + 1);
      const frame = onUpdate.mock.calls.at(-1)![0].details;
      expect(frame.activity).toBe("retrying (attempt 2/18) in 4s…");
      expect(frame.retries).toBe(1);
      const progress = pi.events.emit.mock.calls.filter(([ch]: any[]) => ch === "subagents:started").at(-1)![1];
      expect(progress.details.activity).toBe("retrying (attempt 2/18) in 4s…");

      advance();
      created[0].emit(mu("thinking_start"));
      expect(onUpdate.mock.calls.at(-1)![0].details.activity).toBe("thinking");
      created[0].finish();
      const res: any = await run;
      expect(res.details.retries).toBe(1);
      expect(res.details.entries.map((e: any) => e.kind)).toEqual(["retry", "text"]);
    });

    it("counts retries across sequences and ignores auto_retry_end for the timeline", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = fakePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi, "tc-r");
      await settle();
      created[0].emit(retryStart(1, 3, 10));
      created[0].emit({ type: "auto_retry_end", success: true, attempt: 1 });
      created[0].emit(retryStart(1, 3, 10));
      created[0].emit(retryStart(2, 3, 20));
      created[0].emit({ type: "auto_retry_end", success: true, attempt: 2 });
      created[0].finish();
      const res: any = await run;
      expect(res.details.status).toBe("completed");
      expect(res.details.retries).toBe(3);
      expect(res.details.entries.filter((e: any) => e.kind === "retry")).toHaveLength(3);

      // Every scheduled retry and every sequence end goes out on subagents:retry.
      const events = pi.events.emit.mock.calls.filter(([ch]: any[]) => ch === "subagents:retry").map(([, d]: any[]) => d);
      expect(events.map((e: any) => [e.phase, e.attempt, e.retries])).toEqual([
        ["scheduled", 1, 1],
        ["ended", 1, 1],
        ["scheduled", 1, 2],
        ["scheduled", 2, 3],
        ["ended", 2, 3],
      ]);
      expect(events[0]).toEqual({
        v: 1,
        agentId: res.details.agentId,
        toolCallId: "tc-r",
        phase: "scheduled",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 10,
        error: "503",
        retries: 1,
      });
      expect(events[1]).toEqual({
        v: 1,
        agentId: res.details.agentId,
        toolCallId: "tc-r",
        phase: "ended",
        attempt: 1,
        success: true,
        retries: 1,
      });
    });

    it("decorates only a failure whose last retry sequence ended unsuccessfully", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = fakePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(retryStart(1, 2, 10, "429"));
      created[0].emit(retryStart(2, 2, 20, "429"));
      created[0].emit({ type: "auto_retry_end", success: false, attempt: 2, finalError: "429" });
      created[0].finish({ stopReason: "error", errorMessage: "429", content: [] });
      const res: any = await run;
      expect(
        pi.events.emit.mock.calls.filter(([ch]: any[]) => ch === "subagents:retry").at(-1)![1],
      ).toMatchObject({ phase: "ended", attempt: 2, success: false, finalError: "429", retries: 2 });
      expect(res.details.error).toBe("429 (after 2 retries)");
      expect(res.content[0].text).toBe("Subagent failed: 429 (after 2 retries)");
    });

    it("never decorates an aborted run", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const ac = new AbortController();
      const run = runAgentTool(tmpCwd, args("p"), ac.signal, undefined, fakeCtx(), fakePi());
      await settle();
      created[0].emit(retryStart(1, 2, 60_000));
      ac.abort();
      // pi cancels the backoff and ends the run (this fake's abort() is a no-op).
      created[0].emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
      created[0].finish({ stopReason: "aborted", content: [] });
      const res: any = await run;
      expect(res.details.status).toBe("aborted");
      expect(res.details.error).toBe("aborted by parent");
    });
  });

  describe("liveTail", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([0, 1, 279, 280, 281, 1000])("bounds a %i-char thinking tail to the last 280 chars", async (n) => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), fakePi());
      await settle();
      created[0].emit(mu("thinking_start"));
      const full = Array.from({ length: n }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
      for (const ch of full) created[0].emit(mu("thinking_delta", ch));
      advance();
      created[0].emit(mu("thinking_delta", ""));
      const tail = onUpdate.mock.calls.at(-1)![0].details.liveTail;
      expect(tail.kind).toBe("thinking");
      expect(tail.text).toBe(full.slice(-280));
      expect(tail.text.length).toBe(Math.min(n, 280));
      created[0].finish();
      await run;
    });

    it("switches text → none → thinking, never mixed", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), fakePi());
      await settle();
      const last = () => onUpdate.mock.calls.at(-1)![0].details.liveTail;
      advance();
      created[0].emit(mu("text_start"));
      advance();
      created[0].emit(mu("text_delta", "hello"));
      expect(last()).toEqual({ kind: "text", text: "hello" });
      advance();
      created[0].emit({ ...mu("text_end"), assistantMessageEvent: { type: "text_end", content: "hello" } });
      expect(last()).toEqual(CLEARED);
      advance();
      created[0].emit(mu("thinking_start"));
      advance();
      created[0].emit(mu("thinking_delta", "hmm"));
      expect(last()).toEqual({ kind: "thinking", text: "hmm" });
      created[0].finish();
      await run;
    });

    it("carries liveTail on every snapshot kind", async () => {
      writeConfig({ maxConcurrent: 1 });
      const created = installSessions();
      const pi = fakePi();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), pi);
      // queued + early-error (abort while queued)
      const ac = new AbortController();
      const onQ = vi.fn();
      const queuedRun = runAgentTool(tmpCwd, args("q"), ac.signal, onQ, fakeCtx(), pi);
      await settle();
      ac.abort();
      await queuedRun;
      expect(onQ.mock.calls.at(-1)![0].details.liveTail).toEqual(CLEARED);
      // running idle
      advance();
      created[0].emit({ type: "turn_start" });
      expect(onUpdate.mock.calls.at(-1)![0].details.liveTail).toEqual(CLEARED);
      // running mid-block
      advance();
      created[0].emit(mu("thinking_start"));
      advance();
      created[0].emit(mu("thinking_delta", "x"));
      expect(onUpdate.mock.calls.at(-1)![0].details.liveTail).toEqual({ kind: "thinking", text: "x" });
      created[0].finish();
      await run;
      expect(onUpdate.mock.calls.at(-1)![0].details.liveTail).toEqual(CLEARED);
      for (const [ch, payload] of pi.events.emit.mock.calls) {
        // `subagents:delta` pieces, `subagents:entry` steps and the plugin hook
        // channels are not snapshots (no `details`).
        if (ch === "subagents:delta" || ch === "subagents:entry" || ch.startsWith("subagents:before_")) continue;
        expect(payload.details, ch).toHaveProperty("liveTail");
      }

      // failed
      const created2 = installSessions();
      const on2 = vi.fn();
      const r2 = runAgentTool(tmpCwd, args("p"), undefined, on2, fakeCtx(), fakePi());
      await settle();
      created2[0].emit(mu("text_start"));
      created2[0].fail(new Error("boom"));
      await r2;
      expect(on2.mock.calls.at(-1)![0].details.liveTail).toEqual(CLEARED);

      // aborted while running
      const created3 = installSessions();
      const on3 = vi.fn();
      const ac3 = new AbortController();
      const r3 = runAgentTool(tmpCwd, args("p"), ac3.signal, on3, fakeCtx(), fakePi());
      await settle();
      created3[0].emit(mu("text_start"));
      ac3.abort();
      created3[0].finish();
      await r3;
      expect(on3.mock.calls.at(-1)![0].details.status).toBe("aborted");
      expect(on3.mock.calls.at(-1)![0].details.liveTail).toEqual(CLEARED);
    });

    it("keeps activity after tool_execution_end", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), fakePi());
      await settle();
      advance();
      created[0].emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "Read", args: {} });
      advance();
      created[0].emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "Read", result: {}, isError: false });
      expect(onUpdate.mock.calls.at(-1)![0].details.activity).toBe("running Read");
      created[0].finish();
      await run;
    });
  });

  it("throttles a 100-delta thinking burst to ≤ ceil(burst/250ms)+1 ticks", async () => {
    writeConfig({ maxConcurrent: 0 });
    const created = installSessions();
    const onUpdate = vi.fn();
    const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), fakePi());
    await settle();
    const before = onUpdate.mock.calls.length;
    const t0 = Date.now();
    created[0].emit(mu("thinking_start"));
    for (let i = 0; i < 100; i++) created[0].emit(mu("thinking_delta", "y"));
    const burstMs = Date.now() - t0;
    expect(burstMs).toBeLessThan(250);
    expect(onUpdate.mock.calls.length - before).toBeLessThanOrEqual(Math.ceil(burstMs / 250) + 1);
    created[0].finish();
    await run;
  });

  it("releases the slot on completion, error and abort", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();

    const r1 = runAgentTool(tmpCwd, args("p0"), undefined, undefined, fakeCtx(), fakePi());
    await settle();
    created[0].finish();
    await r1;

    const r2 = runAgentTool(tmpCwd, args("p1"), undefined, undefined, fakeCtx(), fakePi());
    await settle();
    expect(created.length).toBe(2);
    created[1].fail(new Error("x"));
    await r2;

    const ac = new AbortController();
    const r3 = runAgentTool(tmpCwd, args("p2"), ac.signal, undefined, fakeCtx(), fakePi());
    await settle();
    expect(created.length).toBe(3);
    ac.abort();
    created[2].finish();
    await r3;

    const r4 = runAgentTool(tmpCwd, args("p3"), undefined, undefined, fakeCtx(), fakePi());
    await settle();
    expect(created.length).toBe(4);
    created[3].finish();
    await r4;
  });

  // ── harden-subagent-lifecycle ──

  describe("final assistant message decides the outcome", () => {
    const emitted = (pi: any, ch: string) =>
      pi.events.emit.mock.calls.filter((c: any[]) => c[0] === ch).map((c: any[]) => c[1]);

    async function runWith(drive: (h: ReturnType<typeof makeFakeSession>) => void) {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = fakePi();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), pi);
      await settle();
      drive(created[0]);
      const res: any = await run;
      return { res, pi, onUpdate };
    }

    it("an errored final reply fails even when an earlier turn produced text", async () => {
      const { res, pi, onUpdate } = await runWith((h) => {
        h.emit({
          type: "message_end",
          message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "first" }] },
        });
        h.finish({ stopReason: "error", errorMessage: "upstream 500", content: [] });
      });
      expect(res.isError).toBe(true);
      expect(res.details.status).toBe("error");
      expect(res.content[0].text).not.toBe("first");
      expect(res.content[0].text).toContain("upstream 500");
      expect(emitted(pi, "subagents:completed")).toHaveLength(0);
      expect(emitted(pi, "subagents:failed")).toHaveLength(1);
      expect(emitted(pi, "subagents:failed")[0].error).toBe("upstream 500");
      expect(onUpdate.mock.calls.at(-1)![0].details.status).toBe("error");
    });

    it("an empty final reply fails", async () => {
      const { res, pi } = await runWith((h) => {
        h.emit({
          type: "message_end",
          message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "earlier" }] },
        });
        h.finish({ stopReason: "stop", content: [] });
      });
      expect(res.isError).toBe(true);
      expect(res.details.status).toBe("error");
      expect(res.details.error).toBe("subagent produced no final output");
      expect(emitted(pi, "subagents:completed")).toHaveLength(0);
    });

    it("a final reply with only thinking fails", async () => {
      const { res } = await runWith((h) =>
        h.finish({ stopReason: "stop", content: [{ type: "thinking", thinking: "x" }] }),
      );
      expect(res.details.status).toBe("error");
      expect(res.details.error).toBe("subagent produced no final output");
    });

    it("a normal run returns only the final message's text", async () => {
      const { res, pi } = await runWith((h) => {
        h.emit({
          type: "message_end",
          message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "first" }] },
        });
        h.finish({
          stopReason: "stop",
          content: [{ type: "text", text: "part A" }, { type: "text", text: "part B" }],
        });
      });
      expect(res.isError).toBeUndefined();
      expect(res.details.status).toBe("completed");
      expect(res.content[0].text).toBe("part A\npart B");
      expect(emitted(pi, "subagents:completed")[0].result).toBe("part A\npart B");
    });

    it("a retried error followed by a successful reply still completes", async () => {
      const { res } = await runWith((h) => {
        h.emit({
          type: "message_end",
          message: { role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] },
        });
        h.finish({ stopReason: "stop", content: [{ type: "text", text: "recovered" }] });
      });
      expect(res.details.status).toBe("completed");
      expect(res.content[0].text).toBe("recovered");
    });
  });

  describe("abort honored during child construction", () => {
    it("abort while the loader reloads never creates a session", async () => {
      writeConfig({ maxConcurrent: 0 });
      installSessions();
      const ac = new AbortController();
      const pi = fakePi();
      let releaseReload!: () => void;
      Loader.reloadGate = new Promise<void>((r) => (releaseReload = r));
      const run = runAgentTool(tmpCwd, args("p"), ac.signal, undefined, fakeCtx(), pi);
      await settle();
      expect(Loader.instances[0].reload).toHaveBeenCalledTimes(1); // reload is pending
      ac.abort();
      releaseReload();
      const res: any = await run;
      expect(res.details.status).toBe("aborted");
      expect(createAgentSession).not.toHaveBeenCalled();
      const failed = pi.events.emit.mock.calls.filter((c: any[]) => c[0] === "subagents:failed");
      expect(failed).toHaveLength(1);
      expect(failed[0][1].error).toBe("aborted by parent");
    });

    it("abort while the session is created never prompts and disposes it", async () => {
      writeConfig({ maxConcurrent: 0 });
      const ac = new AbortController();
      const made: any[] = [];
      (createAgentSession as any).mockReset();
      (createAgentSession as any).mockImplementation(async () => {
        const h = makeFakeSession();
        made.push(h.session);
        ac.abort(); // Stop pressed while the session is being built
        return { session: h.session };
      });
      const pi = fakePi();
      const res: any = await runAgentTool(tmpCwd, args("p"), ac.signal, undefined, fakeCtx(), pi);
      expect(res.details.status).toBe("aborted");
      expect(made).toHaveLength(1);
      expect(made[0].prompt).not.toHaveBeenCalled();
      expect(made[0].dispose).toHaveBeenCalled();
      const failed = pi.events.emit.mock.calls.filter((c: any[]) => c[0] === "subagents:failed");
      expect(failed).toHaveLength(1);
    });
  });

  describe("settlement hooks stripped from children", () => {
    it("the child loader is given an extensionsOverride", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), fakePi());
      await settle();
      expect(Loader.instances[0].opts.extensionsOverride).toBe(stripChildSettlementHandlers);
      created[0].finish();
      await run;
    });

    it("stripChildSettlementHandlers drops only settlement events", () => {
      const h = () => undefined;
      const handlers = new Map<string, unknown[]>(
        ["turn_end", "agent_end", "agent_before_settle", "agent_settled", "message_end", "tool_call"].map(
          (ev) => [ev, [h]],
        ),
      );
      const tools = new Map([["my_tool", {}]]);
      const base: any = { extensions: [{ handlers, tools }], errors: [], runtime: {} };
      const out = stripChildSettlementHandlers(base);
      expect([...out.extensions[0].handlers.keys()].sort()).toEqual(["message_end", "tool_call"]);
      expect(out.extensions[0].tools.has("my_tool")).toBe(true);
      expect(out.errors).toBe(base.errors);
    });
  });

  describe("result bounds", () => {
    it("bounds the returned result but keeps bus events full", async () => {
      writeConfig({ maxConcurrent: 0, resultMaxChars: 100, detailsMaxChars: 2_000, entryFieldMaxChars: 50 });
      const created = installSessions();
      const pi = fakePi();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), pi);
      await settle();
      for (let i = 0; i < 40; i++) {
        created[0].emit({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "Read", args: { path: `f${i}` } });
        created[0].emit({
          type: "tool_execution_end", toolCallId: `t${i}`, toolName: "Read", result: "o".repeat(500), isError: false,
        });
      }
      const big = "A".repeat(300) + "Z".repeat(300);
      created[0].finish({ stopReason: "stop", content: [{ type: "text", text: big }] });
      const res: any = await run;

      expect(res.details.status).toBe("completed");
      expect(res.content[0].text.startsWith("A".repeat(50))).toBe(true);
      expect(res.content[0].text.endsWith("Z".repeat(50))).toBe(true);
      expect(res.content[0].text).toContain("[… 500 chars truncated …]");
      expect(JSON.stringify(res.details.entries).length).toBeLessThanOrEqual(2_000);
      expect(res.details.entriesOmitted).toBeGreaterThan(0);
      expect(res.details.entryCount).toBe(41);
      expect(onUpdate.mock.calls.at(-1)![0].details.entriesOmitted).toBe(res.details.entriesOmitted);

      const completed = pi.events.emit.mock.calls.find((c: any[]) => c[0] === "subagents:completed")[1];
      expect(completed.result).toBe(big);
      expect(completed.details.entries).toHaveLength(41);
      expect(completed.details.entriesOmitted).toBeUndefined();
    });
  });

  // ── Per-step entry stream (change: stream-subagent-entries-per-step) ──

  describe("per-step entry stream", () => {
    /** Fake pi whose bus records every emission per channel. */
    function recordingPi() {
      const emitted: Array<{ channel: string; data: any }> = [];
      const pi: any = { events: { emit: (channel: string, data: any) => emitted.push({ channel, data }) } };
      const on = (channel: string) => emitted.filter((e) => e.channel === channel).map((e) => e.data);
      return { pi, emitted, on };
    }
    const textEnd = (content: string) => ({
      type: "message_update",
      assistantMessageEvent: { type: "text_end", content },
    });
    const thinkingEnd = (content: string) => ({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", content },
    });
    const toolStep = (h: { emit: (e: any) => void }, id: string) => {
      h.emit({ type: "tool_execution_start", toolCallId: id, toolName: "Read", args: { path: id } });
      h.emit({ type: "tool_execution_end", toolCallId: id, toolName: "Read", result: { ok: id }, isError: false });
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("announces each step once, in order, matching the final timeline", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi, "call-42");
      await settle();
      const h = created[0];
      toolStep(h, "t1");
      h.emit(thinkingEnd("hmm"));
      h.emit(textEnd("hello"));
      // Streaming already delivered both blocks → no backfill duplicates.
      h.emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "hello" }] },
      });
      toolStep(h, "t2");
      // Provider without streaming end events → backfilled from message_end.
      h.emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "bf-think" }, { type: "text", text: "bf-text" }] },
      });
      h.finish();
      const res: any = await run;

      const steps = on("subagents:entry");
      expect(steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(steps.map((s) => s.entry.kind)).toEqual(["tool", "thinking", "text", "tool", "thinking", "text"]);
      expect(res.details.entries).toHaveLength(steps.length);
      for (const s of steps) {
        expect(s.agentId).toBe(res.details.agentId);
        expect(s.toolCallId).toBe("call-42");
        expect(s.entry).toEqual(res.details.entries[s.index]);
      }
      expect(steps[0].entry).toMatchObject({ kind: "tool", input: { path: "t1" } });
    });

    it("defaults toolCallId to an empty string when unknown", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(textEnd("x"));
      created[0].finish();
      await run;
      expect(on("subagents:entry")[0].toolCallId).toBe("");
    });

    it("the Agent tool passes its tool call id through", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const tools: any[] = [];
      pi.registerTool = (t: any) => tools.push(t);
      pi.on = () => {};
      activate(pi);
      const run = tools[0].execute("call-xyz", args("p"), undefined, undefined, fakeCtx());
      await settle();
      created[0].emit(textEnd("x"));
      created[0].finish();
      await run;
      expect(on("subagents:entry")[0].toolCallId).toBe("call-xyz");
    });

    it("progress updates omit the step list and carry entryCount; everything else keeps it", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const onUpdate = vi.fn();
      const run = runAgentTool(tmpCwd, args("p"), undefined, onUpdate, fakeCtx(), pi);
      await settle();
      advance();
      toolStep(created[0], "t1");
      advance();
      created[0].emit(textEnd("a"));
      advance();
      created[0].emit(textEnd("b"));
      created[0].finish();
      const res: any = await run;

      const started = on("subagents:started");
      // First frame is the initial announcement (full); the rest are progress.
      expect(started[0].details.entries).toEqual([]);
      expect(started[0].details.entryCount).toBe(0);
      const progress = started.slice(1);
      expect(progress.length).toBeGreaterThanOrEqual(3);
      for (const f of progress) {
        expect("entries" in f.details).toBe(false);
        expect(typeof f.details.entryCount).toBe("number");
      }
      expect(progress.at(-1).details.entryCount).toBe(3);

      expect(on("subagents:created")[0].details.entries).toEqual([]);
      const completed = on("subagents:completed")[0];
      expect(completed.details.entries).toHaveLength(3);
      expect(completed.details.entryCount).toBe(3);
      expect(res.details.entries).toHaveLength(3);
      expect(res.details.entryCount).toBe(3);
      for (const [u] of onUpdate.mock.calls) {
        expect(Array.isArray(u.details.entries)).toBe(true);
        expect(u.details.entryCount).toBe(u.details.entries.length);
      }
    });

    it("failure and abort keep the full step list and entryCount", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const r1: Promise<any> = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(textEnd("a"));
      created[0].fail(new Error("boom"));
      const res1 = await r1;
      expect(res1.details.entries).toHaveLength(1);
      expect(res1.details.entryCount).toBe(1);

      const ac = new AbortController();
      const r2: Promise<any> = runAgentTool(tmpCwd, args("p"), ac.signal, undefined, fakeCtx(), pi);
      await settle();
      created[1].emit(textEnd("b"));
      created[1].emit(textEnd("c"));
      ac.abort();
      created[1].finish();
      const res2 = await r2;
      expect(res2.details.entries).toHaveLength(2);
      expect(res2.details.entryCount).toBe(2);

      const failed = on("subagents:failed");
      expect(failed.map((f) => f.details.entries.length)).toEqual([1, 2]);
      expect(failed.map((f) => f.details.entryCount)).toEqual([1, 2]);
    });

    it("announces every step of a 100-step burst while progress stays throttled", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      const before = on("subagents:started").length;
      for (let i = 0; i < 100; i++) created[0].emit(textEnd(`s${i}`));
      expect(on("subagents:entry")).toHaveLength(100);
      expect(on("subagents:entry").map((s) => s.index)).toEqual([...Array(100).keys()]);
      // Date is frozen → one leading progress emit, the rest coalesced.
      expect(on("subagents:started").length - before).toBeLessThanOrEqual(1);
      created[0].finish();
      await run;
    });

    // \u2500\u2500 Block delta stream (change: emit-subagent-block-deltas) \u2500\u2500

    /** Bus order as compact tags: `d<blockId>[F]` for pieces, `e<kind>[#blockId]` for entries. */
    const order = (emitted: Array<{ channel: string; data: any }>) =>
      emitted
        .filter((e) => e.channel === "subagents:delta" || e.channel === "subagents:entry")
        .map((e) =>
          e.channel === "subagents:delta"
            ? `d${e.data.blockId}${e.data.final ? "F" : ""}`
            : `e${e.data.entry.kind}${"blockId" in e.data ? `#${e.data.blockId}` : ""}`,
        );
    const blockText = (deltas: any[], id: number) =>
      deltas.filter((d) => d.blockId === id).map((d) => d.text).join("");

    it("streams block pieces, closes each with one final piece before its entry, links blockId", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, emitted, on } = recordingPi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi, "call-7");
      await settle();
      const h = created[0];
      h.emit(mu("thinking_start"));
      h.emit(mu("thinking_delta", "Let "));
      h.emit(mu("thinking_delta", "me check"));
      h.emit(thinkingEnd("Let me check"));
      h.emit(mu("text_start"));
      h.emit(mu("text_delta", "Done."));
      h.emit(textEnd("Done."));
      h.emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "Let me check" }, { type: "text", text: "Done." }] },
      });
      toolStep(h, "t1");
      h.finish();
      await run;

      expect(order(emitted)).toEqual(["d0F", "ethinking#0", "d1F", "etext#1", "etool"]);
      const deltas = on("subagents:delta");
      expect(deltas[0]).toMatchObject({ v: 1, toolCallId: "call-7", blockId: 0, kind: "thinking", offset: 0 });
      expect(deltas[1]).toMatchObject({ blockId: 1, kind: "text", offset: 0 });
      const steps = on("subagents:entry");
      expect(steps[0].entry.text).toBe(blockText(deltas, 0));
      expect(steps[1].entry.text).toBe(blockText(deltas, 1));
      expect("blockId" in steps[2]).toBe(false);
    });

    it("closes a block with no end event before the backfilled entry, which carries no blockId", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, emitted, on } = recordingPi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      const h = created[0];
      h.emit(mu("text_delta", "bf-"));
      h.emit(mu("text_delta", "text"));
      h.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "bf-text" }] } });
      h.finish();
      await run;
      expect(order(emitted)).toEqual(["d0F", "etext"]);
      expect(blockText(on("subagents:delta"), 0)).toBe("bf-text");
    });

    it("abort and failure flush pending text as a final piece before subagents:failed", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, emitted } = recordingPi();
      const ac = new AbortController();
      const r1 = runAgentTool(tmpCwd, args("p"), ac.signal, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(mu("thinking_start"));
      created[0].emit(mu("thinking_delta", "half"));
      ac.abort();
      created[0].finish();
      await r1;
      const r2 = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[1].emit(mu("text_delta", "partial"));
      created[1].fail(new Error("boom"));
      await r2;

      const tags = emitted
        .filter((e) => e.channel === "subagents:delta" || e.channel === "subagents:failed")
        .map((e) => (e.channel === "subagents:failed" ? "failed" : `${e.data.text}${e.data.final ? "F" : ""}`));
      expect(tags).toEqual(["halfF", "failed", "partialF", "failed"]);
    });

    it("keeps progress ticks thin and liveTail bounded while deltas stream", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const { pi, on } = recordingPi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(mu("thinking_start"));
      for (let i = 0; i < 20; i++) {
        advance();
        created[0].emit(mu("thinking_delta", "z".repeat(50)));
      }
      const ticks = on("subagents:started").slice(1);
      expect(ticks.length).toBeGreaterThan(0);
      for (const t of ticks) {
        expect("entries" in t.details).toBe(false);
        expect(t.details.liveTail.text.length).toBeLessThanOrEqual(280);
      }
      created[0].finish();
      await run;
      expect(blockText(on("subagents:delta"), 0)).toBe("z".repeat(1000));
    });
  });

  // ── record-subagent-usage ──
  describe("parent usage accounting", () => {
    const U = (n: number) => ({
      input: n,
      output: 1,
      cacheRead: 2,
      cacheWrite: 3,
      totalTokens: n + 6,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 * n },
    });
    const billed = (n: number, extra: Record<string, unknown> = {}) => ({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "prov",
        model: `model-${n}`,
        usage: U(n),
        stopReason: "toolUse",
        content: [{ type: "text", text: `turn ${n}` }],
        ...extra,
      },
    });
    const done = { stopReason: "stop", content: [{ type: "text", text: "done" }] };

    function usagePi(appendUsage: any = vi.fn()) {
      return { events: { emit: vi.fn() }, appendUsage } as any;
    }

    afterEach(() => {
      (SessionManager.inMemory as any).mockReset();
    });

    it("records each billed child assistant message in the parent", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = usagePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit({ type: "message_end", message: { role: "user", usage: U(9) } });
      created[0].emit(billed(1));
      created[0].emit(billed(2));
      created[0].finish(done); // no usage → not recorded
      const res: any = await run;
      expect(res.details.status).toBe("completed");
      const note = `t ${res.details.agentId}`;
      expect(pi.appendUsage.mock.calls.map((c: any[]) => c[0])).toEqual([
        { kind: "subagent", provider: "prov", model: "model-1", usage: U(1), note },
        { kind: "subagent", provider: "prov", model: "model-2", usage: U(2), note },
      ]);
    });

    it("records billed turns of a run that fails afterwards", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = usagePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(billed(1));
      created[0].finish({ stopReason: "error", errorMessage: "boom", content: [] });
      const res: any = await run;
      expect(res.details.status).toBe("error");
      expect(pi.appendUsage).toHaveBeenCalledTimes(1);
      expect(pi.appendUsage.mock.calls[0][0].usage).toEqual(U(1));
    });

    it("records billed turns of a run aborted by the parent", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = usagePi();
      const ac = new AbortController();
      const run = runAgentTool(tmpCwd, args("p"), ac.signal, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(billed(1));
      ac.abort();
      created[0].finish();
      const res: any = await run;
      expect(res.details.status).toBe("aborted");
      expect(pi.appendUsage.mock.calls.map((c: any[]) => c[0].model)).toEqual(["model-1"]);
    });

    it("records billed turns of a cancelled background run", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = usagePi();
      const controls = createAgentControlRegistry();
      let agentId = "";
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi, "call-1", controls, {
        background: true,
        onAgentId: (id) => (agentId = id),
      });
      await settle();
      created[0].emit(billed(1));
      controls.stop(agentId, "cancel" as any);
      created[0].finish();
      const res: any = await run;
      expect(res.details.status).not.toBe("completed");
      expect(pi.appendUsage).toHaveBeenCalledTimes(1);
    });

    it("forwards child usage entries and compaction usage once at run end", async () => {
      writeConfig({ maxConcurrent: 0 });
      const entries: any[] = [
        { type: "message", id: "m1" },
        { type: "usage", id: "u1", kind: "cache_warm", provider: "pp", model: "mm", usage: U(5), note: "warm" },
        { type: "compaction", id: "c1", summary: "s", usage: U(7) },
        { type: "compaction", id: "c2", summary: "s" },
      ];
      (SessionManager.inMemory as any).mockReturnValue({ getEntries: () => entries });
      const created = installSessions();
      const pi = usagePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].session.model = { provider: "cp", id: "cm" };
      created[0].finish(done);
      const res: any = await run;
      const id = res.details.agentId;
      expect(pi.appendUsage.mock.calls.map((c: any[]) => c[0])).toEqual([
        { kind: "subagent", provider: "pp", model: "mm", usage: U(5), note: `t ${id} cache_warm: warm` },
        { kind: "subagent", provider: "cp", model: "cm", usage: U(7), note: `t ${id} compaction` },
      ]);
    });

    it("a continued background run forwards only entries added since the last run", async () => {
      writeConfig({ maxConcurrent: 0 });
      const entries: any[] = [{ type: "usage", id: "u1", kind: "k", provider: "pp", model: "mm", usage: U(1) }];
      (SessionManager.inMemory as any).mockReturnValue({ getEntries: () => entries });
      const created = installSessions();
      const pi = usagePi();
      let handle: any;
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi, "call-1", undefined, {
        background: true,
        keepAlive: () => true,
        onIdle: (_r, h) => (handle = h),
      });
      await settle();
      created[0].finish(done);
      await settle();
      expect(handle).toBeDefined();
      expect(pi.appendUsage).toHaveBeenCalledTimes(1);
      entries.push({ type: "usage", id: "u2", kind: "k", provider: "pp", model: "mm", usage: U(2) });
      handle.continueWith("next");
      await settle();
      created[0].finish(done);
      await settle();
      handle.dispose("cancel");
      await run;
      expect(pi.appendUsage.mock.calls.map((c: any[]) => c[0].usage)).toEqual([U(1), U(2)]);
    });

    it("a host without appendUsage runs unchanged", async () => {
      writeConfig({ maxConcurrent: 0 });
      const created = installSessions();
      const pi = fakePi();
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].emit(billed(1));
      created[0].finish(done);
      const res: any = await run;
      expect(res.details.status).toBe("completed");
      expect(res.content[0].text).toBe("done");
    });

    it("a throwing appendUsage never changes the result", async () => {
      writeConfig({ maxConcurrent: 0 });
      (SessionManager.inMemory as any).mockReturnValue({
        getEntries: () => [{ type: "compaction", id: "c1", usage: U(1) }],
      });
      const created = installSessions();
      const pi = usagePi(
        vi.fn(() => {
          throw new Error("disk full");
        }),
      );
      const run = runAgentTool(tmpCwd, args("p"), undefined, undefined, fakeCtx(), pi);
      await settle();
      created[0].session.model = { provider: "cp", id: "cm" };
      created[0].emit(billed(1));
      created[0].finish(done);
      const res: any = await run;
      expect(res.details.status).toBe("completed");
      expect(res.content[0].text).toBe("done");
      expect(pi.appendUsage).toHaveBeenCalled();
    });
  });
});
