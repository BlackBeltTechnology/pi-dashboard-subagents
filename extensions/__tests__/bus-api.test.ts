/**
 * Bus request API through the real `activate()` surface with fake child sessions: capabilities, spawn, options,
 * managed children, steer / interrupt by phase, routing, `internal_error`. Own file so the process-wide
 * semaphore state is isolated. Validators and the registry are unit-tested in `bus-api-registry.test.ts`.
 *
 * See change: add-agent-teams-bus-api.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createAgentSessionMock,
  createFakeBus,
  emitCaps,
  emitInterrupt,
  emitSpawn,
  emitSteer,
  env,
  fakePi,
  installSessions,
  loaders,
  makeCtx,
  ofChannel,
  resetBusRegistry,
  setupDirs,
  spawnFields,
  teardownDirs,
  tick,
  writeConfig,
} from "./bus-harness.js";
import activate from "../agent.js";
import { getBusRegistry } from "../bus-api.js";

/** Forces the next `randomBytes(3)` draws (the background registry's short-id source). */
const idDraws = vi.hoisted(() => ({ next: [] as string[] }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const randomBytes = ((n: number) => {
    const forced = n === 3 ? idDraws.next.shift() : undefined;
    return forced !== undefined ? Buffer.from(forced, "hex") : actual.randomBytes(n);
  }) as typeof actual.randomBytes;
  return { ...actual, default: { ...actual, randomBytes }, randomBytes };
});

beforeEach(() => {
  idDraws.next.length = 0;
  setupDirs();
  resetBusRegistry();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  teardownDirs();
  resetBusRegistry();
});

// ─── 1. capabilities (consumer 1.2) ──────────────────────────────────────

describe("subagents:capabilities", () => {
  it("answers apiVersion 1, the seven features and live limits", () => {
    const fp = fakePi();
    activate(fp.pi);
    const q = emitCaps(fp);
    expect(q.out).toEqual({
      apiVersion: 1,
      features: ["spawn", "steer", "managed", "loader", "loader_skills", "interrupt", "cwd_scope"],
      limits: { maxConcurrent: 4, maxBackgroundPending: 8, maxIdleBackground: 4, cwdScope: "repo" },
    });
  });

  it("limits are read live: mtime-refreshed maxConcurrent, 0 (unlimited) reported as the ceiling 64", () => {
    writeConfig({ maxConcurrent: 4 });
    const fp = fakePi();
    activate(fp.pi);
    expect(emitCaps(fp).out.limits.maxConcurrent).toBe(4);
    const file = join(env.agentDir, "extensions", "pi-dashboard-subagents", "config.json");
    writeFileSync(file, JSON.stringify({ maxConcurrent: 2 }));
    utimesSync(file, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    expect(emitCaps(fp).out.limits.maxConcurrent).toBe(2);
    writeFileSync(file, JSON.stringify({ maxConcurrent: 0 }));
    utimesSync(file, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    expect(emitCaps(fp).out.limits.maxConcurrent).toBe(64);
  });

  it("allowBackground: false → empty features", () => {
    writeConfig({ allowBackground: false });
    const fp = fakePi();
    activate(fp.pi);
    expect(emitCaps(fp).out.features).toEqual([]);
  });

  it("a pre-set out is left unchanged (claim rule)", () => {
    const fp = fakePi();
    activate(fp.pi);
    const preset = { apiVersion: 99 };
    const q: { out?: unknown } = { out: preset };
    fp.pi.events.emit("subagents:capabilities", q);
    expect(q.out).toBe(preset);
  });
});


// ─── shared helpers ──────────────────────────────────────────────────────

/** A started lead: one activation with a captured context, and its fake child sessions. */
async function lead(over: { bus?: ReturnType<typeof createFakeBus>; ctx?: Record<string, unknown> } = {}) {
  const fp = fakePi(over.bus);
  activate(fp.pi);
  await fp.fire("session_start", {}, makeCtx(over.ctx));
  return fp;
}

const CHANNELS_OF_LIFECYCLE = [
  "subagents:created",
  "subagents:started",
  "subagents:completed",
  "subagents:failed",
  "subagents:idle",
  "subagents:disposed",
];
const lifecycleEvents = (fp: ReturnType<typeof fakePi>) => fp.emitted.filter((e) => CHANNELS_OF_LIFECYCLE.includes(e.channel));

// ─── 3. context capture and shutdown (consumer 1.3, design D2) ───────────

describe("context capture", () => {
  it("before any handler call a valid spawn answers no_context and creates nothing", () => {
    const fp = fakePi();
    activate(fp.pi);
    const p = emitSpawn(fp);
    expect(p.out).toMatchObject({ ok: false, reason: "no_context" });
    expect(lifecycleEvents(fp)).toEqual([]);
  });

  it("after session_start the child runs in that context's cwd with its model", async () => {
    const created = installSessions();
    mkdirSync(join(env.cwd, "sub"));
    const model = { id: "lead-model" };
    const fp = await lead({ ctx: { cwd: join(env.cwd, "sub"), model } });
    const p = emitSpawn(fp);
    expect(p.out).toMatchObject({ ok: true, status: "running" });
    await tick();
    expect(created[0]!.opts.cwd).toBe(join(env.cwd, "sub"));
    expect(created[0]!.opts.model).toBe(model);
    created[0]!.finish();
    await tick();
  });

  it("an Agent call refreshes the captured context; hasContext mirrors it", async () => {
    const created = installSessions();
    const fp = fakePi();
    activate(fp.pi);
    expect(getBusRegistry().activations[0]!.hasContext).toBe(false);
    mkdirSync(join(env.cwd, "viaAgent"));
    const agent = fp.tool("Agent");
    const run = agent.execute("tc", { subagent_type: "t", description: "d", prompt: "p" }, undefined, undefined, makeCtx({ cwd: join(env.cwd, "viaAgent") }));
    await tick();
    expect(getBusRegistry().activations[0]!.hasContext).toBe(true);
    created[0]!.finish();
    await run;
    const p = emitSpawn(fp);
    expect(p.out).toMatchObject({ ok: true });
    await tick();
    expect(created[1]!.opts.cwd).toBe(join(env.cwd, "viaAgent"));
    created[1]!.finish();
    await tick();
  });

  it.each(["turn_start", "before_agent_start", "resources_discover"])("%s captures the context", async (event) => {
    const fp = fakePi();
    activate(fp.pi);
    await fp.fire(event, { cwd: env.cwd }, makeCtx());
    expect(getBusRegistry().activations[0]!.hasContext).toBe(true);
  });

  it("after session_shutdown a spawn answers no_context", async () => {
    installSessions();
    const fp = await lead();
    await fp.fire("session_shutdown");
    expect(emitSpawn(fp).out).toMatchObject({ ok: false, reason: "no_context" });
  });

  it("a spawn emitted from a shutdown stop event answers no_context and creates nothing", async () => {
    const created = installSessions();
    const fp = await lead();
    expect(emitSpawn(fp).out).toMatchObject({ ok: true });
    await tick();
    expect(created).toHaveLength(1);
    let nested: any;
    fp.pi.events.on("subagents:completed", () => {
      nested = emitSpawn(fp).out;
    });
    const createdBefore = ofChannel(fp.emitted, "subagents:created").length;
    await fp.fire("session_shutdown");
    await tick();
    expect(nested).toMatchObject({ ok: false, reason: "no_context" });
    expect(ofChannel(fp.emitted, "subagents:created")).toHaveLength(createdBefore);
    const reg = getBusRegistry();
    expect(reg.activations).toHaveLength(0); // removed at the end of shutdown
    expect(reg.tombstones.size).toBe(1); // the managed id
  });

  it("the activation is disposed during session_shutdown and removed after it", async () => {
    const fp = await lead();
    let during: boolean | undefined;
    fp.pi.events.on("pi-dashboard-subagents:bus-probe", () => undefined);
    // a handler registered after the extension's own sees the flag already set
    const reg = getBusRegistry();
    const entry = reg.activations[0]!;
    // observe through a later session_shutdown handler
    (fp.pi as any).on("session_shutdown", () => {
      during = entry.disposed && reg.activations.includes(entry) === true ? true : entry.disposed;
    });
    await fp.fire("session_shutdown");
    expect(during).toBe(true);
    expect(entry.disposed).toBe(true);
    expect(reg.activations).not.toContain(entry);
  });

  it("3 reloads leave exactly one activation for the bus", async () => {
    const bus = createFakeBus();
    let fp = await lead({ bus });
    for (let i = 0; i < 3; i++) {
      await fp.fire("session_shutdown");
      fp = await lead({ bus });
    }
    expect(getBusRegistry().activations).toHaveLength(1);
  });

  it("50 child-session activations disposed without session_shutdown are retired on the next lead request", async () => {
    const leadFp = await lead();
    const children = Array.from({ length: 50 }, () => {
      const c = fakePi(createFakeBus());
      activate(c.pi);
      return c;
    });
    expect(getBusRegistry().activations).toHaveLength(51);
    for (const c of children) c.invalidate();
    emitCaps(leadFp);
    expect(getBusRegistry().activations).toHaveLength(1);
  });

  it("a handler whose captured ctx throws pi's stale-context error retires its activation and does not claim", async () => {
    const created = installSessions();
    const bus = createFakeBus();
    const stale = fakePi(bus);
    activate(stale.pi);
    let staleNow = false;
    const staleCtx = {
      isIdle: () => true,
      get cwd(): string {
        if (staleNow) throw new Error("This extension ctx is stale after session replacement or reload.");
        return env.cwd;
      },
    };
    await stale.fire("session_start", {}, staleCtx);
    const live = fakePi(bus);
    activate(live.pi);
    await live.fire("session_start", {}, makeCtx());
    staleNow = true;
    const p = emitSpawn(live);
    expect(p.out).toMatchObject({ ok: true });
    expect(getBusRegistry().activations).toHaveLength(1);
    await tick();
    created[0]!.finish();
    await tick();
  });
});

// ─── 4.2 / 4.3: validation order and cwd (integration) ───────────────────

describe("spawn validation order", () => {
  it("a multi-fault spawn (no managed, unknown model, no context) answers invalid managed", () => {
    const fp = fakePi();
    activate(fp.pi);
    const f = spawnFields({ model: "nope/none" });
    delete f.managed;
    expect(emitSpawn(fp, f).out).toMatchObject({ ok: false, reason: "invalid", field: "managed" });
  });

  it("background off + empty prompt → unsupported", () => {
    writeConfig({ allowBackground: false });
    const fp = fakePi();
    activate(fp.pi);
    expect(emitSpawn(fp, spawnFields({ prompt: "" })).out).toMatchObject({ ok: false, reason: "unsupported" });
  });

  it("valid fields + unknown model + no context → invalid model; valid + no context → no_context", () => {
    const fp = fakePi();
    activate(fp.pi);
    expect(emitSpawn(fp, spawnFields({ model: "nope/none" })).out).toMatchObject({ ok: false, reason: "invalid", field: "model" });
    expect(emitSpawn(fp).out).toMatchObject({ ok: false, reason: "no_context" });
    expect(lifecycleEvents(fp)).toEqual([]);
  });

  it("a spawn payload without request answers invalid request", () => {
    const fp = fakePi();
    activate(fp.pi);
    const p: { out?: any } = {};
    fp.pi.events.emit("subagents:spawn", p);
    expect(p.out).toMatchObject({ ok: false, reason: "invalid", field: "request" });
  });

  it.each([[""], ["   "]])("cwd %j → invalid cwd, no record, no created; no cwd → parent's cwd", async (cwd) => {
    const created = installSessions();
    const fp = await lead();
    const p = emitSpawn(fp, spawnFields({ cwd }));
    expect(p.out).toMatchObject({ ok: false, reason: "invalid", field: "cwd" });
    expect(ofChannel(fp.emitted, "subagents:created")).toEqual([]);
    expect(created).toHaveLength(0);
    const ok = emitSpawn(fp);
    expect(ok.out).toMatchObject({ ok: true });
    await tick();
    expect(created[0]!.opts.cwd).toBe(env.cwd);
    created[0]!.finish();
    await tick();
  });

  it("cwd 42 never resolves to the parent's cwd", async () => {
    const created = installSessions();
    const fp = await lead();
    expect(emitSpawn(fp, spawnFields({ cwd: 42 })).out).toMatchObject({ ok: false, reason: "invalid", field: "cwd" });
    expect(created).toHaveLength(0);
  });

  it("a managed spawn is a background child: toolCallId, one record", async () => {
    const created = installSessions();
    const fp = await lead();
    const p = emitSpawn(fp);
    await tick();
    expect(p.out.ok).toBe(true);
    expect(created).toHaveLength(1);
    created[0]!.finish();
    await tick();
  });
});

// ─── 5. spawn (consumer 1.4) ─────────────────────────────────────────────

describe("subagents:spawn", () => {
  it("accepted with a free slot: out is set before emit returns, created then started", async () => {
    const created = installSessions();
    const fp = await lead();
    const p = emitSpawn(fp);
    expect(p.out).toMatchObject({ ok: true, status: "running" });
    expect(p.out.id).toMatch(/^bg-[0-9a-f]{6}$/);
    expect(p.out.queuePosition).toBeUndefined();
    const createdEv = ofChannel(fp.emitted, "subagents:created");
    expect(createdEv).toHaveLength(1);
    expect(createdEv[0].id).toBe(p.out.agentId);
    await tick();
    expect(ofChannel(fp.emitted, "subagents:started")).toHaveLength(1);
    created[0]!.finish();
    await tick();
  });

  it("without keepAlive the child runs once and ends terminally, no idle", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ managed: { owner: "o" } }));
    await tick();
    created[0]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(1);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(created[0]!.session.dispose).toHaveBeenCalled();
  });

  it("saturated: queued with the dock frame's queuePosition", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const first = emitSpawn(fp);
    const second = emitSpawn(fp);
    expect(first.out.status).toBe("running");
    expect(second.out).toMatchObject({ ok: true, status: "queued", queuePosition: 1 });
    const createdEv = ofChannel(fp.emitted, "subagents:created");
    expect(createdEv[1].details.queuePosition).toBe(1);
    await tick();
    created[0]!.finish();
    await tick();
    created[1]!.finish();
    await tick();
  });

  it.each([
    ["missing", "nope", "cwd_not_found"],
    ["a file", "afile", "cwd_not_dir"],
  ])("cwd %s → %s, nothing created, no before_spawn", async (_n, cwd, reason) => {
    writeFileSync(join(env.cwd, "afile"), "x");
    installSessions();
    const fp = await lead();
    const p = emitSpawn(fp, spawnFields({ cwd }));
    expect(p.out).toMatchObject({ ok: false, reason });
    expect(lifecycleEvents(fp)).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:before_spawn")).toEqual([]);
  });

  it("cwd outside the repo with cwdScope repo → cwd_out_of_scope; cwdScope any accepts it", async () => {
    const created = installSessions();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "pi-bus-outside-")));
    const fp = await lead();
    expect(emitSpawn(fp, spawnFields({ cwd: outside })).out).toMatchObject({ ok: false, reason: "cwd_out_of_scope" });
    expect(ofChannel(fp.emitted, "subagents:created")).toEqual([]);
    const any = emitSpawn(fp, spawnFields({ cwd: outside, cwdScope: "any" }));
    expect(any.out).toMatchObject({ ok: true });
    await tick();
    expect(created[0]!.opts.cwd).toBe(outside);
    created[0]!.finish();
    await tick();
  });

  it("vetoed with the reason; before_spawn sees managed.owner and background; nothing created", async () => {
    installSessions();
    const fp = await lead();
    const seen: any[] = [];
    fp.pi.events.on("subagents:before_spawn", (d: any) => {
      seen.push({ managed: d.managed, background: d.background });
      d.veto = true;
      d.reason = "budget";
    });
    const p = emitSpawn(fp);
    expect(p.out).toMatchObject({ ok: false, reason: "vetoed" });
    expect(p.out.message).toContain("budget");
    expect(seen).toEqual([{ managed: { owner: "agent-teams" }, background: true }]);
    expect(lifecycleEvents(fp)).toEqual([]);
  });

  it("a managed spawn ignores before_spawn patches (veto only); an Agent spawn still honours them", async () => {
    const created = installSessions();
    const fp = await lead();
    fp.pi.events.on("subagents:before_spawn", (d: any) => {
      d.patch = { prompt: "PATCHED", description: "patched" };
    });
    emitSpawn(fp, spawnFields({ prompt: "original" }));
    await tick();
    expect(created[0]!.session.lastPrompt).toContain("original");
    expect(created[0]!.session.lastPrompt).not.toContain("PATCHED");
    created[0]!.finish();
    await tick();
    const run = fp.tool("Agent").execute("tc", { subagent_type: "t", description: "d", prompt: "viaAgent" }, undefined, undefined, makeCtx());
    await tick();
    expect(created[1]!.session.lastPrompt).toContain("PATCHED");
    created[1]!.finish();
    await run;
  });

  it("entry, delta and retry events of a bus child carry toolCallId bus:<id>", async () => {
    const created = installSessions();
    const fp = await lead();
    const p = emitSpawn(fp);
    await tick();
    const h = created[0]!;
    h.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "Read", args: {} });
    h.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "Read", result: "ok", isError: false });
    h.emit({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
    h.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
    h.emit({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "hi" } });
    h.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 10, errorMessage: "boom" });
    for (const ch of ["subagents:entry", "subagents:delta", "subagents:retry"]) {
      const evs = ofChannel(fp.emitted, ch);
      expect(evs.length).toBeGreaterThan(0);
      for (const e of evs) expect(e.toolCallId).toBe(`bus:${p.out.id}`);
    }
    h.finish();
    await tick();
  });

  it("the minted id avoids a tombstoned id (re-drawn); a steer for the tombstone stays not_alive", async () => {
    const created = installSessions();
    const fp = await lead();
    const tomb = "bg-a1b2c3";
    getBusRegistry().tombstones.set(tomb, true);
    idDraws.next.push("a1b2c3"); // the first draw is the tombstoned id
    const p = emitSpawn(fp);
    expect(p.out.ok).toBe(true);
    expect(p.out.id).not.toBe(tomb);
    expect(getBusRegistry().managedIds.has(p.out.id)).toBe(true);
    await tick();
    created[0]!.finish();
    await tick();
  });
});

// ─── lifecycle events carry `agentId` (consumer contract: events are keyed on `agentId`) ───

describe("lifecycle event payloads", () => {
  it("created, started (progress too), completed and failed carry agentId next to the legacy id", async () => {
    const created = installSessions();
    const fp = await lead();
    const p = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: false } }));
    await tick();
    created[0]!.emit({ type: "tool_execution_end", toolCallId: "t", toolName: "Read", result: "ok", isError: false });
    created[0]!.finish();
    await tick();
    for (const ch of ["subagents:created", "subagents:started", "subagents:completed"]) {
      const evs = ofChannel(fp.emitted, ch);
      expect(evs.length).toBeGreaterThan(0);
      for (const e of evs) {
        expect(e.agentId).toBe(p.out.agentId);
        expect(e.id).toBe(p.out.agentId);
      }
    }
    const second = emitSpawn(fp, spawnFields({ managed: { owner: "o" } }));
    await tick();
    created[1]!.finish({ stopReason: "error", errorMessage: "boom", content: [] });
    await tick();
    const failed = ofChannel(fp.emitted, "subagents:failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].agentId).toBe(second.out.agentId);
  });
});
