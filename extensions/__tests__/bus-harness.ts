/**
 * Shared harness of the bus-API tests (`bus-api*.test.ts`): a fake `pi` with a synchronous event bus, fake child
 * sessions that mirror pi's `AgentSession` (`abort()` is a no-op without an active run), a recording stand-in for
 * pi's `DefaultResourceLoader`, and temp agent/cwd dirs. Test files mock the SDK with
 * importing this module BEFORE `../agent.js` (it registers the SDK mock itself).
 *
 * See change: add-agent-teams-bus-api.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";

import { invalidateSettingsCache } from "../settings.js";


const hoisted = vi.hoisted(() => {
  const env = { agentDir: "", cwd: "" };
  const loaders: any[] = [];
  const discovery = { skills: [] as unknown[], errors: [] as Array<{ path: string; error: string }> };
  class MockResourceLoader {
    errors: Array<{ path: string; error: string }> = [];
    skills: unknown[] = [];
    constructor(public opts: Record<string, any>) {
      loaders.push(this);
    }
    async reload(): Promise<void> {
      this.errors.push(...discovery.errors);
      const factories = (this.opts.extensionFactories ?? []) as Array<unknown>;
      factories.forEach((f, i) => {
        const fn = typeof f === "function" ? f : (f as { factory: () => void }).factory;
        try {
          fn();
        } catch (err) {
          this.errors.push({ path: `<inline:${i + 1}>`, error: err instanceof Error ? err.message : String(err) });
        }
      });
      if (typeof this.opts.skillsOverride === "function") {
        // pi calls it synchronously in reload and uses its result as the skill set
        this.skills = this.opts.skillsOverride({ skills: [...discovery.skills], diagnostics: [] }).skills;
      }
    }
    getExtensions(): { extensions: unknown[]; errors: Array<{ path: string; error: string }>; runtime: object } {
      return { extensions: [], errors: this.errors, runtime: {} };
    }
  }
  return { env, loaders, discovery, MockResourceLoader, createAgentSessionMock: vi.fn() };
});

export const env = hoisted.env;
export const createAgentSessionMock = hoisted.createAgentSessionMock;
/** Every loader the code under test constructed, in order. */
export const loaders: Array<InstanceType<typeof hoisted.MockResourceLoader>> = hoisted.loaders;
/** What the stand-in loader "discovers" for `skillsOverride`. */
export const discovery = hoisted.discovery;
export const MockResourceLoader = hoisted.MockResourceLoader;

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => hoisted.env.agentDir,
  defineTool: <T,>(t: T) => t,
  createAgentSession: hoisted.createAgentSessionMock,
  DefaultResourceLoader: hoisted.MockResourceLoader,
  DefaultPackageManager: class {
    list() {
      return [];
    }
  },
  SettingsManager: { create: vi.fn(() => ({ getDefaultProjectTrust: () => "ask" })) },
  SessionManager: { inMemory: vi.fn() },
  ProjectTrustStore: class {
    get() {
      return null;
    }
  },
  hasTrustRequiringProjectResources: () => false,
  parseFrontmatter: (raw: string) => {
    // tiny stand-in: `---\nkey: value\n---\nbody`, enough for `prompt:` / `tools:` blocks
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
    if (!m) return { frontmatter: {}, body: raw };
    const fm: Record<string, unknown> = {};
    for (const line of m[1]!.split("\n")) {
      const kv = /^(\w+):\s*(.*)$/.exec(line);
      if (kv) fm[kv[1]!] = kv[2];
    }
    return { frontmatter: fm, body: m[2] ?? "" };
  },
}));

export function setupDirs(): void {
  env.agentDir = mkdtempSync(join(tmpdir(), "pi-bus-agentdir-"));
  env.cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-bus-cwd-")));
  loaders.length = 0;
  discovery.skills = [];
  discovery.errors = [];
  invalidateSettingsCache();
}

export function teardownDirs(): void {
  for (const d of [env.agentDir, env.cwd]) if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
}

export function writeConfig(patch: Record<string, unknown>): void {
  const dir = join(env.agentDir, "extensions", "pi-dashboard-subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(patch), "utf-8");
  invalidateSettingsCache();
}

export async function tick(n = 40): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// ─── fake pi on a (shared) synchronous bus ───────────────────────────────

export type Emitted = { channel: string; data: any };
type Handler = (d: any) => void;

export interface FakeBus {
  handlers: Map<string, Handler[]>;
  emitted: Emitted[];
  emit(channel: string, data: unknown): void;
}

export function createFakeBus(): FakeBus {
  const handlers = new Map<string, Handler[]>();
  const emitted: Emitted[] = [];
  return {
    handlers,
    emitted,
    emit(channel, data) {
      emitted.push({ channel, data: data as any });
      for (const h of [...(handlers.get(channel) ?? [])]) h(data);
    },
  };
}

export interface FakePi {
  pi: any;
  bus: FakeBus;
  emitted: Emitted[];
  tools: any[];
  tool(name: string): any;
  /** Fire a lifecycle event (`session_start`, `session_shutdown`, …) with `ctx` on every registered handler. */
  fire(event: string, payload?: unknown, ctx?: unknown): Promise<void>;
  /** Like `fire`, but every handler runs synchronously (callable from inside an event handler). */
  fireSync(event: string, payload?: unknown, ctx?: unknown): void;
  /** Runtime invalidated by pi: `events.emit` / `events.on` throw (as pi's `assertActive`). */
  invalidate(message?: string): void;
}

export function fakePi(bus: FakeBus = createFakeBus()): FakePi {
  const lifecycle = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
  const tools: any[] = [];
  let stale: string | undefined;
  const pi: any = {
    events: {
      emit: vi.fn((channel: string, data: any) => {
        if (stale) throw new Error(stale);
        bus.emit(channel, data);
      }),
      on: vi.fn((channel: string, h: Handler) => {
        if (stale) throw new Error(stale);
        bus.handlers.set(channel, [...(bus.handlers.get(channel) ?? []), h]);
        return () => bus.handlers.set(channel, (bus.handlers.get(channel) ?? []).filter((x) => x !== h));
      }),
    },
    registerTool: (t: any) => tools.push(t),
    on: (event: string, h: (e: unknown, c: unknown) => unknown) => {
      lifecycle.set(event, [...(lifecycle.get(event) ?? []), h]);
    },
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
  return {
    pi,
    bus,
    emitted: bus.emitted,
    tools,
    tool: (name) => tools.find((t) => t.name === name),
    async fire(event, payload = {}, ctx = {}) {
      for (const h of lifecycle.get(event) ?? []) await h(payload, ctx);
    },
    fireSync(event, payload = {}, ctx = {}) {
      for (const h of lifecycle.get(event) ?? []) void h(payload, ctx);
    },
    invalidate(message = "This extension ctx is stale after session replacement or reload.") {
      stale = message;
    },
  };
}

export const makeCtx = (over: Record<string, unknown> = {}): any => ({ cwd: env.cwd, isIdle: () => true, ...over });

// ─── fake child sessions ─────────────────────────────────────────────────

export interface FakeHandle {
  session: any;
  opts: any;
  emit(e: any): void;
  /** End the current run with a final assistant message (no-op without an active run, like pi's `abort()`). */
  finish(final?: any): void;
  runs(): number;
  /** Every prompt text passed to `session.prompt`, in order. */
  prompts: string[];
  /** Steer / follow-up texts, in call order (`steer:` / `followUp:` prefixed). */
  queued: string[];
  /** Text of the partial assistant message an `abort()` leaves behind. */
  abortText: string;
  /** Runs before pi's run becomes active (`agentStart` mode only): where an interrupt lands inside `prompt`. */
  beforeAgentStart?: () => void;
}

const ALL_TOOLS = ["Read", "Agent", "AgentControl"];

export function makeFakeSession(opts: any, extra: { tools?: string[]; agentStart?: boolean } = {}): FakeHandle {
  let listener: ((e: any) => void) | undefined;
  let resolve: (() => void) | undefined;
  let runs = 0;
  // pi's `abort()` is a no-op until the run is active; with `agentStart` the run activates at `agent_start`.
  let active = !extra.agentStart;
  const handle = { abortText: "" } as { abortText: string; beforeAgentStart?: () => void };
  const prompts: string[] = [];
  const queued: string[] = [];
  const emit = (e: any) => listener?.(e);
  const finish = (final?: any) => {
    if (!resolve) return;
    const r = resolve;
    resolve = undefined;
    emit({
      type: "message_end",
      message: final
        ? { role: "assistant", ...final }
        : { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `done ${runs}` }] },
    });
    r();
  };
  const custom = (opts?.customTools ?? []).map((t: any) => t.name);
  const session: any = {
    model: { id: "mock-model" },
    getActiveToolNames: () => [...(extra.tools ?? ALL_TOOLS), ...custom],
    setActiveToolsByName: vi.fn(),
    subscribe: (fn: any) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    prompt: vi.fn(
      (text: string) =>
        new Promise<void>((res) => {
          runs += 1;
          prompts.push(text);
          session.lastPrompt = text;
          resolve = res;
          if (extra.agentStart) {
            handle.beforeAgentStart?.();
            active = true;
            emit({ type: "agent_start" });
          }
        }),
    ),
    steer: vi.fn(async (m: string) => {
      queued.push(`steer:${m}`);
      return "queued";
    }),
    followUp: vi.fn(async (m: string) => {
      queued.push(`followUp:${m}`);
      return "queued";
    }),
    dispose: vi.fn(),
    abort: vi.fn(async () => {
      if (!active) return;
      finish({ stopReason: "aborted", content: handle.abortText ? [{ type: "text", text: handle.abortText }] : [] });
    }),
  };
  const out = { session, opts, emit, finish, runs: () => runs, prompts, queued } as unknown as FakeHandle;
  Object.defineProperty(out, "abortText", { get: () => handle.abortText, set: (v: string) => void (handle.abortText = v) });
  Object.defineProperty(out, "beforeAgentStart", { get: () => handle.beforeAgentStart, set: (v) => void (handle.beforeAgentStart = v) });
  return out;
}

/** Every fake child session of the current test, so `drainSessions` can end runs a failed test left holding a slot. */
const allHandles: FakeHandle[] = [];

/** End every still-running fake run (the semaphore is process-wide: a leaked slot would starve later tests). */
export async function drainSessions(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    for (const h of allHandles) h.finish();
    await tick();
  }
  allHandles.length = 0;
}

export function installSessions(extra: Parameters<typeof makeFakeSession>[1] = {}): FakeHandle[] {
  const created: FakeHandle[] = [];
  createAgentSessionMock.mockReset();
  createAgentSessionMock.mockImplementation(async (opts: any) => {
    const h = makeFakeSession(opts, extra);
    created.push(h);
    allHandles.push(h);
    return { session: h.session };
  });
  return created;
}

export const ofChannel = (emitted: Emitted[], ch: string): any[] => emitted.filter((e) => e.channel === ch).map((e) => e.data);
export const text = (res: any): string => res.content.map((c: any) => c.text).join("\n");

/** A valid spawn request (consumer shape). */
export function spawnFields(over: Record<string, unknown> = {}): any {
  return {
    subagent_type: "teammate",
    description: "bob - task",
    prompt: "do it",
    inline: true,
    isolated: true,
    ask: false,
    managed: { owner: "agent-teams", keepAlive: true },
    ...over,
  };
}

/** Emit `subagents:spawn` on `fp` and return the payload (the reply is `payload.out`). */
export function emitSpawn(fp: FakePi, request: unknown = spawnFields()): { request: any; out?: any } {
  const payload: { request: unknown; out?: any } = { request };
  fp.pi.events.emit("subagents:spawn", payload);
  return payload as { request: any; out?: any };
}

export function emitSteer(fp: FakePi, id: unknown, message: unknown = "m", mode?: unknown): { out?: Promise<any> } {
  const payload: { id: unknown; message: unknown; mode?: unknown; out?: Promise<any> } = { id, message, ...(mode !== undefined ? { mode } : {}) };
  fp.pi.events.emit("subagents:steer_request", payload);
  return payload;
}

export function emitInterrupt(fp: FakePi, id: unknown): { out?: Promise<any> } {
  const payload: { id: unknown; out?: Promise<any> } = { id };
  fp.pi.events.emit("subagents:interrupt_request", payload);
  return payload;
}

export function emitCaps(fp: FakePi): { out?: any } {
  const payload: { out?: any } = {};
  fp.pi.events.emit("subagents:capabilities", payload);
  return payload;
}

/** Reset the process-wide bus registry between cases. */
export function resetBusRegistry(): void {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-dashboard-subagents.bus")];
}
