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
  discovery,
  drainSessions,
  emitCaps,
  emitInterrupt,
  emitSpawn,
  emitSteer,
  env,
  fakePi,
  type FakeHandle,
  makeFakeSession,
  installSessions,
  loaders,
  makeCtx,
  ofChannel,
  resetBusRegistry,
  setupDirs,
  spawnFields,
  teardownDirs,
  text,
  tick,
  writeConfig,
} from "./bus-harness.js";
import activate from "../agent.js";
import { getBusRegistry } from "../bus-api.js";
import { querySubagentCapabilities, requestSubagentInterrupt, requestSubagentSpawn, requestSubagentSteer } from "../hooks.js";

/** Fault switches for the settings module (a throwing getter inside capabilities). */
const faults = vi.hoisted(() => ({ settings: false }));
vi.mock("../settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings.js")>();
  return {
    ...actual,
    getMaxIdleBackground: () => {
      if (faults.settings) throw new Error("settings gone");
      return actual.getMaxIdleBackground();
    },
  };
});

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
  faults.settings = false;
  idDraws.next.length = 0;
  setupDirs();
  resetBusRegistry();
});

afterEach(async () => {
  vi.useRealTimers();
  await drainSessions();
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

// ─── 6. per-spawn options and loader whitelist (consumer 1.5, 1.6) ───────

const historyCtx = (): Record<string, unknown> => ({
  sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "LEADHISTORY" } }] },
});

describe("per-spawn options", () => {
  it("inline: true ignores a matching agent .md (control: without it the .md block is injected)", async () => {
    const created = installSessions();
    mkdirSync(join(env.cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(env.cwd, ".pi", "agents", "reviewer.md"), "---\nprompt: SECRETBLOCK\n---\nbody\n");
    const fp = await lead();
    emitSpawn(fp, spawnFields({ subagent_type: "reviewer", inline: false }));
    emitSpawn(fp, spawnFields({ subagent_type: "reviewer", inline: true }));
    await tick();
    expect(created[0]!.session.lastPrompt).toContain("SECRETBLOCK");
    expect(created[1]!.session.lastPrompt).not.toContain("SECRETBLOCK");
    created.forEach((c) => c.finish());
    await tick();
  });

  it("isolated: true drops <parent-context> even with exposeInheritanceInTool off; isolated: false keeps it", async () => {
    const created = installSessions();
    const fp = await lead({ ctx: historyCtx() });
    emitSpawn(fp, spawnFields({ isolated: false }));
    emitSpawn(fp, spawnFields({ isolated: true }));
    await tick();
    expect(created[0]!.session.lastPrompt).toContain("<parent-context>");
    expect(created[1]!.session.lastPrompt).not.toContain("<parent-context>");
    created.forEach((c) => c.finish());
    await tick();
  });

  it("tools is the active-tool allowlist, intersected with the child's tools; Agent and AgentControl stay stripped", async () => {
    const created = installSessions({ tools: ["Read", "Agent", "AgentControl", "team_send", "bash"] });
    const fp = await lead();
    emitSpawn(fp, spawnFields({ tools: ["Read", "team_send"] }));
    await tick();
    expect(created[0]!.session.setActiveToolsByName).toHaveBeenCalledWith(["Read", "team_send"]);
    created[0]!.finish();
    await tick();
  });

  it.each([
    ["an empty list", [], []],
    ["only management tools", ["Agent", "AgentControl"], []],
    ["unknown names are dropped", ["Read", "nope"], ["Read"]],
    ["ask_parent is never granted", ["Read", "ask_parent"], ["Read"]],
  ])("tools: %s → active tools %j (never the parent's full set)", async (_n, tools, expected) => {
    const created = installSessions({ tools: ["Read", "Agent", "AgentControl", "bash"] });
    const fp = await lead();
    emitSpawn(fp, spawnFields({ tools }));
    await tick();
    expect(created[0]!.session.setActiveToolsByName).toHaveBeenCalledWith(expected);
    created[0]!.finish();
    await tick();
  });

  it("no tools key keeps every tool except the management ones; ask absent or false gives no ask_parent", async () => {
    const created = installSessions({ tools: ["Read", "Agent", "AgentControl", "bash"] });
    const fp = await lead();
    emitSpawn(fp, spawnFields());
    emitSpawn(fp, spawnFields({ ask: false }));
    await tick();
    for (const c of created) {
      expect(c.session.setActiveToolsByName).toHaveBeenCalledWith(["Read", "bash"]);
      expect((c.opts.customTools ?? []).map((t: any) => t.name)).not.toContain("ask_parent");
    }
    created.forEach((c) => c.finish());
    await tick();
  });
});

describe("loader whitelist", () => {
  it("passes the whitelisted keys to the child loader after the fixed options; noSkills defaults to true", async () => {
    const created = installSessions();
    const factory = (): void => {};
    const fp = await lead();
    emitSpawn(fp, spawnFields({ loader: { extensionFactories: [factory], noExtensions: true, noContextFiles: true, appendSystemPrompt: ["You are teammate T."], additionalSkillPaths: ["/s"], noSkills: false } }));
    emitSpawn(fp, spawnFields());
    await tick();
    const [a, b] = loaders.map((l) => l.opts);
    expect(a).toMatchObject({ noExtensions: true, noContextFiles: true, appendSystemPrompt: ["You are teammate T."], additionalSkillPaths: ["/s"], noSkills: false, noPromptTemplates: true, noThemes: true });
    expect(a!.extensionFactories).toEqual([factory]);
    expect(typeof a!.extensionsOverride).toBe("function"); // settlement stripping stays ours
    expect(b!.noSkills).toBe(true);
    expect(b).not.toHaveProperty("noExtensions");
    expect(b).not.toHaveProperty("extensionFactories");
    created.forEach((c) => c.finish());
    await tick();
  });

  it("skillsOverride is called with the discovered skills and its result is the child's skill set", async () => {
    const created = installSessions();
    discovery.skills = [{ name: "a" }, { name: "b" }];
    const seen: unknown[] = [];
    const fp = await lead();
    emitSpawn(
      fp,
      spawnFields({
        loader: {
          noSkills: false,
          skillsOverride: (base: { skills: unknown[] }) => {
            seen.push(base.skills);
            return { skills: [{ name: "a" }], diagnostics: [] };
          },
        },
      }),
    );
    await tick();
    expect(seen).toEqual([[{ name: "a" }, { name: "b" }]]);
    expect(loaders[0]!.skills).toEqual([{ name: "a" }]);
    created[0]!.finish();
    await tick();
  });

  it("an extensionsOverride key is unsupported and nothing is created", async () => {
    const created = installSessions();
    const fp = await lead();
    const p = emitSpawn(fp, spawnFields({ loader: { extensionsOverride: () => ({}) } }));
    expect(p.out).toMatchObject({ ok: false, reason: "unsupported" });
    expect(created).toHaveLength(0);
  });
});

// ─── 6.6 / 6.7: loader failures (design D13) ─────────────────────────────

describe("loader failure", () => {
  it("a throwing inline factory fails the run before its first prompt: extension_load_failed, no started, no idle", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ loader: { extensionFactories: [() => { throw new Error("boom"); }] } }));
    await tick();
    const failed = ofChannel(fp.emitted, "subagents:failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ reason: "extension_load_failed" });
    expect(failed[0].error).toContain("boom");
    expect(ofChannel(fp.emitted, "subagents:started")).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(created).toHaveLength(0); // no session was ever created
  });

  it("the failing child frees its slot: with maxConcurrent 1 the queued spawn starts after it", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const first = emitSpawn(fp, spawnFields({ loader: { extensionFactories: [() => { throw new Error("boom"); }] } }));
    const second = emitSpawn(fp);
    expect(first.out.status).toBe("running");
    expect(second.out.status).toBe("queued");
    await tick();
    expect(ofChannel(fp.emitted, "subagents:failed")).toHaveLength(1);
    expect(created).toHaveLength(1); // the queued one started
    created[0]!.finish();
    await tick();
  });

  it("a throwing settings/project extension does not fail the run", async () => {
    const created = installSessions();
    discovery.errors = [{ path: "/proj/.pi/extensions/bad.ts", error: "nope" }];
    const fp = await lead();
    emitSpawn(fp);
    await tick();
    expect(ofChannel(fp.emitted, "subagents:failed")).toEqual([]);
    expect(created).toHaveLength(1);
    created[0]!.finish();
    await tick();
  });

  it.each([
    ["throws", () => { throw new Error("bad"); }, "bad"],
    ["returns a malformed result", () => ({ skills: "x" }), "no { skills, diagnostics }"],
    ["returns 257 skills", () => ({ skills: Array.from({ length: 257 }, (_, i) => ({ i })), diagnostics: [] }), "257 skills"],
  ])("skillsOverride that %s → skills_override_failed before started", async (_n, skillsOverride, fragment) => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ loader: { noSkills: false, skillsOverride } }));
    await tick();
    const failed = ofChannel(fp.emitted, "subagents:failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ reason: "skills_override_failed" });
    expect(failed[0].error).toContain(fragment);
    expect(ofChannel(fp.emitted, "subagents:started")).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(created).toHaveLength(0);
  });

  it("a skillsOverride returning exactly 256 skills is accepted", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ loader: { noSkills: false, skillsOverride: () => ({ skills: Array.from({ length: 256 }, (_, i) => ({ i })), diagnostics: [] }) } }));
    await tick();
    expect(ofChannel(fp.emitted, "subagents:failed")).toEqual([]);
    expect(created).toHaveLength(1);
    created[0]!.finish();
    await tick();
  });
});

// ─── 7. managed children (consumer 1.7) ──────────────────────────────────

const control = (fp: ReturnType<typeof fakePi>, params: Record<string, unknown>) =>
  fp.tool("AgentControl").execute("tc", params, undefined, undefined, makeCtx());
const spawnBg = async (fp: ReturnType<typeof fakePi>, params: Record<string, unknown> = {}): Promise<string> => {
  const res = await fp.tool("Agent").execute("tc", { subagent_type: "t", description: "d", prompt: "p", run_in_background: true, ...params }, undefined, undefined, makeCtx());
  await tick();
  return res.details.id as string;
};

describe("managed children: invisible to the lead model", () => {
  it("post no mailbox entry: no sendMessage, mail, push or result_read; subagents:run is still appended", async () => {
    writeConfig({ notifyParent: true });
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: true } }));
    emitSpawn(fp, spawnFields({ managed: { owner: "o" } }));
    await tick();
    created.forEach((c) => c.finish());
    await tick();
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fp.pi.sendMessage).not.toHaveBeenCalled();
    for (const ch of ["subagents:mail", "subagents:push", "subagents:result_read"]) expect(ofChannel(fp.emitted, ch)).toEqual([]);
    expect(fp.pi.appendEntry.mock.calls.filter((c: any[]) => c[0] === "subagents:run")).toHaveLength(2);
  });

  it("default wait covers no managed child: nothing to wait for", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp);
    await tick();
    const res = await control(fp, { action: "wait", until: "all", timeout_s: 5 });
    expect(text(res)).toMatch(/nothing to wait for/i);
    created[0]!.finish();
    await tick();
  });

  it("list, cancel all and the counts skip managed children", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp);
    emitSpawn(fp);
    const bgId = await spawnBg(fp);
    await tick();
    const list = await control(fp, { action: "list" });
    expect(list.details.agents.map((a: any) => a.id)).toEqual([bgId]);
    expect(text(list)).toMatch(/1 running/);
    const cancel = await control(fp, { action: "cancel", ids: "all" });
    await tick();
    expect(JSON.stringify(cancel.details)).toContain(bgId);
    expect(created[2]!.session.abort).toHaveBeenCalled(); // the non-managed one was stopped
    expect(created[0]!.session.abort).not.toHaveBeenCalled();
    expect(created[1]!.session.abort).not.toHaveBeenCalled();
    created[0]!.finish();
    created[1]!.finish();
    await tick();
  });

  it("an Agent background spawn reports counts without the managed children", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp);
    emitSpawn(fp);
    const res = await fp.tool("Agent").execute("tc", { subagent_type: "t", description: "d", prompt: "p", run_in_background: true }, undefined, undefined, makeCtx());
    await tick();
    expect(res.details.counts).toMatchObject({ running: 1, queued: 0 });
    expect(text(res)).toMatch(/1 running/);
    created.forEach((c) => c.finish());
    await tick();
  });

  it("explicit ids are refused with managed_child naming the owner, acting on nothing (mixed ids included)", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "agent-teams", keepAlive: true } }));
    const bgId = await spawnBg(fp);
    const actions: Array<Record<string, unknown>> = [
      { action: "wait", ids: [m.out.id], until: "none" },
      { action: "wait", ids: [bgId, m.out.id], until: "none" },
      { action: "messages", id: m.out.id },
      { action: "cancel", ids: [m.out.id] },
      { action: "cancel", ids: [bgId, m.out.id] },
      { action: "reply", id: m.out.id, question_id: "q1", answer: "x" },
      { action: "reply", replies: [{ id: m.out.id, question_id: "q1", answer: "x" }] },
      { action: "steer", id: m.out.id, message: "hello" },
      { action: "steer", ids: [bgId, m.out.id], message: "hello" },
      { action: "wait", ids: [m.out.agentId], until: "none" },
    ];
    for (const a of actions) {
      const res = await control(fp, a);
      expect(res.isError).toBe(true);
      expect(res.details).toMatchObject({ reason: "managed_child" });
      expect(text(res)).toContain("agent-teams");
    }
    await tick();
    expect(created[1]!.session.abort).not.toHaveBeenCalled(); // bg keeps running
    expect(created[0]!.session.steer).not.toHaveBeenCalled();
    expect(created[0]!.session.followUp).not.toHaveBeenCalled();
    created.forEach((c) => c.finish());
    await tick();
  });

  it("managed children are outside the pending cap", async () => {
    writeConfig({ maxBackgroundPending: 2 });
    const created = installSessions();
    const fp = await lead();
    for (let i = 0; i < 3; i++) emitSpawn(fp);
    const res = await fp.tool("Agent").execute("tc", { subagent_type: "t", description: "d", prompt: "p", run_in_background: true }, undefined, undefined, makeCtx());
    expect(res.isError).toBeFalsy();
    await tick();
    created.forEach((c) => c.finish());
    await tick();
  });

  it("subagents:list and subagents:get still return managed records (plugin surface, not model)", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    const q: { out?: any[] } = {};
    fp.pi.events.emit("subagents:list", q);
    expect(q.out?.map((r) => r.id)).toEqual([m.out.id]);
    created[0]!.finish();
    await tick();
  });
});

// ─── 7.5 / 7.6: keep-alive, TTL, timeouts, stop (design D5) ──────────────

describe("managed keep-alive", () => {
  const stop = (fp: ReturnType<typeof fakePi>, agentId: string) => fp.pi.events.emit("subagents:stop", { agentId });
  const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    await tick();
  };

  it.each([[1], [0]])("survives backgroundIdleTtlSec %d: stays idle and a steer answers started", async (ttl) => {
    vi.useFakeTimers();
    writeConfig({ backgroundIdleTtlSec: ttl });
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await settle();
    created[0]!.finish();
    await settle(5_000);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([]);
    expect(await emitSteer(fp, m.out.id, "again").out).toBe("started");
    await settle();
    created[0]!.finish();
    await settle();
  });

  it("is not evicted by, nor counted in, maxIdleBackground", async () => {
    writeConfig({ maxIdleBackground: 1, backgroundIdleTtlSec: 600 });
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp);
    emitSpawn(fp);
    const bgId = await spawnBg(fp);
    await tick();
    created.forEach((c) => c.finish());
    await tick();
    expect(ofChannel(fp.emitted, "subagents:idle")).toHaveLength(3);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([]); // 1 non-managed idle + 2 managed under cap 1
    const bg2 = await spawnBg(fp);
    created[3]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ id: bgId, reason: "cap" })]);
    expect(bg2).not.toBe(bgId);
  });

  it("its own idleTtlSec frees it with reason ttl", async () => {
    vi.useFakeTimers();
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: true, idleTtlSec: 2 } }));
    await settle();
    created[0]!.finish();
    await settle(1_900);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([]);
    await settle(200);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ id: m.out.id, reason: "ttl" })]);
  });

  it("keepAlive false ends terminally with its run", async () => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: false } }));
    await tick();
    created[0]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(created[0]!.session.dispose).toHaveBeenCalled();
  });

  it("its own timeout_s stops it (stoppedBy timeout); backgroundTimeoutSec never applies", async () => {
    vi.useFakeTimers();
    writeConfig({ backgroundTimeoutSec: 60 });
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp, spawnFields({ timeout_s: 5 }));
    emitSpawn(fp, spawnFields());
    await settle();
    await settle(4_000);
    expect(ofChannel(fp.emitted, "subagents:completed")).toEqual([]);
    await settle(1_100);
    const done = ofChannel(fp.emitted, "subagents:completed");
    expect(done).toHaveLength(1);
    expect(done[0].details).toMatchObject({ status: "stopped", stoppedBy: "timeout" });
    await settle(90_000);
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(1); // the second child (no timeout_s) still runs
    expect(created[1]!.session.abort).not.toHaveBeenCalled();
    created[1]!.finish();
    await settle();
  });

  it("subagents:stop frees an idle one (disposed cancel), stops a running one (no idle) and a queued one (no started)", async () => {
    writeConfig({ maxConcurrent: 2 });
    const created = installSessions();
    const fp = await lead();
    const idle = emitSpawn(fp);
    const running = emitSpawn(fp);
    const queued = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick(); // idle frees its slot: the queued child starts
    expect(created).toHaveLength(3);
    const third = created[2]!;
    // make a fresh queued one: slots are running(1) + third(1)
    const queued2 = emitSpawn(fp);
    expect(queued2.out.status).toBe("queued");
    stop(fp, idle.out.agentId);
    stop(fp, running.out.agentId);
    stop(fp, queued2.out.agentId);
    await tick();
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ id: idle.out.id, reason: "cancel" })]);
    const completed = ofChannel(fp.emitted, "subagents:completed");
    const byId = (id: string) => completed.find((c) => c.agentId === id);
    expect(byId(running.out.agentId).details).toMatchObject({ status: "stopped", stopReason: "running" });
    expect(byId(queued2.out.agentId).details).toMatchObject({ status: "stopped", stopReason: "queued" });
    expect(ofChannel(fp.emitted, "subagents:idle")).toHaveLength(1); // only the first one, before it was freed
    expect(ofChannel(fp.emitted, "subagents:started").filter((s) => s.agentId === queued2.out.agentId)).toEqual([]);
    expect(queued.out.agentId).toBeDefined();
    third.finish();
    await tick();
  });

  it("idleTtlSec 0 beats a global TTL of 1 for 24 h; stop of an unknown agentId emits nothing", async () => {
    vi.useFakeTimers();
    writeConfig({ backgroundIdleTtlSec: 1 });
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: true, idleTtlSec: 0 } }));
    await settle();
    created[0]!.finish();
    await settle(24 * 3600 * 1000);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([]);
    const before = fp.emitted.length;
    stop(fp, "nope");
    expect(fp.emitted.slice(before).map((e) => e.channel)).toEqual(["subagents:stop"]);
    expect(await emitSteer(fp, m.out.id, "x").out).toBe("started");
    await settle();
    created[0]!.finish();
    await settle();
  });

  it("a stopped idle child leaves no timer behind and never disposes twice (P5)", async () => {
    vi.useFakeTimers();
    const created = installSessions();
    const fp = await lead();
    const timersBefore = vi.getTimerCount();
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: true, idleTtlSec: 2_147_483 } }));
    await settle();
    created[0]!.finish();
    await settle();
    stop(fp, m.out.agentId);
    await settle();
    expect(ofChannel(fp.emitted, "subagents:disposed")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(timersBefore);
    await settle(2_147_483 * 1000);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toHaveLength(1);
  });
});

// ─── 8. steer request, bus phase, inbox (consumer 1.8, design D7) ────────

const phaseOf = (id: string) => getBusRegistry().activations[0]!.phase!(id);
const settleTimers = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  await tick();
};
const stopAgent = (fp: ReturnType<typeof fakePi>, agentId: string) => fp.pi.events.emit("subagents:stop", { agentId });
/** Run `fn` once, on the first emit of `channel`. */
function once(fp: ReturnType<typeof fakePi>, channel: string, fn: (d: any) => void): void {
  let done = false;
  fp.pi.events.on(channel, (d: any) => {
    if (done) return;
    done = true;
    fn(d);
  });
}

describe("steer_request by phase", () => {
  it("idle → started: subagents:started again, same session history, the message is the next prompt", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    const startedBefore = ofChannel(fp.emitted, "subagents:started").length;
    const out = emitSteer(fp, m.out.id, "go on");
    expect(await out.out).toBe("started");
    await tick();
    expect(ofChannel(fp.emitted, "subagents:started").length).toBeGreaterThan(startedBefore);
    expect(created).toHaveLength(1); // the same session
    expect(created[0]!.prompts).toEqual([expect.stringContaining("do it"), "go on"]);
    expect(ofChannel(fp.emitted, "subagents:steer")).toEqual([expect.objectContaining({ id: m.out.id, mode: "steer", result: "started" })]);
    created[0]!.finish();
    await tick();
  });

  it("prompting: followUp → queued through the session", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    expect(await emitSteer(fp, m.out.id, "later", "followUp").out).toBe("queued");
    expect(created[0]!.queued).toEqual(["followUp:later"]);
    created[0]!.finish();
    await tick();
  });

  it("queued before the first run → not_started", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp);
    const second = emitSpawn(fp);
    expect(second.out.status).toBe("queued");
    expect(await emitSteer(fp, second.out.id, "x").out).toBe("not_started");
    await tick();
    created[0]!.finish();
    await tick();
    created[1]!.finish();
    await tick();
  });

  it("a stopped child → not_alive", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    stopAgent(fp, m.out.agentId);
    await tick();
    expect(await emitSteer(fp, m.out.id, "x").out).toBe("not_alive");
    void created;
  });

  it.each([
    ["empty message", { message: "" }, "message"],
    ["bad mode", { message: "m", mode: "now" }, "mode"],
  ])("%s → invalid, the child is unchanged and nothing starts", async (_n, over, field) => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    const started = ofChannel(fp.emitted, "subagents:started").length;
    const out = await emitSteer(fp, m.out.id, (over as any).message, (over as any).mode).out;
    expect(out).toMatchObject({ ok: false, reason: "invalid", field });
    await tick();
    expect(ofChannel(fp.emitted, "subagents:started")).toHaveLength(started);
    expect(created[0]!.prompts).toHaveLength(1);
    expect(phaseOf(m.out.id)).toBe("idle");
  });

  it("the bus phase walks queued → prompting → settling → idle → pending-slot → prompting → terminal", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const seen: Array<[string, string | undefined]> = [];
    let id = "";
    const note = (label: string) => (d?: any) => {
      if (d?.agentId === m.out.agentId) seen.push([label, phaseOf(id)]);
    };
    fp.pi.events.on("subagents:completed", note("completed"));
    fp.pi.events.on("subagents:idle", note("idle"));
    const m = emitSpawn(fp);
    id = m.out.id;
    seen.push(["spawned", phaseOf(id)]);
    once(fp, "subagents:started", note("started"));
    await tick();
    seen.push(["running", phaseOf(id)]);
    created[0]!.finish();
    await tick();
    const x = emitSpawn(fp); // takes the freed slot
    await tick();
    expect(x.out.status).toBe("running");
    expect(await emitSteer(fp, id, "again").out).toBe("queued"); // no slot: the continue waits
    seen.push(["continue", phaseOf(id)]);
    created[1]!.finish();
    await tick();
    seen.push(["run 2", phaseOf(id)]);
    stopAgent(fp, m.out.agentId);
    await tick();
    seen.push(["stopped", phaseOf(id)]);
    expect(seen).toEqual([
      ["spawned", "queued"],
      ["started", "prompting"],
      ["running", "prompting"],
      ["completed", "settling"],
      ["idle", "idle"],
      ["continue", "pending-slot"],
      ["run 2", "prompting"],
      ["completed", "terminal"], // the stop's own completed (stopped) event
      ["stopped", "terminal"],
    ]);
    created[2]?.finish();
    await tick();
  });

  it("a steer from the subagents:started handler → queued, delivered to the model after the prompt", async () => {
    const created = installSessions();
    const fp = await lead();
    let out: Promise<any> | undefined;
    let id = "";
    once(fp, "subagents:started", () => {
      out = emitSteer(fp, id, "s").out;
    });
    const m = emitSpawn(fp);
    id = m.out.id;
    await tick();
    expect(await out).toBe("queued");
    const h = created[0]!;
    expect(h.queued).toEqual(["steer:s"]);
    const steerOrder = h.session.steer.mock.invocationCallOrder[0]!;
    const promptOrder = h.session.prompt.mock.invocationCallOrder[0]!;
    expect(steerOrder).toBeLessThan(promptOrder); // pi queues the steer before the prompt and drains it on the first poll
    h.finish();
    await tick();
  });

  it("the public IdleHandle.continueWith keeps its one-string signature", () => {
    const h: import("../agent.js").IdleHandle = { continueWith: (m: string) => (m ? "started" : "queued"), dispose: () => {} };
    expect(h.continueWith("x")).toBe("started");
  });
});

// ─── 8.5: inbox ──────────────────────────────────────────────────────────

describe("inbox", () => {
  it("a completed handler steering next → queued; after idle for run 1 the drain starts run 2 with next", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    let out: Promise<any> | undefined;
    once(fp, "subagents:completed", () => {
      out = emitSteer(fp, m.out.id, "next").out;
    });
    await tick();
    created[0]!.finish();
    await tick();
    expect(await out).toBe("queued");
    const channels = fp.emitted.map((e) => e.channel).filter((c) => ["subagents:completed", "subagents:idle", "subagents:started"].includes(c));
    expect(channels.slice(-3)).toEqual(["subagents:completed", "subagents:idle", "subagents:started"]);
    expect(created[0]!.prompts).toEqual([expect.stringContaining("do it"), "next"]);
    created[0]!.finish();
    await tick();
  });

  it("the same from a failed handler", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    let out: Promise<any> | undefined;
    once(fp, "subagents:failed", () => {
      out = emitSteer(fp, m.out.id, "retry").out;
    });
    await tick();
    created[0]!.finish({ stopReason: "error", errorMessage: "boom", content: [] });
    await tick();
    expect(await out).toBe("queued");
    expect(created[0]!.prompts[1]).toBe("retry");
    created[0]!.finish();
    await tick();
  });

  it("two settling steers a, b → both queued, run 2's prompt has a before b", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    const outs: Array<Promise<any> | undefined> = [];
    once(fp, "subagents:completed", () => {
      outs.push(emitSteer(fp, m.out.id, "a").out, emitSteer(fp, m.out.id, "b").out);
    });
    await tick();
    created[0]!.finish();
    await tick();
    expect(await Promise.all(outs)).toEqual(["queued", "queued"]);
    expect(created[0]!.prompts[1]).toBe("a\n\nb");
    created[0]!.finish();
    await tick();
  });

  it("keepAlive false: a steer from completed, or from a microtask queued there, is not_alive and no run 2 starts", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: false } }));
    const outs: Array<Promise<any> | undefined> = [];
    once(fp, "subagents:completed", () => {
      outs.push(emitSteer(fp, m.out.id, "direct").out);
      queueMicrotask(() => outs.push(emitSteer(fp, m.out.id, "micro").out));
    });
    await tick();
    created[0]!.finish();
    await tick();
    expect(await Promise.all(outs)).toEqual(["not_alive", "not_alive"]);
    expect(created[0]!.prompts).toHaveLength(1);
  });

  it("a steer from the idle handler while the inbox holds a → started; exactly one run 2 with a once, before b", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    let steerA: Promise<any> | undefined;
    let steerB: Promise<any> | undefined;
    once(fp, "subagents:completed", () => {
      steerA = emitSteer(fp, m.out.id, "a").out;
    });
    once(fp, "subagents:idle", () => {
      steerB = emitSteer(fp, m.out.id, "b").out;
    });
    await tick();
    created[0]!.finish();
    await tick();
    expect(await steerA).toBe("queued");
    expect(await steerB).toBe("started");
    expect(created[0]!.prompts).toHaveLength(2);
    expect(created[0]!.prompts[1]).toBe("a\n\nb");
    created[0]!.finish();
    await tick();
  });

  it("steer b while a continue holding a awaits its slot → queued; one run 2 with a before b", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    emitSpawn(fp); // occupies the slot
    await tick();
    expect(await emitSteer(fp, m.out.id, "a").out).toBe("queued");
    expect(await emitSteer(fp, m.out.id, "b").out).toBe("queued");
    created[1]!.finish();
    await tick();
    expect(created[0]!.prompts).toHaveLength(2);
    expect(created[0]!.prompts[1]).toBe("a\n\nb");
    created[0]!.finish();
    await tick();
  });
});

// ─── 8.7 / 8.8: stop discards and counts ─────────────────────────────────

describe("stop discards undelivered messages", () => {
  it("a stop from the idle handler while the inbox holds a → disposed cancel with discardedMessages 1, no run 2", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    once(fp, "subagents:completed", () => void emitSteer(fp, m.out.id, "a"));
    once(fp, "subagents:idle", () => stopAgent(fp, m.out.agentId));
    await tick();
    created[0]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ reason: "cancel", discardedMessages: 1 })]);
    expect(created[0]!.prompts).toHaveLength(1);
  });

  it("a completed handler that steers a then stops → no idle, disposed cancel with discardedMessages 1", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    once(fp, "subagents:completed", () => {
      void emitSteer(fp, m.out.id, "a");
      stopAgent(fp, m.out.agentId);
    });
    await tick();
    created[0]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ reason: "cancel", discardedMessages: 1 })]);
    expect(created[0]!.prompts).toHaveLength(1);
  });

  it("stopping a pending continue holding a, b → completed stopped with discardedMessages 2", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    emitSpawn(fp);
    await tick();
    await emitSteer(fp, m.out.id, "a").out;
    await emitSteer(fp, m.out.id, "b").out;
    stopAgent(fp, m.out.agentId);
    await tick();
    const done = ofChannel(fp.emitted, "subagents:completed").filter((c) => c.agentId === m.out.agentId);
    expect(done.at(-1)).toMatchObject({ discardedMessages: 2, details: { status: "stopped" } });
    created[1]!.finish();
    await tick();
  });

  it("no discardedMessages field when nothing was discarded", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    stopAgent(fp, m.out.agentId);
    await tick();
    expect(ofChannel(fp.emitted, "subagents:disposed")[0]).not.toHaveProperty("discardedMessages");
  });

  it.each([
    ["cancel", "subagents:stop"],
    ["shutdown", "the shutdown stop"],
    ["timeout", "the run timer"],
  ])("a stop while settling reports reason %s (via %s) and never an idle", async (reason) => {
    vi.useFakeTimers();
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp, spawnFields({ ...(reason === "timeout" ? { timeout_s: 5 } : {}) }));
    await settleTimers();
    once(fp, "subagents:completed", () => {
      if (reason === "cancel") stopAgent(fp, m.out.agentId);
      if (reason === "shutdown") fp.fireSync("session_shutdown");
      if (reason === "timeout") vi.advanceTimersByTime(10_000);
    });
    created[0]!.finish();
    await settleTimers();
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ agentId: m.out.agentId, reason })]);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
  });

  it("stop then steer in the same tick: the steer is not_alive, late never reaches the session, no discardedMessages, no run 2", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    stopAgent(fp, m.out.agentId);
    const out = emitSteer(fp, m.out.id, "late");
    await tick();
    expect(await out.out).toBe("not_alive");
    expect(created[0]!.session.steer).not.toHaveBeenCalled();
    expect(created[0]!.session.followUp).not.toHaveBeenCalled();
    const done = ofChannel(fp.emitted, "subagents:completed");
    expect(done).toHaveLength(1);
    expect(done[0]).not.toHaveProperty("discardedMessages");
    expect(done[0].details.status).toBe("stopped");
    expect(created[0]!.prompts).toHaveLength(1);
  });
});

// ─── 9. routing and claim integration (consumer 1.9, design D1, D6, D12) ─

/** Count writes to `out` of a payload (the claim rule: exactly one handler answers). */
function countedSpawn(fp: ReturnType<typeof fakePi>, request: unknown = spawnFields()) {
  let writes = 0;
  let out: any;
  const payload: any = { request };
  Object.defineProperty(payload, "out", { get: () => out, set: (v) => ((out = v), writes++) });
  fp.pi.events.emit("subagents:spawn", payload);
  return { payload, writes: () => writes };
}

/** `n` activations on one bus, in subscription order; the first of `capable` flags gets a context. */
async function activations(flags: Array<{ ctx?: boolean; background?: boolean }>) {
  const bus = createFakeBus();
  const pis: Array<ReturnType<typeof fakePi>> = [];
  for (const f of flags) {
    writeConfig({ allowBackground: f.background !== false });
    const fp = fakePi(bus);
    activate(fp.pi);
    if (f.ctx !== false && f.background !== false) await fp.fire("session_start", {}, makeCtx());
    pis.push(fp);
  }
  return { bus, pis };
}

describe("routing", () => {
  it("two activations with context: one spawn, one child, one reply", async () => {
    const created = installSessions();
    const { pis } = await activations([{}, {}]);
    const c = countedSpawn(pis[0]!);
    expect(c.writes()).toBe(1);
    expect(c.payload.out).toMatchObject({ ok: true });
    expect(ofChannel(pis[0]!.emitted, "subagents:created")).toHaveLength(1);
    await tick();
    expect(created).toHaveLength(1);
    created[0]!.finish();
    await tick();
  });

  it.each([
    ["context-less first, capable second", [{ ctx: false }, {}]],
    ["capable first, context-less second", [{}, { ctx: false }]],
  ])("%s → the capable activation answers ok:true with exactly one child", async (_n, flags) => {
    const created = installSessions();
    const { pis } = await activations(flags as any);
    const c = countedSpawn(pis[0]!);
    expect(c.payload.out).toMatchObject({ ok: true });
    await tick();
    expect(ofChannel(pis[0]!.emitted, "subagents:created")).toHaveLength(1);
    created[0]!.finish();
    await tick();
  });

  it("none capable, one with a registry: A (background off) first answers no_context, not unsupported", async () => {
    const { pis } = await activations([{ background: false }, { ctx: false }]);
    expect(emitSpawn(pis[0]!).out).toMatchObject({ ok: false, reason: "no_context" });
  });

  it("no registry anywhere on the bus → unsupported", async () => {
    const { pis } = await activations([{ background: false }, { background: false }]);
    expect(emitSpawn(pis[0]!).out).toMatchObject({ ok: false, reason: "unsupported" });
  });

  it("capabilities come from the registry holder when a background-off activation runs first", async () => {
    const { pis } = await activations([{ background: false }, {}]);
    expect(emitCaps(pis[0]!).out.features).toContain("spawn");
  });

  it("a stale activation subscribed before a capable one is retired and the capable one answers", async () => {
    const created = installSessions();
    const bus = createFakeBus();
    const stale = fakePi(bus);
    activate(stale.pi);
    const good = fakePi(bus);
    activate(good.pi);
    await good.fire("session_start", {}, makeCtx());
    stale.invalidate();
    const p = emitSpawn(good);
    expect(p.out).toMatchObject({ ok: true });
    expect(getBusRegistry().activations).toHaveLength(1);
    await tick();
    created[0]!.finish();
    await tick();
  });

  it("a pre-set out is never overwritten by any of the four handlers", async () => {
    const { pis } = await activations([{}, {}]);
    const preset = Promise.resolve("preset");
    const spawn: any = { request: spawnFields(), out: { ok: false, reason: "preset" } };
    pis[0]!.pi.events.emit("subagents:spawn", spawn);
    expect(spawn.out.reason).toBe("preset");
    const steer: any = { id: "bg-x", message: "m", out: preset };
    pis[0]!.pi.events.emit("subagents:steer_request", steer);
    const interrupt: any = { id: "bg-x", out: preset };
    pis[0]!.pi.events.emit("subagents:interrupt_request", interrupt);
    expect(steer.out).toBe(preset);
    expect(interrupt.out).toBe(preset);
    const caps: any = { out: { apiVersion: 99 } };
    pis[0]!.pi.events.emit("subagents:capabilities", caps);
    expect(caps.out.apiVersion).toBe(99);
  });

  it("a capable activation on a child bus does not answer the lead bus", async () => {
    const lead1 = fakePi();
    activate(lead1.pi); // lead, no context
    const child = fakePi(createFakeBus());
    activate(child.pi);
    await child.fire("session_start", {}, makeCtx());
    expect(emitSpawn(lead1).out).toMatchObject({ ok: false, reason: "no_context" });
    expect(ofChannel(child.emitted, "subagents:created")).toEqual([]);
  });
});

describe("id-addressed routing", () => {
  it("an id owned by A with B subscribed first: B claims and A's child acts; interrupt too", async () => {
    const created = installSessions();
    // A owns the child; B is subscribed FIRST on the bus
    const bus = createFakeBus();
    const b = fakePi(bus);
    activate(b.pi);
    const a = fakePi(bus);
    activate(a.pi);
    await a.fire("session_start", {}, makeCtx());
    const m = emitSpawn(a);
    await tick();
    expect(await emitSteer(b, m.out.id, "hi", "followUp").out).toBe("queued");
    expect(created[0]!.queued).toEqual(["followUp:hi"]);
    expect(await emitInterrupt(b, m.out.id).out).toBe("interrupted");
    await tick();
    created[0]!.finish();
    await tick();
  });

  it("two activations in one session: A's child idle after a persisted run 1 → started, not not_alive", async () => {
    const created = installSessions();
    const bus = createFakeBus();
    const b = fakePi(bus);
    activate(b.pi);
    const a = fakePi(bus);
    activate(a.pi);
    await a.fire("session_start", {}, makeCtx());
    const m = emitSpawn(a);
    await tick();
    created[0]!.finish();
    await tick();
    expect(a.pi.appendEntry).toHaveBeenCalledWith("subagents:run", expect.objectContaining({ id: m.out.id }));
    expect(await emitSteer(b, m.out.id, "again").out).toBe("started");
    await tick();
    created[0]!.finish();
    await tick();
  });

  it("an id no activation holds (prefix 'bg-', ambiguous prefix, agentId, unknown) leaves out unset: the consumer's recorded contract", async () => {
    const created = installSessions();
    const fp = await lead();
    idDraws.next.push("a1b2c3", "a9f8e7");
    const one = emitSpawn(fp);
    const two = emitSpawn(fp);
    expect([one.out.id, two.out.id]).toEqual(["bg-a1b2c3", "bg-a9f8e7"]);
    await tick();
    expect(emitSteer(fp, "bg-", "m").out).toBeUndefined();
    expect(emitSteer(fp, "bg-a", "m").out).toBeUndefined();
    expect(emitSteer(fp, one.out.agentId, "m").out).toBeUndefined(); // agentId never matches
    expect(emitSteer(fp, "bg-zzzzzz", "m").out).toBeUndefined();
    expect(emitInterrupt(fp, "bg-zzzzzz").out).toBeUndefined();
    // invalid still answers, and an owned id still wins
    expect(await emitSteer(fp, "", "m").out).toMatchObject({ ok: false, reason: "invalid", field: "id" });
    expect(await emitSteer(fp, one.out.id, "m", "followUp").out).toBe("queued");
    await tick();
    created.forEach((c) => c.finish());
    await tick();
  });

  it("an owner that shut down → not_alive; every activation disposed → not_alive for a known and an unknown id", async () => {
    const created = installSessions();
    const bus = createFakeBus();
    const a = fakePi(bus);
    activate(a.pi);
    await a.fire("session_start", {}, makeCtx());
    const m = emitSpawn(a);
    const b = fakePi(bus);
    activate(b.pi);
    await b.fire("session_start", {}, makeCtx());
    await a.fire("session_shutdown");
    expect(await emitSteer(b, m.out.id, "m").out).toBe("not_alive");
    expect(await emitInterrupt(b, m.out.id).out).toBe("not_alive");
    expect(emitSteer(b, "bg-never", "m").out).toBeUndefined(); // live activation, unknown id: unset
    // b is the only one left: while its shutdown runs (a shutdown stop emits `completed`) every activation is disposed
    const own = emitSpawn(b);
    await tick();
    created[1]!.finish();
    await tick(); // idle: the shutdown frees it synchronously (subagents:disposed) while the activation is only disposed
    let known: any;
    let unknown: any;
    once(b, "subagents:disposed", () => {
      known = emitSteer(b, own.out.id, "m").out;
      unknown = emitSteer(b, "bg-unknown", "m").out;
    });
    b.fireSync("session_shutdown");
    expect(await known).toBe("not_alive");
    expect(await unknown).toBe("not_alive");
    await tick();
  });

  it("after a reload (shutdown + new activation) the old id answers not_alive; the tombstoned id stays not_alive after a re-mint attempt", async () => {
    installSessions();
    const bus = createFakeBus();
    const old = fakePi(bus);
    activate(old.pi);
    await old.fire("session_start", {}, makeCtx());
    const m = emitSpawn(old);
    await tick();
    await old.fire("session_shutdown");
    const fresh = fakePi(bus);
    activate(fresh.pi);
    await fresh.fire("session_start", {}, makeCtx());
    expect(await emitSteer(fresh, m.out.id, "m").out).toBe("not_alive");
    expect(await emitInterrupt(fresh, m.out.id).out).toBe("not_alive");
    // the minted id of the new activation avoids the tombstone and the tombstone still answers not_alive
    idDraws.next.push(m.out.id.slice(3));
    const next = emitSpawn(fresh);
    expect(next.out.id).not.toBe(m.out.id);
    expect(await emitSteer(fresh, m.out.id, "m").out).toBe("not_alive");
    await tick();
  });

  it("an invalid interrupt (id 42, id '') resolves invalid and changes nothing: the run continues, no aborted idle", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    expect(await emitInterrupt(fp, 42).out).toMatchObject({ ok: false, reason: "invalid", field: "id" });
    expect(await emitInterrupt(fp, "").out).toMatchObject({ ok: false, reason: "invalid", field: "id" });
    expect(created[0]!.session.abort).not.toHaveBeenCalled();
    created[0]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(1);
    expect(ofChannel(fp.emitted, "subagents:idle").filter((e) => e.aborted)).toEqual([]);
    expect(m.out.ok).toBe(true);
  });
});

// ─── 9.3 / 9.4: internal_error ───────────────────────────────────────────

describe("internal_error", () => {
  it("a captured ctx whose cwd getter throws → spawn out is internal_error with the message, nothing created", async () => {
    installSessions();
    const fp = fakePi();
    activate(fp.pi);
    await fp.fire("session_start", {}, { isIdle: () => true, get cwd(): string { throw new Error("gone"); } });
    const p = emitSpawn(fp);
    expect(p.out).toMatchObject({ ok: false, reason: "internal_error" });
    expect(p.out.message).toContain("gone");
    expect(ofChannel(fp.emitted, "subagents:created")).toEqual([]);
    expect(getBusRegistry().managedIds.size).toBe(0);
  });

  it("a throw inside the steer path after the Promise was assigned resolves (never rejects) to internal_error", async () => {
    installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    const entry = getBusRegistry().activations[0]!;
    entry.steer = () => {
      throw new Error("x");
    };
    expect(await emitSteer(fp, m.out.id, "m").out).toMatchObject({ ok: false, reason: "internal_error", message: expect.stringContaining("x") });
    entry.steer = () => Promise.reject(new Error("y"));
    expect(await emitSteer(fp, m.out.id, "m").out).toMatchObject({ ok: false, reason: "internal_error", message: expect.stringContaining("y") });
    entry.interrupt = () => {
      throw new Error("z");
    };
    expect(await emitInterrupt(fp, m.out.id).out).toMatchObject({ ok: false, reason: "internal_error" });
  });

  it("a throwing settings getter inside capabilities → internal_error", () => {
    const fp = fakePi();
    activate(fp.pi);
    faults.settings = true;
    expect(emitCaps(fp).out).toMatchObject({ ok: false, reason: "internal_error", message: expect.stringContaining("settings gone") });
  });

  it("a spawn request whose prompt getter throws: emit returns normally, internal_error, no record, no before_spawn", async () => {
    installSessions();
    const fp = await lead();
    const request = spawnFields();
    Object.defineProperty(request, "prompt", { get() { throw new Error("evil"); }, enumerable: true });
    const p = emitSpawn(fp, request);
    expect(p.out).toMatchObject({ ok: false, reason: "internal_error" });
    expect(p.out.message).toContain("evil");
    expect(ofChannel(fp.emitted, "subagents:before_spawn")).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:created")).toEqual([]);
  });

  it("a steer payload whose id getter throws: the first non-disposed activation claims, emit returns, out resolves internal_error", async () => {
    installSessions();
    const fp = await lead();
    const payload: any = { message: "m" };
    Object.defineProperty(payload, "id", { get() { throw new Error("evil"); }, enumerable: true });
    fp.pi.events.emit("subagents:steer_request", payload);
    expect(await payload.out).toMatchObject({ ok: false, reason: "internal_error", message: expect.stringContaining("evil") });
    expect(ofChannel(fp.emitted, "subagents:steer")).toEqual([]);
  });
});

// ─── 10. interrupt (consumer 1.10, optional feature) ─────────────────────

describe("interrupt by phase", () => {
  it("prompting keep-alive child → interrupted, then completed (partial text, never failed) and idle {aborted:true}", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.abortText = "partial answer";
    const out = emitInterrupt(fp, m.out.id);
    expect(await out.out).toBe("interrupted");
    await tick();
    const channels = fp.emitted.map((e) => e.channel).filter((c) => ["subagents:completed", "subagents:failed", "subagents:idle"].includes(c));
    expect(channels).toEqual(["subagents:completed", "subagents:idle"]);
    expect(ofChannel(fp.emitted, "subagents:completed")[0].result).toBe("partial answer");
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([expect.objectContaining({ run: 1, aborted: true })]);
    // the next steer continues the same history
    expect(await emitSteer(fp, m.out.id, "more").out).toBe("started");
    await tick();
    expect(created).toHaveLength(1);
    expect(created[0]!.prompts[1]).toBe("more");
    created[0]!.finish();
    await tick();
  });

  it("without partial text the completed result is 'Run interrupted.'", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    await emitInterrupt(fp, m.out.id).out;
    await tick();
    expect(ofChannel(fp.emitted, "subagents:completed")[0].result).toBe("Run interrupted.");
    void created;
  });

  it("idle, or queued before the first run → not_running, the child is unchanged", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    const queued = emitSpawn(fp);
    expect(await emitInterrupt(fp, queued.out.id).out).toBe("not_running");
    expect(phaseOf(queued.out.id)).toBe("queued");
    await tick();
    created[0]!.finish();
    await tick();
    expect(phaseOf(m.out.id)).toBe("idle");
    expect(await emitInterrupt(fp, m.out.id).out).toBe("not_running");
    expect(phaseOf(m.out.id)).toBe("idle");
    expect(ofChannel(fp.emitted, "subagents:idle").filter((e) => e.aborted)).toEqual([]);
    await tick();
    created[1]!.finish();
    await tick();
  });

  it("settling: an interrupt after a steer from the completed handler → not_running, inbox kept, run 2 starts with a", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    let interrupt: Promise<any> | undefined;
    once(fp, "subagents:completed", () => {
      void emitSteer(fp, m.out.id, "a");
      interrupt = emitInterrupt(fp, m.out.id).out;
    });
    await tick();
    created[0]!.finish();
    await tick();
    expect(await interrupt).toBe("not_running");
    expect(created[0]!.prompts[1]).toBe("a");
    created[0]!.finish();
    await tick();
  });

  it("a stopped child → not_alive; interrupt and stop in one run → stopped, no idle", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    const interrupt = emitInterrupt(fp, m.out.id);
    stopAgent(fp, m.out.agentId); // the same tick, before the run settled: stop wins
    expect(await interrupt.out).toBe("interrupted");
    await tick();
    expect(ofChannel(fp.emitted, "subagents:completed")[0].details.status).toBe("stopped");
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(await emitInterrupt(fp, m.out.id).out).toBe("not_alive");
    void created;
  });

  it("keepAlive false: interrupted → completed, no failed, no idle, the record is terminal", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: false } }));
    await tick();
    expect(await emitInterrupt(fp, m.out.id).out).toBe("interrupted");
    await tick();
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(1);
    expect(ofChannel(fp.emitted, "subagents:failed")).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(created[0]!.session.dispose).toHaveBeenCalled();
    expect(await emitInterrupt(fp, m.out.id).out).toBe("not_alive");
  });

  it("from the started handler (keep-alive): the prompt is never sent, completed 'Run interrupted.', idle {aborted:true}, the skipped prompt is delivered before a later steer", async () => {
    const created = installSessions();
    const fp = await lead();
    let id = "";
    let out: Promise<any> | undefined;
    once(fp, "subagents:started", () => {
      out = emitInterrupt(fp, id).out;
    });
    const m = emitSpawn(fp);
    id = m.out.id;
    await tick();
    expect(await out).toBe("interrupted");
    expect(created[0]!.session.prompt).not.toHaveBeenCalled();
    expect(ofChannel(fp.emitted, "subagents:completed")).toEqual([expect.objectContaining({ result: "Run interrupted." })]);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([expect.objectContaining({ run: 1, aborted: true })]);
    expect(await emitSteer(fp, id, "n").out).toBe("started");
    await tick();
    expect(created[0]!.prompts).toHaveLength(1);
    expect(created[0]!.prompts[0]).toMatch(/^<task>\ndo it\n<\/task>\n\nn$/);
    created[0]!.finish();
    await tick();
  });

  it("from the started handler without keep-alive: completed, no idle, terminal, the model is never called", async () => {
    const created = installSessions();
    const fp = await lead();
    let id = "";
    once(fp, "subagents:started", () => void emitInterrupt(fp, id));
    const m = emitSpawn(fp, spawnFields({ managed: { owner: "o", keepAlive: false } }));
    id = m.out.id;
    await tick();
    expect(created[0]!.session.prompt).not.toHaveBeenCalled();
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(1);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([]);
    expect(phaseOf(id)).toBe("terminal");
  });

  it("an interrupt landing inside session.prompt before pi's run starts aborts on the first agent_start", async () => {
    const created: FakeHandle[] = [];
    let landed: Promise<any> | undefined;
    let id = "";
    createAgentSessionMock.mockReset();
    createAgentSessionMock.mockImplementation(async (opts: any) => {
      const h = makeFakeSession(opts, { agentStart: true });
      h.beforeAgentStart = () => {
        landed = emitInterrupt(fp, id).out; // inside prompt(), before the run is active: pi's abort() is a no-op here
      };
      created.push(h);
      return { session: h.session };
    });
    const fp = await lead();
    const m = emitSpawn(fp);
    id = m.out.id;
    await tick();
    expect(await landed).toBe("interrupted");
    expect(created[0]!.session.abort).toHaveBeenCalledTimes(2); // the no-op one, then the one on agent_start
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(1);
    expect(ofChannel(fp.emitted, "subagents:failed")).toEqual([]);
    expect(ofChannel(fp.emitted, "subagents:idle")).toEqual([expect.objectContaining({ aborted: true })]);
  });
});

describe("interrupt cancels a continue that awaits its slot", () => {
  it("interrupt right after a started steer: interrupted, idle {run:2, aborted:true}, no started/completed/failed, m back in the inbox; a later steer n starts run 3 with m before n; idle runs 1,2,3", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    const startedBefore = ofChannel(fp.emitted, "subagents:started").length;
    const completedBefore = ofChannel(fp.emitted, "subagents:completed").length;
    const steer = emitSteer(fp, m.out.id, "m");
    const interrupt = emitInterrupt(fp, m.out.id); // before subagents:started for run 2
    expect(await steer.out).toBe("started");
    expect(await interrupt.out).toBe("interrupted");
    await tick();
    expect(ofChannel(fp.emitted, "subagents:idle").map((e) => [e.run, e.aborted === true])).toEqual([[1, false], [2, true]]);
    expect(ofChannel(fp.emitted, "subagents:started")).toHaveLength(startedBefore);
    expect(ofChannel(fp.emitted, "subagents:completed")).toHaveLength(completedBefore);
    expect(ofChannel(fp.emitted, "subagents:failed")).toEqual([]);
    expect(created[0]!.prompts).toHaveLength(1); // m was not started and is not drained
    expect(await emitSteer(fp, m.out.id, "n").out).toBe("started");
    await tick();
    expect(created[0]!.prompts[1]).toBe("m\n\nn");
    created[0]!.finish();
    await tick();
    expect(ofChannel(fp.emitted, "subagents:idle").map((e) => e.run)).toEqual([1, 2, 3]);
  });

  it("a stop after the aborted re-park → disposed with discardedMessages 1", async () => {
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    const steer = emitSteer(fp, m.out.id, "m");
    const interrupt = emitInterrupt(fp, m.out.id);
    await steer.out;
    await interrupt.out;
    await tick();
    stopAgent(fp, m.out.agentId);
    await tick();
    expect(ofChannel(fp.emitted, "subagents:disposed")).toEqual([expect.objectContaining({ reason: "cancel", discardedMessages: 1 })]);
  });

  it("interrupting a queued continue → interrupted and the child does not take the slot when it frees", async () => {
    writeConfig({ maxConcurrent: 1 });
    const created = installSessions();
    const fp = await lead();
    const m = emitSpawn(fp);
    await tick();
    created[0]!.finish();
    await tick();
    emitSpawn(fp); // occupies the slot
    await tick();
    expect(await emitSteer(fp, m.out.id, "m").out).toBe("queued");
    expect(await emitInterrupt(fp, m.out.id).out).toBe("interrupted");
    created[1]!.finish();
    await tick();
    expect(created[0]!.prompts).toHaveLength(1);
    expect(phaseOf(m.out.id)).toBe("idle");
    expect(ofChannel(fp.emitted, "subagents:idle").filter((e) => e.agentId === m.out.agentId).at(-1)).toMatchObject({ aborted: true });
  });
});

// ─── 11. same-tick settle (consumer 1.12) ────────────────────────────────

describe("same-tick settle", () => {
  it.each([
    ["completed", undefined],
    ["failed", { stopReason: "error", errorMessage: "boom", content: [] }],
  ])("a keep-alive %s run: a microtask queued in the handler already sees idle for the same run", async (channel, final) => {
    const created = installSessions();
    const fp = await lead();
    emitSpawn(fp);
    const seen: number[] = [];
    fp.pi.events.on(`subagents:${channel}`, () => {
      queueMicrotask(() => seen.push(ofChannel(fp.emitted, "subagents:idle").filter((e) => e.run === 1).length));
    });
    await tick();
    created[0]!.finish(final);
    await tick();
    expect(seen).toEqual([1]);
  });

  it("an interrupted run keeps the pattern; a terminal run emits no idle", async () => {
    const created = installSessions();
    const fp = await lead();
    const a = emitSpawn(fp);
    const b = emitSpawn(fp, spawnFields({ managed: { owner: "o" } }));
    const seen: Array<[string, number]> = [];
    fp.pi.events.on("subagents:completed", (d: any) => {
      queueMicrotask(() => seen.push([d.agentId, ofChannel(fp.emitted, "subagents:idle").filter((e) => e.agentId === d.agentId).length]));
    });
    await tick();
    await emitInterrupt(fp, a.out.id).out;
    created[1]!.finish();
    await tick();
    expect(seen).toEqual([[a.out.agentId, 1], [b.out.agentId, 0]]);
  });
});

// ─── 12. typed helpers ───────────────────────────────────────────────────

describe("typed helpers", () => {
  it("return the same out as raw emits, and undefined when nobody answers", async () => {
    const created = installSessions();
    const fp = await lead();
    const bare = fakePi(); // no extension activated on this bus
    expect(querySubagentCapabilities(fp.pi)).toEqual(emitCaps(fp).out);
    expect(querySubagentCapabilities(bare.pi)).toBeUndefined();
    const spawned = requestSubagentSpawn(fp.pi, spawnFields());
    expect(spawned).toMatchObject({ ok: true, status: "running" });
    expect(requestSubagentSpawn(bare.pi, spawnFields())).toBeUndefined();
    await tick();
    const id = (spawned as { id: string }).id;
    expect(await requestSubagentSteer(fp.pi, id, "hi", "followUp")).toBe("queued");
    expect(await requestSubagentInterrupt(fp.pi, id)).toBe("interrupted");
    expect(requestSubagentSteer(bare.pi, id, "hi")).toBeUndefined();
    expect(requestSubagentInterrupt(bare.pi, id)).toBeUndefined();
    await tick();
    expect(created[0]!.queued).toEqual(["followUp:hi"]);
  });

  it("the package entry exports the contract constants, helpers and channel names", async () => {
    const api = await import("../index.js");
    expect(api.SUBAGENTS_BUS_API_VERSION).toBe(1);
    expect(api.SUBAGENTS_BUS_FEATURES).toEqual(["spawn", "steer", "managed", "loader", "loader_skills", "interrupt", "cwd_scope"]);
    for (const name of ["querySubagentCapabilities", "requestSubagentSpawn", "requestSubagentSteer", "requestSubagentInterrupt"]) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe("function");
    }
    expect(api.SUBAGENT_CHANNELS).toMatchObject({
      capabilities: "subagents:capabilities",
      spawn: "subagents:spawn",
      steerRequest: "subagents:steer_request",
      interruptRequest: "subagents:interrupt_request",
    });
  });
});

// ─── the consumer's recorded-contract scenarios (agent-teams `inproc-contract.test.ts`, live-upstream suite) ───

describe("consumer contract scenarios", () => {
  const minimalPi = () => {
    const bus = createFakeBus();
    // the consumer's own fake pi: a bus, no-op lifecycle hooks, no sendMessage / appendEntry
    const pi: any = {
      events: { emit: (c: string, d: unknown) => bus.emit(c, d), on: (c: string, h: (d: any) => void) => bus.handlers.set(c, [...(bus.handlers.get(c) ?? []), h]) },
      on() {},
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
    };
    return { pi, bus };
  };

  it("activates on the consumer's minimal fake pi and answers the capability handshake", () => {
    const { pi } = minimalPi();
    activate(pi);
    const q: { out?: any } = {};
    pi.events.emit("subagents:capabilities", q);
    expect(q.out.apiVersion).toBe(1);
    expect(Number.isInteger(q.out.limits.maxConcurrent) && q.out.limits.maxConcurrent > 0).toBe(true);
  });

  it("the package activated twice on one bus: one reply for spawn; unknown ids leave out unset", () => {
    const { pi } = minimalPi();
    activate(pi);
    activate(pi);
    let writes = 0;
    let out: unknown;
    const req: any = { request: spawnFields() };
    Object.defineProperty(req, "out", { get: () => out, set: (v) => ((out = v), writes++) });
    pi.events.emit("subagents:spawn", req);
    expect(writes).toBe(1);
    expect(out).toMatchObject({ ok: false, reason: "no_context" }); // a spawn before any ExtensionContext
    const steer: any = { id: "bg-none", message: "m" };
    pi.events.emit("subagents:steer_request", steer);
    expect(steer.out).toBeUndefined();
    const interrupt: any = { id: "bg-none" };
    pi.events.emit("subagents:interrupt_request", interrupt);
    expect(interrupt.out).toBeUndefined();
  });

  it("stop of an unknown agentId emits nothing but the stop itself", () => {
    const fp = fakePi();
    activate(fp.pi);
    const before = fp.emitted.length;
    fp.pi.events.emit("subagents:stop", { agentId: "agent-none" });
    expect(fp.emitted.slice(before).map((e) => e.channel)).toEqual(["subagents:stop"]);
  });
});
