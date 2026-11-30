/**
 * AgentControl: unified `wait`, live progress, progress lines on returns.
 * See change: agent-control-unified-wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAgentControlTool } from "../agent-control.js";
import { askLineOf, progressLine, progressStatusOf, statusOf } from "../background-tools.js";
import { createBackgroundRegistry } from "../background.js";
import { createOrchestrator } from "../orchestration.js";

function setup() {
  const emitted: Array<{ channel: string; data: any }> = [];
  const pi: any = {
    events: { emit: (channel: string, data: any) => emitted.push({ channel, data }) },
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
  const registry = createBackgroundRegistry();
  const orch = createOrchestrator({ pi, registry, idleTtlSec: () => 600, maxIdle: () => 4, notifyParent: () => false });
  const tool = makeAgentControlTool({ pi, registry, orchestrator: orch, stopAgent: () => true });
  const run = (params: Record<string, unknown>, onUpdate?: (u: any) => void, signal?: AbortSignal) =>
    tool.execute("call", params, signal, onUpdate as any, {} as any);
  const live = (tokens = "1.2k", turnCount = 3, cwd?: string) => {
    const r = registry.create({
      agentId: `a${Math.random()}`,
      subagentType: "worker",
      description: "do it",
      ...(cwd ? { cwd } : {}),
    });
    registry.markRunning(r);
    registry.sink(r)({ details: { status: "running", tokens, turnCount, activity: "reading" } as any });
    return r;
  };
  const of = (ch: string) => emitted.filter((e) => e.channel === ch).map((e) => e.data);
  return { registry, orch, run, live, of };
}

const text = (res: { content: Array<{ type: string; text?: string }> }) => res.content.map((c) => c.text ?? "").join("\n");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("progressLine", () => {
  it("shows id, status, run, turn, activity, tokens, cwd and the last text tail while running", () => {
    const { registry, live } = setup();
    const r = live("1.2k", 3, "/repo/wt");
    registry.appendEntry(r, { kind: "text", text: `start ${"y".repeat(400)}\n  the   end`, ts: 1 });
    const line = progressLine(r);
    expect(line).toMatch(new RegExp(`^${r.id}: running`));
    expect(line).toContain("run 1");
    expect(line).toContain("turn 3");
    expect(line).toContain("▸ reading");
    expect(line).toContain("1.2k tokens");
    expect(line).toContain("cwd /repo/wt");
    expect(line).toContain("y the end");
    expect(line).not.toContain("start");
    const tail = /“(.*)”/.exec(line)![1]!;
    expect(tail.length).toBeLessThanOrEqual(200);
  });

  it("omits the last text once finished", () => {
    const { registry, orch, live } = setup();
    const r = live();
    registry.appendEntry(r, { kind: "text", text: "thinking aloud", ts: 1 });
    orch.runEnded(r, { content: [{ type: "text", text: "done" }], details: { status: "completed" } });
    expect(progressLine(r)).not.toContain("thinking aloud");
  });

  it("shows the short ask form while asking", () => {
    const { orch, live } = setup();
    const r = live();
    const { questionId } = orch.ask(r, "JWT?");
    expect(progressLine(r)).toContain(`asking ${questionId}`);
  });
});

describe("progressStatusOf", () => {
  const stoppedEnd = {
    content: [{ type: "text" as const, text: "R".repeat(800) }],
    details: { status: "stopped", stopReason: "running", stoppedBy: "tool", error: "boom" } as any,
  };

  it("A1: equals statusOf for a running child", () => {
    const { live } = setup();
    const r = live("1.2k", 3);
    const e = progressStatusOf(r);
    expect(e).toEqual(statusOf(r));
    expect(e).toMatchObject({ id: r.id, status: "running", run: 1, turns: 3, activity: "reading", tokens: "1.2k" });
  });

  it("A2/A3: drops result and error, keeps durationMs, stopReason, stoppedBy", () => {
    const { live, orch } = setup();
    const r = live();
    orch.runEnded(r, stoppedEnd);
    const full = statusOf(r);
    expect(full.result).toBeDefined();
    expect(full.error).toBe("boom");
    const e = progressStatusOf(r);
    expect("result" in e).toBe(false);
    expect("error" in e).toBe(false);
    expect(typeof e.durationMs).toBe("number");
    expect(e.stopReason).toBe(full.stopReason);
    expect(e.stoppedBy).toBe(full.stoppedBy);
    expect(e.stoppedBy).toBe("tool");
  });

  it("A4: asking equals the ask form of the progress line at the same now", () => {
    const { live, orch } = setup();
    const r = live();
    orch.ask(r, "JWT?");
    const now = Date.now() + 7_000;
    const e = progressStatusOf(r, now);
    expect(e.asking).toBe(askLineOf(r, now));
    expect(e.asking).toContain("(7s)");
    expect(progressLine(r, now)).toContain(e.asking!);
  });

  it("A5: never carries undefined values", () => {
    const { live, orch } = setup();
    const a = live();
    const b = live();
    orch.runEnded(b, stoppedEnd);
    for (const r of [a, b]) expect(Object.values(progressStatusOf(r))).not.toContain(undefined);
  });

  it("A6: queued child shows its position and no activity", () => {
    const { registry } = setup();
    const r = registry.create({ agentId: "q", subagentType: "worker", description: "wait" });
    registry.sink(r)({ details: { status: "queued", queuePosition: 2, activity: "x" } as any });
    const e = progressStatusOf(r);
    expect(e.status).toBe("queued");
    expect(e.queuePosition).toBe(2);
    expect("activity" in e).toBe(false);
  });
});

describe("AgentControl surface", () => {
  it("unknown action lists the six actions", async () => {
    const { run } = setup();
    const res = await run({ action: "explode" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("wait, list, messages, cancel, reply, steer");
  });

  it("former status action errors with the migration hint", async () => {
    const { run } = setup();
    const res = await run({ action: "status", ids: ["bg-a"] });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/until: "none"/);
  });
});

describe("AgentControl wait", () => {
  it("returns at once when nothing can be waited for", async () => {
    const { run } = setup();
    const res = await run({ action: "wait", timeout_s: 3000 });
    expect(text(res)).toMatch(/nothing to wait for/i);
  });

  it("unknown ids are reported not_found at once", async () => {
    const { run, live } = setup();
    live();
    const res = await run({ action: "wait", ids: ["bg-nope"] });
    expect(text(res)).toContain("bg-nope: not_found");
  });

  it("snapshot shows the progress line and an explicit id's stored result even when read", async () => {
    const { run, live, orch, registry } = setup();
    const r = live();
    expect(text(await run({ action: "wait", ids: [r.id], until: "none" }))).toMatch(/running.*1\.2k tokens/);
    orch.runEnded(r, { content: [{ type: "text", text: "the full result" }], details: { status: "completed" } });
    registry.markRead(r);
    expect(text(await run({ action: "wait", ids: [r.id], until: "none" }))).toContain("the full result");
  });

  it("returns per-child blocks with the full result and consumes it (via wait)", async () => {
    const { run, live, orch, of } = setup();
    const r = live();
    orch.runEnded(r, { content: [{ type: "text", text: "R".repeat(800) }], details: { status: "completed" } });
    const out = text(await run({ action: "wait" }));
    expect(out).toContain(`${r.id}: completed`);
    expect(out).toContain("R".repeat(800));
    expect(of("subagents:result_read")).toEqual([{ id: r.id, agentId: r.agentId, via: "wait" }]);
    expect(orch.pending()).toEqual([]);
  });

  it("a pending question returns its full reply form", async () => {
    const { run, live, orch } = setup();
    const r = live();
    const { questionId } = orch.ask(r, "JWT or cookie?");
    const out = text(await run({ action: "wait" }));
    expect(out).toContain(`${r.id} is BLOCKED until you answer`);
    expect(out).toContain(`question_id: "${questionId}"`);
  });

  it("clamps timeout_s to 600 and says so", async () => {
    const { run, live } = setup();
    live();
    const p = run({ action: "wait", timeout_s: 3000 });
    vi.advanceTimersByTime(600_000);
    const out = text(await p);
    expect(out).toMatch(/timeout_s clamped to 600/);
    expect(out).toMatch(/no news within 600s/);
  });

  it("streams per-child progress immediately and on change, throttled to ~1/s", async () => {
    const { run, live, registry } = setup();
    const r = live();
    const updates: string[] = [];
    const ac = new AbortController();
    const details: any[] = [];
    const p = run(
      { action: "wait", timeout_s: 60 },
      (u) => {
        updates.push(text(u));
        details.push(u.details);
      },
      ac.signal,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatch(new RegExp(`${r.id}: running.*turn 3.*reading.*1\\.2k tokens`));
    for (let i = 4; i < 24; i++) {
      registry.sink(r)({ details: { status: "running", tokens: "2.0k", turnCount: i, activity: "writing" } as any });
    }
    expect(updates.length).toBeLessThanOrEqual(2);
    vi.advanceTimersByTime(1000);
    expect(details.at(-1).agents.map((a: any) => a.id)).toEqual([r.id]);
    expect(updates.at(-1)).toMatch(/turn 23.*writing.*2\.0k tokens/);
    expect(updates.length).toBeLessThanOrEqual(3);
    ac.abort();
    await p;
    const n = updates.length;
    registry.sink(r)({ details: { status: "running", tokens: "3.0k", turnCount: 30 } as any });
    vi.advanceTimersByTime(2000);
    expect(updates).toHaveLength(n); // no updates after the wait ended
  });
});

describe("AgentControl wait progress roster (details.agents)", () => {
  // Collect frames from a blocking wait; `stop()` aborts it and resolves the result.
  const watch = (run: ReturnType<typeof setup>["run"], params: Record<string, unknown>) => {
    const frames: Array<{ text: string; d: any }> = [];
    const ac = new AbortController();
    const p = run({ action: "wait", timeout_s: 60, ...params }, (u) => frames.push({ text: text(u), d: u.details }), ac.signal);
    return { frames, p, stop: () => (ac.abort(), p) };
  };
  const ids = (d: any) => d.agents.map((a: any) => a.id);
  const stoppedEnd = {
    content: [{ type: "text" as const, text: "R".repeat(800) }],
    details: { status: "stopped", stopReason: "running", stoppedBy: "tool", error: "boom" } as any,
  };

  it("B1/B3: first frame mirrors the progress line; agents align with progress", async () => {
    const { run, live } = setup();
    const r = live("1.2k", 3);
    const w = watch(run, {});
    expect(w.frames).toHaveLength(1);
    const d = w.frames[0]!.d;
    expect(d.agents).toHaveLength(1);
    expect(d.agents[0]).toMatchObject({ id: r.id, status: "running", run: 1, turns: 3, activity: "reading", tokens: "1.2k" });
    expect(d.progress).toEqual([r.id]);
    expect(ids(d)).toEqual(d.progress);
    expect(d.counts).toBeDefined();
    await w.stop();
  });

  it("B2: later frames follow changes; earlier frames are snapshots", async () => {
    const { run, live, registry } = setup();
    const r = live("1.2k", 3);
    const w = watch(run, {});
    registry.sink(r)({ details: { status: "running", tokens: "2.0k", turnCount: 4 } as any });
    vi.advanceTimersByTime(1000);
    expect(w.frames.at(-1)!.d.agents[0].turns).toBe(4);
    expect(w.frames[0]!.d.agents[0].turns).toBe(3);
    for (const f of w.frames) expect(ids(f.d)).toEqual(f.d.progress);
    await w.stop();
  });

  it("B4: a finished child carries no result or error, keeps stop fields", async () => {
    const { run, live, orch } = setup();
    const a = live();
    const b = live();
    orch.runEnded(a, stoppedEnd);
    const w = watch(run, { ids: [a.id, b.id], until: "all" });
    const [ea, eb] = w.frames[0]!.d.agents;
    expect(ea.id).toBe(a.id);
    expect("result" in ea).toBe(false);
    expect("error" in ea).toBe(false);
    expect(ea).toMatchObject({ stopReason: "running", stoppedBy: "tool" });
    expect(typeof ea.durationMs).toBe("number");
    expect(eb).toMatchObject({ id: b.id, status: "running" });
    await w.stop();
  });

  it("B5: asking equals the ask form in the same frame's text", async () => {
    const { run, live, orch } = setup();
    const a = live();
    live(); // keeps the wait blocking after the question is read
    orch.ask(a, "JWT?");
    const w = watch(run, { ids: [a.id], until: "none" });
    const f = w.frames[0]!;
    const e = f.d.agents.find((x: any) => x.id === a.id);
    expect(e.asking).toMatch(/asking/);
    expect(f.text).toContain(e.asking);
    await w.p;
  });

  it("B6: unknown ids are not in the roster", async () => {
    const { run, live } = setup();
    const a = live();
    const w = watch(run, { ids: [a.id, "bg-nope"], until: "all" });
    expect(w.frames[0]!.d.progress).toEqual([a.id]);
    expect(ids(w.frames[0]!.d)).toEqual([a.id]);
    await w.stop();
  });

  it("B7: duplicate ids are covered once", async () => {
    const { run, live } = setup();
    const a = live();
    const w = watch(run, { ids: [a.id, a.id] });
    const f = w.frames[0]!;
    expect(f.d.progress).toEqual([a.id]);
    expect(ids(f.d)).toEqual([a.id]);
    expect(f.text.split("\n").filter((l) => l.startsWith(`${a.id}:`))).toHaveLength(1);
    await w.stop();
  });

  it("B8: a child leaves the default roster once it stops being live", async () => {
    const { run, live, orch } = setup();
    const a = live();
    const b = live();
    const w = watch(run, { until: "all" });
    expect(ids(w.frames[0]!.d)).toEqual([a.id, b.id]);
    orch.runEnded(a, { content: [{ type: "text", text: "done" }], details: { status: "completed" } });
    vi.advanceTimersByTime(1000);
    expect(ids(w.frames.at(-1)!.d)).toEqual([b.id]);
    await w.stop();
  });

  it("B9: managed children are never in the roster; explicit managed ids are refused", async () => {
    const { run, live, registry } = setup();
    const m = registry.create({
      agentId: "m",
      subagentType: "worker",
      description: "managed",
      managed: { owner: "lead", keepAlive: true },
    });
    registry.markRunning(m);
    const a = live();
    const w = watch(run, {});
    expect(ids(w.frames[0]!.d)).toEqual([a.id]);
    await w.stop();
    const frames: unknown[] = [];
    const res = await run({ action: "wait", ids: [m.id] }, (u) => frames.push(u));
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain("managed_child");
    expect(frames).toHaveLength(0);
  });

  it("B10: nothing live gives an empty roster and 'Waiting…'", async () => {
    const { run, live, orch } = setup();
    const a = live();
    orch.runEnded(a, { content: [{ type: "text", text: "done" }], details: { status: "completed" } });
    const w = watch(run, {});
    expect(w.frames[0]!.d.agents).toEqual([]);
    expect(w.frames[0]!.text).toBe("Waiting…");
    await w.p;
  });

  it("C3: wait without onUpdate resolves normally", async () => {
    const { run, live, orch } = setup();
    const a = live();
    orch.runEnded(a, { content: [{ type: "text", text: "done" }], details: { status: "completed" } });
    const res = await run({ action: "wait" });
    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain("done");
  });
});

describe("AgentControl steer / reply / cancel carry progress lines", () => {
  it("cancel", async () => {
    const { run, live } = setup();
    const r = live();
    const out = text(await run({ action: "cancel", ids: [r.id] }));
    expect(out).toContain(`${r.id}: stopped`);
    expect(out).toMatch(/1\.2k tokens/);
  });

  it("steer", async () => {
    const { run, live } = setup();
    const r = live();
    expect(text(await run({ action: "steer", id: r.id, message: "go" }))).toMatch(/1\.2k tokens/);
  });

  it("reply", async () => {
    const { run, live, orch } = setup();
    const r = live();
    const { questionId, answer } = orch.ask(r, "which?");
    expect(text(await run({ action: "reply", id: r.id, question_id: questionId, answer: "a" }))).toMatch(/1\.2k tokens/);
    await answer;
  });
});
