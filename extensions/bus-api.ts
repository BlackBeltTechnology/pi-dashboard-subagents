/**
 * Bus request API for in-process extensions (change: add-agent-teams-bus-api).
 *
 * Another extension in the same pi runtime cannot share this extension's registries, so the only seam is a bus
 * request with a mutable payload that a handler fills synchronously (the `subagents:list` / `subagents:get`
 * pattern). This module owns:
 *   - the process-wide request registry on `globalThis[Symbol.for("pi-dashboard-subagents.bus")]` that picks the ONE
 *     activation answering each request (design D1, D6), tombstones for reloaded activations (D17) and liveness
 *     probes that retire activations of disposed sessions (D18);
 *   - the pure request validators with their bounds (D11);
 *   - `registerBusApi`: the four request handlers (`capabilities`, `spawn`, `steer_request`, `interrupt_request`).
 *
 * Run state (registries, orchestrator, context) stays per activation in the `activate` closure; handlers reach it
 * through `BusApiDeps`. Nothing here imports `agent.ts` (the spawn path is injected), so there is no import cycle.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { AgentControlRegistry, BusPhase } from "./agent.js";
import type { BackgroundRecord, BackgroundRegistry } from "./background.js";
import type { Orchestrator } from "./orchestration.js";
import type {
  BusInternalError,
  CapabilitiesQuery,
  CapabilitiesReply,
  InterruptReply,
  InterruptRequest,
  SpawnFailReason,
  SpawnReply,
  SpawnRequest,
  SpawnRequestFields,
  SteerOutcome,
  SteerReply,
  SteerRequest,
  SubagentsFeature,
} from "./hooks.js";
import { SUBAGENT_CHANNELS } from "./hooks.js";
import {
  getCwdScope,
  getMaxBackgroundPending,
  getMaxConcurrent,
  getMaxIdleBackground,
  MAX_CONCURRENT_CEILING,
} from "./settings.js";

// ─── Contract constants ──────────────────────────────────────────────────

/** `subagents:capabilities` `apiVersion`; the consumer gates on `>=`. */
export const SUBAGENTS_BUS_API_VERSION = 1;

/** Features reported when background is on (`[]` when it is off). */
export const SUBAGENTS_BUS_FEATURES: readonly SubagentsFeature[] = [
  "spawn",
  "steer",
  "managed",
  "loader",
  "loader_skills",
  "interrupt",
  "cwd_scope",
];

/** Largest timer delay in seconds that Node's `setTimeout` (2 147 483 647 ms) keeps. */
export const MAX_TIMER_SEC = 2_147_483;
/** Private channels of the registry: bus identity and liveness probes (outside the `subagents:` namespace). */
const BUS_JOIN_CHANNEL = "pi-dashboard-subagents:bus-join";
export const BUS_PROBE_CHANNEL = "pi-dashboard-subagents:bus-probe";
/** Newest tombstoned ids kept per process. */
export const TOMBSTONE_LIMIT = 1000;

const LIMITS = {
  subagentType: 128,
  description: 200,
  prompt: 200_000,
  owner: 128,
  model: 256,
  cwd: 4096,
  tools: 128,
  toolName: 128,
  factories: 16,
  appendEntries: 16,
  appendTotal: 64_000,
  skillPaths: 64,
  skillPath: 4096,
  id: 128,
  message: 200_000,
} as const;

const LOADER_KEYS: ReadonlySet<string> = new Set([
  "extensionFactories",
  "noExtensions",
  "noContextFiles",
  "appendSystemPrompt",
  "additionalSkillPaths",
  "skillsOverride",
  "noSkills",
]);

// ─── Validators (design D11) ─────────────────────────────────────────────

export interface Invalid {
  ok: false;
  reason: "invalid" | "unsupported";
  field: string;
  message: string;
}

const invalid = (field: string, message: string): Invalid => ({ ok: false, reason: "invalid", field, message });

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/** Required non-empty string of at most `max` UTF-16 code units. */
function checkString(field: string, v: unknown, max: number, opts: { empty?: boolean } = {}): Invalid | undefined {
  if (typeof v !== "string") return invalid(field, `${field} must be a string`);
  if (!opts.empty && v === "") return invalid(field, `${field} must not be empty`);
  if (v.length > max) return invalid(field, `${field} must be at most ${max} characters`);
  return undefined;
}

function checkTimer(field: string, v: unknown, min: "open" | "closed"): Invalid | undefined {
  const ok = typeof v === "number" && Number.isFinite(v) && (min === "open" ? v > 0 : v >= 0) && v <= MAX_TIMER_SEC;
  return ok ? undefined : invalid(field, `${field} must be a finite number ${min === "open" ? "> 0" : ">= 0"} and <= ${MAX_TIMER_SEC}`);
}

/** Array type, then its entry-count bound, then (only then) each entry. */
function checkStringArray(field: string, v: unknown, maxEntries: number, maxEntry: number): Invalid | undefined {
  if (!Array.isArray(v)) return invalid(field, `${field} must be an array of strings`);
  if (v.length > maxEntries) return invalid(field, `${field} must have at most ${maxEntries} entries`);
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i];
    if (typeof e !== "string" || e.length > maxEntry) return invalid(field, `${field} entries must be strings of at most ${maxEntry} characters`);
  }
  return undefined;
}

function checkLoader(loader: unknown): Invalid | { ok: true; value: Record<string, unknown> } {
  if (!isPlainObject(loader)) return invalid("loader", "loader must be an object");
  for (const key of Object.keys(loader)) {
    if (!LOADER_KEYS.has(key)) return { ok: false, reason: "unsupported", field: `loader.${key}`, message: `loader.${key} is not a supported loader option` };
  }
  const out: Record<string, unknown> = {};
  for (const key of LOADER_KEYS) {
    if (!Object.hasOwn(loader, key)) continue;
    const v = loader[key];
    const field = `loader.${key}`;
    if (v === undefined) continue;
    switch (key) {
      case "extensionFactories": {
        if (!Array.isArray(v)) return invalid(field, `${field} must be an array`);
        if (v.length > LIMITS.factories) return invalid(field, `${field} must have at most ${LIMITS.factories} entries`);
        for (let i = 0; i < v.length; i++) {
          const e: unknown = v[i];
          const okEntry =
            typeof e === "function" ||
            (e !== null && typeof e === "object" && typeof (e as { name?: unknown }).name === "string" && typeof (e as { factory?: unknown }).factory === "function");
          if (!okEntry) return invalid(field, `${field} entries must be functions or { name, factory }`);
        }
        break;
      }
      case "noExtensions":
      case "noContextFiles":
      case "noSkills":
        if (typeof v !== "boolean") return invalid(field, `${field} must be a boolean`);
        break;
      case "appendSystemPrompt": {
        const bad = checkStringArray(field, v, LIMITS.appendEntries, LIMITS.appendTotal);
        if (bad) return bad;
        if ((v as string[]).reduce((n, s) => n + s.length, 0) > LIMITS.appendTotal) return invalid(field, `${field} must total at most ${LIMITS.appendTotal} characters`);
        break;
      }
      case "additionalSkillPaths": {
        const bad = checkStringArray(field, v, LIMITS.skillPaths, LIMITS.skillPath);
        if (bad) return bad;
        break;
      }
      case "skillsOverride":
        if (typeof v !== "function") return invalid(field, `${field} must be a function`);
        break;
    }
    out[key] = v;
  }
  return { ok: true, value: out };
}

/**
 * Validate a `subagents:spawn` payload. Returns the first offending field in the D11 order (type before bound, an
 * array's length before its entries), or the normalized request (`managed.keepAlive` defaults to `false`).
 * Every read is a plain property read, so a hostile getter throws to the caller (the handler's guard).
 */
export function validateSpawnRequest(payload: unknown): Invalid | { ok: true; request: SpawnRequestFields } {
  const raw = isPlainObject(payload) ? payload.request : undefined;
  if (!isPlainObject(raw)) return invalid("request", "request must be an object");
  const subagentType = raw.subagent_type;
  let bad = checkString("subagent_type", subagentType, LIMITS.subagentType);
  if (bad) return bad;
  const description = raw.description;
  bad = checkString("description", description, LIMITS.description, { empty: true });
  if (bad) return bad;
  const prompt = raw.prompt;
  bad = checkString("prompt", prompt, LIMITS.prompt);
  if (bad) return bad;
  const managed = raw.managed;
  if (!isPlainObject(managed)) return invalid("managed", "managed must be an object");
  const owner = managed.owner;
  bad = checkString("managed.owner", owner, LIMITS.owner);
  if (bad) return bad;
  const keepAlive = managed.keepAlive;
  if (keepAlive !== undefined && typeof keepAlive !== "boolean") return invalid("managed.keepAlive", "managed.keepAlive must be a boolean");
  const idleTtlSec = managed.idleTtlSec;
  if (idleTtlSec !== undefined && (bad = checkTimer("managed.idleTtlSec", idleTtlSec, "closed"))) return bad;
  const timeoutSec = raw.timeout_s;
  if (timeoutSec !== undefined && (bad = checkTimer("timeout_s", timeoutSec, "open"))) return bad;
  const cwd = raw.cwd;
  if (cwd !== undefined) {
    bad = checkString("cwd", cwd, LIMITS.cwd);
    if (bad) return bad;
    if ((cwd as string).trim() === "") return invalid("cwd", "cwd must not be blank");
  }
  const cwdScope = raw.cwdScope;
  if (cwdScope !== undefined && cwdScope !== "repo" && cwdScope !== "any") return invalid("cwdScope", 'cwdScope must be "repo" or "any"');
  const isolated = raw.isolated;
  if (isolated !== undefined && typeof isolated !== "boolean") return invalid("isolated", "isolated must be a boolean");
  const inline = raw.inline;
  if (inline !== undefined && typeof inline !== "boolean") return invalid("inline", "inline must be a boolean");
  const tools = raw.tools;
  if (tools !== undefined && (bad = checkStringArray("tools", tools, LIMITS.tools, LIMITS.toolName))) return bad;
  const ask = raw.ask;
  if (ask !== undefined && ask !== false) return invalid("ask", "ask must be false (or absent)");
  const model = raw.model;
  if (model !== undefined && (bad = checkString("model", model, LIMITS.model))) return bad;
  let loader: Record<string, unknown> | undefined;
  if (raw.loader !== undefined) {
    const l = checkLoader(raw.loader);
    if (!l.ok) return l;
    loader = l.value;
  }
  const request: SpawnRequestFields = {
    subagent_type: subagentType as string,
    description: description as string,
    prompt: prompt as string,
    managed: {
      owner: owner as string,
      keepAlive: keepAlive === true,
      ...(idleTtlSec !== undefined ? { idleTtlSec: idleTtlSec as number } : {}),
    },
    ...(model !== undefined ? { model: model as string } : {}),
    ...(cwd !== undefined ? { cwd: cwd as string } : {}),
    ...(cwdScope !== undefined ? { cwdScope } : {}),
    ...(inline !== undefined ? { inline } : {}),
    ...(isolated !== undefined ? { isolated } : {}),
    ...(tools !== undefined ? { tools: tools as string[] } : {}),
    ...(ask !== undefined ? { ask } : {}),
    ...(timeoutSec !== undefined ? { timeout_s: timeoutSec as number } : {}),
    ...(loader !== undefined ? { loader: loader as SpawnRequestFields["loader"] } : {}),
  };
  return { ok: true, request };
}

/** Validate a `subagents:steer_request` payload (flat keys). */
export function validateSteerRequest(
  payload: unknown,
): Invalid | { ok: true; id: string; message: string; mode: "steer" | "followUp" } {
  const p = (payload ?? {}) as Record<string, unknown>;
  const id = p.id;
  let bad = checkString("id", id, LIMITS.id);
  if (bad) return bad;
  const message = p.message;
  bad = checkString("message", message, LIMITS.message);
  if (bad) return bad;
  const mode = p.mode;
  if (mode !== undefined && mode !== "steer" && mode !== "followUp") return invalid("mode", 'mode must be "steer" or "followUp"');
  return { ok: true, id: id as string, message: message as string, mode: mode ?? "steer" };
}

/** Validate a `subagents:interrupt_request` payload (flat keys). */
export function validateInterruptRequest(payload: unknown): Invalid | { ok: true; id: string } {
  const id = ((payload ?? {}) as Record<string, unknown>).id;
  const bad = checkString("id", id, LIMITS.id);
  return bad ?? { ok: true, id: id as string };
}

// ─── Process-wide request registry (design D1, D17, D18) ─────────────────

export const BUS_REGISTRY_KEY: unique symbol = Symbol.for("pi-dashboard-subagents.bus") as never;

/** Owner-side dispatch of an id request on one of its own managed children. */
export type OwnerSteer = (id: string, message: string, mode: "steer" | "followUp") => Promise<SteerReply>;
export type OwnerInterrupt = (id: string) => Promise<InterruptReply>;

export interface BusActivation {
  /** Identity of the activation (never compared by value). */
  readonly token: object;
  busId: string | undefined;
  /** Mirrors the activation's captured `ExtensionContext` (design D2). */
  hasContext: boolean;
  /** Background on: the activation owns a registry and an orchestrator. */
  hasRegistry: boolean;
  /** Set at the start of `session_shutdown`. */
  disposed: boolean;
  /** `false` once pi invalidated the activation's extension runtime. */
  probe(): boolean;
  /** Finds or mints the bus id (lazily: `activate` itself emits nothing on the bus). */
  join?: () => string;
  steer: OwnerSteer;
  interrupt: OwnerInterrupt;
  /** Bus phase of one of its managed children (diagnostics and tests). */
  phase?: (id: string) => BusPhase | undefined;
}

export interface BusRegistry {
  activations: BusActivation[];
  /** Bus-spawned short id → owner token. */
  managedIds: Map<string, object>;
  /** Ids of removed activations, insertion-ordered, bounded to {@link TOMBSTONE_LIMIT}. */
  tombstones: Map<string, true>;
}

/** The registry, created on first use. Resolved from `globalThis` on every call. */
export function getBusRegistry(): BusRegistry {
  const g = globalThis as Record<symbol, unknown>;
  let reg = g[BUS_REGISTRY_KEY] as BusRegistry | undefined;
  if (!reg) {
    reg = { activations: [], managedIds: new Map(), tombstones: new Map() };
    g[BUS_REGISTRY_KEY] = reg;
  }
  return reg;
}

export interface BusActivationInit {
  busId?: string | undefined;
  join?: () => string;
  hasContext: boolean;
  hasRegistry: boolean;
  probe(): boolean;
  steer?: OwnerSteer;
  interrupt?: OwnerInterrupt;
  phase?: (id: string) => BusPhase | undefined;
}

const notOwned = (): Promise<never> => Promise.reject(new Error("no managed child"));

/** Add an activation to the registry (its entry is the handle for all later state changes). */
export function addActivation(init: BusActivationInit): BusActivation {
  const entry: BusActivation = {
    token: {},
    busId: init.busId,
    ...(init.join ? { join: init.join } : {}),
    hasContext: init.hasContext,
    hasRegistry: init.hasRegistry,
    disposed: false,
    probe: init.probe,
    steer: init.steer ?? notOwned,
    interrupt: init.interrupt ?? notOwned,
    ...(init.phase ? { phase: init.phase } : {}),
  };
  getBusRegistry().activations.push(entry);
  return entry;
}

/** Remove an activation and turn its managed ids into bounded tombstones. */
export function retire(token: object): void {
  const reg = getBusRegistry();
  const i = reg.activations.findIndex((a) => a.token === token);
  if (i >= 0) reg.activations.splice(i, 1);
  for (const [id, owner] of [...reg.managedIds]) {
    if (owner !== token) continue;
    reg.managedIds.delete(id);
    reg.tombstones.set(id, true);
  }
  while (reg.tombstones.size > TOMBSTONE_LIMIT) {
    const oldest = reg.tombstones.keys().next().value as string;
    reg.tombstones.delete(oldest);
  }
}

/** Retire every listed activation whose liveness probe fails. Runs first on every registry access. */
function prune(): void {
  for (const a of [...getBusRegistry().activations]) {
    let alive = false;
    try {
      alive = a.probe();
    } catch {
      alive = false;
    }
    if (!alive) retire(a.token);
  }
}

/** Resolve the bus id of every listed activation that has none yet. A failing join retires the entry. */
function resolveBuses(): void {
  for (const a of [...getBusRegistry().activations]) {
    if (a.busId !== undefined || !a.join) continue;
    try {
      a.busId = a.join();
    } catch {
      retire(a.token);
    }
  }
}

/**
 * Every registry access starts here: retire activations whose liveness probe fails (design D18), then resolve the
 * bus ids that are still unknown. Nothing runs at `activate` time, so activation emits nothing on any bus.
 */
export function refresh(): void {
  prune();
  resolveBuses();
}

let busSeq = 0;

/**
 * A lazy bus joiner for `pi`. `pi.events` is a per-extension wrapper, so its identity does not name the bus: every
 * joiner answers a private join emit with its own id (minted on demand), so activations that share an underlying
 * bus agree on one. Subscribes at creation; emits only when the returned function is first called.
 */
export function createBusJoiner(pi: ExtensionAPI): () => string {
  const bus = (pi as { events?: { on?: (c: string, h: (d: unknown) => void) => unknown; emit?: (c: string, d: unknown) => void } }).events;
  let own: string | undefined;
  let joining = false;
  const mint = (): string => `bus-${++busSeq}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    bus?.on?.(BUS_JOIN_CHANNEL, (d) => {
      const p = d as { busId?: string } | undefined;
      if (joining || !p || typeof p !== "object" || p.busId !== undefined) return;
      p.busId = own ??= mint();
    });
  } catch {
    /* an unusable bus: this activation is alone on its own */
  }
  return () => {
    if (own !== undefined) return own;
    const probe: { busId?: string } = {};
    joining = true;
    try {
      bus?.emit?.(BUS_JOIN_CHANNEL, probe);
    } finally {
      joining = false;
    }
    own = typeof probe.busId === "string" ? probe.busId : mint();
    return own;
  };
}

/** Find or mint the bus id of `pi` now (tests and one-off callers). */
export function joinBus(pi: ExtensionAPI): string {
  return createBusJoiner(pi)();
}

const onBus = (busId: string | undefined): BusActivation[] => getBusRegistry().activations.filter((a) => a.busId === busId);
const isCapable = (a: BusActivation): boolean => a.hasContext && a.hasRegistry && !a.disposed;

/** The activation that answers `subagents:spawn`: the first capable one, else the first on the bus. */
export function spawnAnswererNow(busId: string | undefined): BusActivation | undefined {
  const list = onBus(busId);
  return list.find(isCapable) ?? list[0];
}
export function pickSpawnAnswerer(busId: string | undefined): BusActivation | undefined {
  refresh();
  return spawnAnswererNow(busId);
}

/** The activation that answers `subagents:capabilities`: the first with a registry that is not disposed, else the first. */
export function capabilitiesAnswererNow(busId: string | undefined): BusActivation | undefined {
  const list = onBus(busId);
  return list.find((a) => a.hasRegistry && !a.disposed) ?? list[0];
}
export function pickCapabilitiesAnswerer(busId: string | undefined): BusActivation | undefined {
  refresh();
  return capabilitiesAnswererNow(busId);
}

/** The claimer of an id request, picked from activation state alone: the first non-disposed, else the first. */
export function idAnswererNow(busId: string | undefined): BusActivation | undefined {
  const list = onBus(busId);
  return list.find((a) => !a.disposed) ?? list[0];
}
export function pickIdAnswerer(busId: string | undefined): BusActivation | undefined {
  refresh();
  return idAnswererNow(busId);
}

/** Step 1 of the spawn order is bus-wide: does any activation on the bus have a background registry? */
export function busHasRegistryNow(busId: string | undefined): boolean {
  return onBus(busId).some((a) => a.hasRegistry);
}
export function busHasRegistry(busId: string | undefined): boolean {
  refresh();
  return busHasRegistryNow(busId);
}

export type OwnerLookup = { kind: "owner"; activation: BusActivation } | { kind: "not_alive" } | { kind: "not_found" };

/** Who owns the exact managed `id` as seen from `busId`. */
export function lookupOwnerNow(busId: string | undefined, id: string): OwnerLookup {
  const reg = getBusRegistry();
  const list = onBus(busId);
  if (list.length > 0 && list.every((a) => a.disposed)) return { kind: "not_alive" };
  const token = reg.managedIds.get(id);
  if (token) {
    const owner = reg.activations.find((a) => a.token === token);
    if (owner && owner.busId === busId) return owner.disposed ? { kind: "not_alive" } : { kind: "owner", activation: owner };
    return { kind: "not_found" };
  }
  return reg.tombstones.has(id) ? { kind: "not_alive" } : { kind: "not_found" };
}
export function lookupOwner(busId: string | undefined, id: string): OwnerLookup {
  refresh();
  return lookupOwnerNow(busId, id);
}

/** Whether a freshly drawn managed id is already in use by a live or removed activation. */
export function isManagedIdTaken(id: string): boolean {
  const reg = getBusRegistry();
  return reg.managedIds.has(id) || reg.tombstones.has(id);
}

// ─── Owner side: steer / interrupt of one's own managed children (design D7) ──

export interface BusOwnerOps {
  steer: OwnerSteer;
  interrupt: OwnerInterrupt;
  /** The bus phase of one of this activation's managed children (diagnostics and tests). */
  phase(id: string): BusPhase | undefined;
}

/**
 * Steer and interrupt of this activation's managed children, by bus phase. Only managed children are addressable:
 * the exact short `id` (never a prefix or `agentId`). Each function runs its phase dispatch synchronously up to its
 * first await, so a request issued from a `subagents:*` handler sees the phase of that very moment.
 */
export function createOwnerOps(d: {
  pi: ExtensionAPI;
  background: BackgroundRegistry;
  controls: AgentControlRegistry;
  orchestrator: Orchestrator;
}): BusOwnerOps {
  const find = (id: string): BackgroundRecord | undefined => d.background.list().find((r) => r.id === id && r.managed !== undefined);
  const announce = (rec: BackgroundRecord, mode: "steer" | "followUp", result: SteerOutcome): SteerOutcome => {
    try {
      d.pi.events?.emit("subagents:steer", { id: rec.id, agentId: rec.agentId, mode, result });
    } catch {
      /* a broken bus never breaks a steer */
    }
    return result;
  };
  return {
    async steer(id, message, mode) {
      const rec = find(id);
      if (!rec) return "not_found";
      const ctl = d.controls.get(rec.agentId);
      switch (ctl?.busPhase?.() ?? "terminal") {
        case "queued":
          return announce(rec, mode, "not_started");
        case "prompting": {
          const r = await d.orchestrator.steer(rec, message, mode); // emits `subagents:steer` itself
          return r === "foreground" ? "not_alive" : r;
        }
        case "settling":
          // Keep-alive: delivered once, in order, when the child parks. Otherwise the session is about to be disposed.
          if (!rec.managed?.keepAlive) return announce(rec, mode, "not_alive");
          (rec.inbox ??= []).push(message);
          return announce(rec, mode, "queued");
        case "idle": {
          const inbox = rec.inbox ?? [];
          rec.inbox = [];
          const started = d.orchestrator.continueRun(rec, [...inbox, message]);
          if (started === undefined) rec.inbox = inbox;
          return announce(rec, mode, started ?? "not_alive");
        }
        case "pending-slot":
          return announce(rec, mode, ctl?.appendPending?.(message) ? "queued" : "not_alive");
        default:
          return announce(rec, mode, "not_alive");
      }
    },
    async interrupt(id) {
      const rec = find(id);
      if (!rec) return "not_found";
      return d.controls.get(rec.agentId)?.interrupt?.() ?? "not_alive";
    },
    phase(id) {
      const rec = find(id);
      return rec ? (d.controls.get(rec.agentId)?.busPhase?.() ?? "terminal") : undefined;
    },
  };
}

// ─── Handlers ────────────────────────────────────────────────────────────

/** What the handlers need from the activation that owns them. */
export interface BusApiDeps {
  pi: ExtensionAPI;
  /** Background on: this activation owns a registry and an orchestrator. */
  hasRegistry: boolean;
  /** Live settings getters for `limits`. */
  limits?: () => CapabilitiesReply["limits"];
  /** Step 3: the error text when `model` does not resolve, else undefined. */
  checkModel?: (ref: string) => string | undefined;
  /**
   * Steps 5-7: cwd, veto, mint, start. `registerId` records the minted id as owned by this activation BEFORE the
   * child announces itself, so a handler of `subagents:created` can already steer it.
   */
  runSpawn?: (request: SpawnRequestFields, ctx: unknown, registerId: (id: string) => void) => SpawnReply;
  /** This activation's managed children. */
  owner?: BusOwnerOps;
}

export interface BusApi {
  /** The registry entry of this activation. */
  readonly activation: BusActivation;
  /** Capture (or refresh) the latest extension context. */
  setContext(ctx: unknown): void;
  /** Mark shutdown: drop the context and mark the activation disposed. */
  shutdown(): void;
  /** Remove the activation from the registry (end of `session_shutdown`). */
  retire(): void;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const internalError = (err: unknown): BusInternalError => ({ ok: false, reason: "internal_error", message: errorMessage(err) });

/** The limits reported by `subagents:capabilities`, read from settings at query time (design D10). */
export function readLimits(): CapabilitiesReply["limits"] {
  const maxConcurrent = getMaxConcurrent();
  return {
    maxConcurrent: maxConcurrent === 0 ? MAX_CONCURRENT_CEILING : maxConcurrent,
    maxBackgroundPending: getMaxBackgroundPending(),
    maxIdleBackground: getMaxIdleBackground(),
    cwdScope: getCwdScope(),
  };
}

/** pi's stale-context error (a captured context after reload or session replacement). */
const isStaleError = (err: unknown): boolean => /\bstale\b/i.test(errorMessage(err));

/**
 * Subscribe the four request channels for one activation. Every handler acts only while `out` is unset and sets it
 * synchronously (design D6); the registry decides which activation answers.
 */
export function registerBusApi(deps: BusApiDeps): BusApi {
  const { pi } = deps;
  let ctx: unknown;
  const activation = addActivation({
    join: createBusJoiner(pi),
    hasContext: false,
    hasRegistry: deps.hasRegistry,
    probe: () => {
      try {
        (pi as { events?: { emit?: (c: string, d: unknown) => void } }).events?.emit?.(BUS_PROBE_CHANNEL, {});
        return true;
      } catch {
        return false;
      }
    },
    steer: (id, message, mode) => (deps.owner ? deps.owner.steer(id, message, mode) : Promise.resolve("not_found")),
    interrupt: (id) => (deps.owner ? deps.owner.interrupt(id) : Promise.resolve("not_found")),
    ...(deps.owner ? { phase: (id: string) => deps.owner!.phase(id) } : {}),
  });

  const listed = (): boolean => getBusRegistry().activations.includes(activation);
  /** A removed activation answers only when no listed activation shares its bus (design D1). */
  const aloneOnBus = (): boolean =>
    !listed() && (activation.busId === undefined ? getBusRegistry().activations.length === 0 : onBus(activation.busId).length === 0);
  /** Reading a captured context that pi has invalidated retires this activation, which then does not claim. */
  const retiredAsStale = (): boolean => {
    if (ctx === undefined || !listed()) return false;
    try {
      void (ctx as { cwd?: unknown }).cwd;
    } catch (err) {
      if (!isStaleError(err)) return false;
      activation.disposed = true;
      activation.hasContext = false;
      ctx = undefined;
      retire(activation.token);
      return true;
    }
    return false;
  };

  const on = (pi as { events?: { on?: (c: string, h: (d: unknown) => void) => unknown } }).events?.on;
  const subscribe = (channel: string, handler: (payload: Record<string, unknown>) => void): void => {
    if (typeof on !== "function") return;
    (pi as { events: { on: typeof on } }).events.on(channel, (payload) => {
      if (payload === null || typeof payload !== "object") return;
      try {
        handler(payload as Record<string, unknown>);
      } catch (err) {
        console.warn(`[pi-dashboard-subagents] ${channel} handler failed:`, errorMessage(err));
      }
    });
  };

  // subagents:capabilities
  subscribe(SUBAGENT_CHANNELS.capabilities, (payload) => {
    const q = payload as CapabilitiesQuery;
    if (q.out !== undefined) return;
    refresh();
    if (retiredAsStale()) return;
    if (!aloneOnBus() && capabilitiesAnswererNow(activation.busId) !== activation) return;
    try {
      q.out = {
        apiVersion: SUBAGENTS_BUS_API_VERSION,
        features: deps.hasRegistry ? [...SUBAGENTS_BUS_FEATURES] : [],
        limits: (deps.limits ?? readLimits)(),
      };
    } catch (err) {
      q.out = internalError(err);
    }
  });

  // subagents:spawn
  subscribe(SUBAGENT_CHANNELS.spawn, (payload) => {
    const req = payload as unknown as SpawnRequest;
    if (req.out !== undefined) return;
    refresh();
    if (retiredAsStale()) return;
    if (!aloneOnBus() && spawnAnswererNow(activation.busId) !== activation) return;
    try {
      // 1. no background registry anywhere on the bus (bus-wide: a transient missing context is not `unsupported`)
      if (!activation.hasRegistry && !busHasRegistryNow(activation.busId)) {
        req.out = { ok: false, reason: "unsupported", message: "background subagents are disabled (allowBackground: false)" };
        return;
      }
      // 2. envelope and fields
      const v = validateSpawnRequest(payload);
      if (!v.ok) {
        req.out = { ok: false, reason: v.reason, field: v.field, message: v.message };
        return;
      }
      // 3. model
      if (v.request.model !== undefined) {
        const bad = deps.checkModel?.(v.request.model);
        if (bad !== undefined) {
          req.out = { ok: false, reason: "invalid", field: "model", message: bad };
          return;
        }
      }
      // 4. context (an activation without a registry cannot spawn either)
      if (ctx === undefined || activation.disposed || !activation.hasRegistry || !deps.runSpawn) {
        req.out = { ok: false, reason: "no_context", message: "the subagents extension has no session context yet; retry after the next session event" };
        return;
      }
      // 5-7. cwd, veto, mint, start
      const reg = getBusRegistry();
      let minted: string | undefined;
      try {
        req.out = deps.runSpawn(v.request, ctx, (id) => {
          minted = id;
          reg.managedIds.set(id, activation.token);
        });
      } catch (err) {
        if (minted !== undefined && reg.managedIds.get(minted) === activation.token) reg.managedIds.delete(minted);
        throw err;
      }
      if (req.out && !req.out.ok && minted !== undefined) reg.managedIds.delete(minted);
    } catch (err) {
      req.out = internalError(err);
    }
  });

  /**
   * Id requests: claim first (from activation state alone), then read the payload inside the guard. The reply is a
   * Promise that never rejects. An id that NO activation holds (not owned, not tombstoned) leaves `out` unset: the
   * consumer's recorded contract reads an empty reply as "nobody holds it" and its acceptance test pins it.
   */
  const idRequest = (
    channel: string,
    validate: (payload: unknown) => Invalid | { ok: true; id: string; message?: string; mode?: "steer" | "followUp" },
    run: (owner: BusActivation, v: { id: string; message?: string; mode?: "steer" | "followUp" }) => Promise<SteerReply | InterruptReply>,
  ): void => {
    subscribe(channel, (payload) => {
      const req = payload as { out?: Promise<unknown> };
      if (req.out !== undefined) return;
      refresh();
      if (retiredAsStale()) return;
      if (!aloneOnBus() && idAnswererNow(activation.busId) !== activation) return;
      try {
        const v = validate(payload);
        if (!v.ok) {
          req.out = Promise.resolve({ ok: false, reason: v.reason, field: v.field, message: v.message });
          return;
        }
        const found = lookupOwnerNow(activation.busId, v.id);
        if (found.kind === "not_found") return;
        if (found.kind === "not_alive") {
          req.out = Promise.resolve("not_alive");
          return;
        }
        // `run` starts synchronously (the phase dispatch sees the phase of this very moment); a throw or a
        // rejection becomes `internal_error`, never a rejected Promise.
        const owner = found.activation;
        req.out = (async (): Promise<unknown> => {
          try {
            return await run(owner, v);
          } catch (err) {
            return internalError(err);
          }
        })();
      } catch (err) {
        req.out = Promise.resolve(internalError(err));
      }
    });
  };
  idRequest(
    SUBAGENT_CHANNELS.steerRequest,
    validateSteerRequest,
    (owner, v) => owner.steer(v.id, v.message!, v.mode ?? "steer"),
  );
  idRequest(SUBAGENT_CHANNELS.interruptRequest, validateInterruptRequest, (owner, v) => owner.interrupt(v.id));

  return {
    activation,
    setContext(c) {
      if (activation.disposed) return;
      ctx = c;
      activation.hasContext = ctx !== undefined;
    },
    shutdown() {
      activation.disposed = true;
      activation.hasContext = false;
      ctx = undefined;
    },
    retire() {
      retire(activation.token);
    },
  };
}

// Types re-exported for the typed helpers and the barrel.
export type { InterruptRequest, SpawnFailReason, SpawnReply, SpawnRequest, SteerRequest };
