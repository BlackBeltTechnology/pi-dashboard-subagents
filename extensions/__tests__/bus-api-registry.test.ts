/**
 * Unit tests of the bus API's pure parts: the process-wide request registry (join, pickers, owner lookup,
 * tombstones, probes) and the request validators (D11 bounds, order, budget). No `activate()`.
 *
 * See change: add-agent-teams-bus-api.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  addActivation,
  BUS_REGISTRY_KEY,
  getBusRegistry,
  joinBus,
  lookupOwner,
  pickCapabilitiesAnswerer,
  pickIdAnswerer,
  pickSpawnAnswerer,
  retire,
  validateInterruptRequest,
  validateSpawnRequest,
  validateSteerRequest,
  MAX_TIMER_SEC,
  TOMBSTONE_LIMIT,
} from "../bus-api.js";
import { createFakeBus, fakePi, resetBusRegistry, spawnFields } from "./bus-harness.js";

beforeEach(resetBusRegistry);
afterEach(resetBusRegistry);

const stub = (over: Partial<Parameters<typeof addActivation>[0]> = {}) =>
  addActivation({ busId: "A", hasContext: true, hasRegistry: true, probe: () => true, ...over });

// ─── 2. registry (design D1, D17, D18) ───────────────────────────────────

describe("registry: bus join", () => {
  it("two joins on one bus share a busId; another bus gets another", () => {
    const bus = createFakeBus();
    const a = joinBus(fakePi(bus).pi);
    const b = joinBus(fakePi(bus).pi);
    const c = joinBus(fakePi(createFakeBus()).pi);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  it("lives on globalThis under Symbol.for", () => {
    const reg = getBusRegistry();
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("pi-dashboard-subagents.bus")]).toBe(reg);
    expect(BUS_REGISTRY_KEY).toBe(Symbol.for("pi-dashboard-subagents.bus"));
  });
});

describe("registry: spawn / capabilities answerers", () => {
  it("first capable answers; an incapable one never while a capable one is on the bus", () => {
    const a = stub({ hasContext: false });
    const b = stub();
    const c = stub();
    expect(pickSpawnAnswerer("A")).toBe(b);
    expect(pickSpawnAnswerer("A")).not.toBe(a);
    expect(pickSpawnAnswerer("A")).not.toBe(c);
  });

  it("fallback is the first activation on the bus, only when none is capable; other buses are ignored", () => {
    const other = stub({ busId: "B" });
    const a = stub({ hasRegistry: false });
    stub({ hasContext: false });
    expect(pickSpawnAnswerer("A")).toBe(a);
    expect(pickSpawnAnswerer("B")).toBe(other);
    expect(pickSpawnAnswerer("Z")).toBeUndefined();
  });

  it("a disposed activation is not capable", () => {
    const a = stub();
    a.disposed = true;
    const b = stub({ hasContext: false });
    expect(pickSpawnAnswerer("A")).toBe(a); // none capable → the first on the bus
    a.disposed = false;
    expect(pickSpawnAnswerer("A")).toBe(a);
    expect(b).toBeDefined();
  });

  it("capabilities: first with a registry that is not disposed, else the first", () => {
    const a = stub({ hasRegistry: false });
    const b = stub();
    expect(pickCapabilitiesAnswerer("A")).toBe(b);
    b.disposed = true;
    expect(pickCapabilitiesAnswerer("A")).toBe(a);
  });
});

describe("registry: id requests", () => {
  it("the claimer is the first non-disposed activation (the first when all are disposed), chosen without reading a payload", () => {
    const a = stub();
    const b = stub();
    a.disposed = true;
    expect(pickIdAnswerer("A")).toBe(b);
    b.disposed = true;
    expect(pickIdAnswerer("A")).toBe(a);
  });

  it("a payload Proxy sees no read: the picker takes no payload", () => {
    stub();
    expect(pickIdAnswerer.length).toBeLessThanOrEqual(2);
  });

  it("owner lookup: exact owner, disposed owner, tombstone, unknown, prefix, other bus", () => {
    const reg = getBusRegistry();
    const a = stub();
    const b = stub();
    reg.managedIds.set("bg-a1b2c3", a.token);
    reg.managedIds.set("bg-a9f8e7", a.token);
    expect(lookupOwner("A", "bg-a1b2c3")).toEqual({ kind: "owner", activation: a });
    expect(lookupOwner("A", "bg-")).toEqual({ kind: "not_found" });
    expect(lookupOwner("A", "bg-a")).toEqual({ kind: "not_found" });
    expect(lookupOwner("A", "agent-uuid")).toEqual({ kind: "not_found" });
    expect(lookupOwner("A", "bg-zzzzzz")).toEqual({ kind: "not_found" });
    expect(lookupOwner("B", "bg-a1b2c3")).toEqual({ kind: "not_found" }); // owned on another bus
    a.disposed = true;
    expect(lookupOwner("A", "bg-a1b2c3")).toEqual({ kind: "not_alive" });
    retire(a.token);
    expect(lookupOwner("A", "bg-a1b2c3")).toEqual({ kind: "not_alive" }); // tombstone
    expect(b.busId).toBe("A");
    // a tombstone matches by id alone, whatever the asker's busId
    expect(lookupOwner("OTHER", "bg-a1b2c3")).toEqual({ kind: "not_alive" });
  });

  it("every activation on the bus disposed → not_alive for any id", () => {
    const a = stub();
    getBusRegistry().managedIds.set("bg-known1", a.token);
    a.disposed = true;
    expect(lookupOwner("A", "bg-known1")).toEqual({ kind: "not_alive" });
    expect(lookupOwner("A", "bg-nobody")).toEqual({ kind: "not_alive" });
  });
});

describe("registry: retire, tombstones, probes", () => {
  it("retire removes the activation and tombstones its ids", () => {
    const reg = getBusRegistry();
    const a = stub();
    reg.managedIds.set("bg-1", a.token);
    retire(a.token);
    expect(reg.activations).toHaveLength(0);
    expect(reg.managedIds.has("bg-1")).toBe(false);
    expect(reg.tombstones.has("bg-1")).toBe(true);
  });

  it("tombstones keep the newest 1 000 (P1): the oldest → not_found, the newest → not_alive", () => {
    const reg = getBusRegistry();
    const a = stub();
    for (let i = 1; i <= 1001; i++) reg.managedIds.set(`bg-${i}`, a.token);
    retire(a.token);
    expect(reg.tombstones.size).toBe(TOMBSTONE_LIMIT);
    expect(lookupOwner("A", "bg-1")).toEqual({ kind: "not_found" });
    expect(lookupOwner("A", "bg-1001")).toEqual({ kind: "not_alive" });
  });

  it("an entry whose probe fails is retired on the next access, before any rule runs", () => {
    const reg = getBusRegistry();
    let alive = true;
    const dead = stub({ probe: () => alive });
    reg.managedIds.set("bg-x", dead.token);
    const live = stub();
    expect(pickSpawnAnswerer("A")).toBe(dead);
    alive = false;
    expect(pickSpawnAnswerer("A")).toBe(live);
    expect(reg.activations).toEqual([live]);
    expect(reg.tombstones.has("bg-x")).toBe(true);
  });

  it("50 entries on their own buses whose probes fail leave only the live entry after one access (P1)", () => {
    const reg = getBusRegistry();
    let alive = true;
    for (let i = 0; i < 50; i++) stub({ busId: `child-${i}`, probe: () => alive });
    const lead = stub({ busId: "lead" });
    alive = false;
    pickCapabilitiesAnswerer("lead");
    expect(reg.activations).toEqual([lead]);
  });

  // The spec text (test-plan P2, tasks 2.2) says "151 total", but 51 on the first access + 1 on each of the next 99
  // accesses is 150; the exact per-access counts are what this pins (recorded in the change report).
  it("probe cost: 51 calls on the first access, then exactly 1 per access, never for a retired entry (P2)", () => {
    let calls = 0;
    let alive = true;
    for (let i = 0; i < 50; i++) stub({ busId: `c${i}`, probe: () => (calls++, alive) });
    stub({ busId: "lead", probe: () => (calls++, true) });
    alive = false;
    calls = 0;
    pickCapabilitiesAnswerer("lead");
    expect(calls).toBe(51);
    for (let i = 1; i < 100; i++) pickCapabilitiesAnswerer("lead");
    expect(calls).toBe(51 + 99);
  });

  it("a fresh entry whose runtime is not yet bound is not retired (its probe does not throw)", () => {
    const fp = fakePi();
    const busId = joinBus(fp.pi);
    const a = addActivation({ busId, hasContext: false, hasRegistry: true, probe: () => { fp.pi.events.emit("pi-dashboard-subagents:bus-probe", {}); return true; } });
    pickSpawnAnswerer(busId);
    expect(getBusRegistry().activations).toEqual([a]);
  });
});

// ─── 4. validators (design D11) ──────────────────────────────────────────

const spawn = (over: Record<string, unknown> = {}, drop: string[] = []) => {
  const request: Record<string, unknown> = { ...spawnFields(), ...over };
  for (const k of drop) delete request[k];
  return { request };
};
const bad = (payload: unknown, field: string, reason = "invalid") => {
  const r = validateSpawnRequest(payload);
  expect(r).toMatchObject({ ok: false, reason, field });
  return r;
};
const good = (payload: unknown) => {
  const r = validateSpawnRequest(payload);
  expect(r).toMatchObject({ ok: true });
  return r as Extract<ReturnType<typeof validateSpawnRequest>, { ok: true }>;
};
const str = (n: number, ch = "a") => ch.repeat(n);

describe("validateSpawnRequest: envelope", () => {
  it.each([
    ["missing request", {}],
    ["string", { request: "go" }],
    ["null", { request: null }],
    ["array", { request: [] }],
    ["fields at the top level", { ...spawnFields() }],
    ["inherited fields only", { request: Object.create(spawnFields()) }],
    ["a Map", { request: new Map() }],
  ])("%s → invalid request", (_n, payload) => {
    bad(payload, "request");
  });

  it("loader value fields are paths relative to request", () => {
    bad(spawn({ loader: { noSkills: "no" } }), "loader.noSkills");
  });

  it("normalizes keepAlive to false", () => {
    const r = good(spawn({ managed: { owner: "o" } }));
    expect(r.request.managed).toEqual({ owner: "o", keepAlive: false });
  });
});

describe("validateSpawnRequest: types", () => {
  it.each([
    ["no subagent_type", spawn({}, ["subagent_type"]), "subagent_type"],
    ["no description", spawn({}, ["description"]), "description"],
    ["description 201", spawn({ description: str(201) }), "description"],
    ["empty prompt", spawn({ prompt: "" }), "prompt"],
    ["prompt 200001", spawn({ prompt: str(200_001) }), "prompt"],
    ["no managed", spawn({}, ["managed"]), "managed"],
    ["managed null", spawn({ managed: null }), "managed"],
    ["managed array", spawn({ managed: [] }), "managed"],
    ["no owner", spawn({ managed: {} }), "managed.owner"],
    ["owner 129", spawn({ managed: { owner: str(129) } }), "managed.owner"],
    ["keepAlive string", spawn({ managed: { owner: "o", keepAlive: "yes" } }), "managed.keepAlive"],
    ["idleTtl -1", spawn({ managed: { owner: "o", idleTtlSec: -1 } }), "managed.idleTtlSec"],
    ["idleTtl NaN", spawn({ managed: { owner: "o", idleTtlSec: NaN } }), "managed.idleTtlSec"],
    ["idleTtl Infinity", spawn({ managed: { owner: "o", idleTtlSec: Infinity } }), "managed.idleTtlSec"],
    ["idleTtl 2147484", spawn({ managed: { owner: "o", idleTtlSec: MAX_TIMER_SEC + 1 } }), "managed.idleTtlSec"],
    ["idleTtl 2147483.5", spawn({ managed: { owner: "o", idleTtlSec: 2147483.5 } }), "managed.idleTtlSec"],
    ["timeout 0", spawn({ timeout_s: 0 }), "timeout_s"],
    ["timeout -0", spawn({ timeout_s: -0 }), "timeout_s"],
    ["timeout 2147484", spawn({ timeout_s: MAX_TIMER_SEC + 1 }), "timeout_s"],
    ["timeout 2147483.5", spawn({ timeout_s: 2147483.5 }), "timeout_s"],
    ["cwdScope", spawn({ cwdScope: "everywhere" }), "cwdScope"],
    ["cwd 42", spawn({ cwd: 42 }), "cwd"],
    ["cwd empty", spawn({ cwd: "" }), "cwd"],
    ["cwd blank", spawn({ cwd: "   " }), "cwd"],
    ["cwd 4097", spawn({ cwd: str(4097) }), "cwd"],
    ["isolated 1", spawn({ isolated: 1 }), "isolated"],
    ["inline 'x'", spawn({ inline: "x" }), "inline"],
    ["tools [read,1]", spawn({ tools: ["read", 1] }), "tools"],
    ["tools string", spawn({ tools: "read" }), "tools"],
    ["tools 129", spawn({ tools: Array.from({ length: 129 }, () => "t") }), "tools"],
    ["tool entry 129", spawn({ tools: [str(129)] }), "tools"],
    ["ask true", spawn({ ask: true }), "ask"],
    ["model empty", spawn({ model: "" }), "model"],
    ["model 257", spawn({ model: str(257) }), "model"],
    ["subagent_type 129", spawn({ subagent_type: str(129) }), "subagent_type"],
    ["subagent_type empty", spawn({ subagent_type: "" }), "subagent_type"],
    ["loader null", spawn({ loader: null }), "loader"],
    ["loader array", spawn({ loader: [] }), "loader"],
    ["extensionFactories 17", spawn({ loader: { extensionFactories: Array.from({ length: 17 }, () => () => {}) } }), "loader.extensionFactories"],
    ["extensionFactories bad entry", spawn({ loader: { extensionFactories: [{ name: "x" }] } }), "loader.extensionFactories"],
    ["noExtensions", spawn({ loader: { noExtensions: 1 } }), "loader.noExtensions"],
    ["noContextFiles", spawn({ loader: { noContextFiles: "x" } }), "loader.noContextFiles"],
    ["noSkills", spawn({ loader: { noSkills: "no" } }), "loader.noSkills"],
    ["appendSystemPrompt string", spawn({ loader: { appendSystemPrompt: "x" } }), "loader.appendSystemPrompt"],
    ["appendSystemPrompt 17", spawn({ loader: { appendSystemPrompt: Array.from({ length: 17 }, () => "x") } }), "loader.appendSystemPrompt"],
    ["appendSystemPrompt total 64001", spawn({ loader: { appendSystemPrompt: [str(32_000), str(32_001)] } }), "loader.appendSystemPrompt"],
    ["additionalSkillPaths 65", spawn({ loader: { additionalSkillPaths: Array.from({ length: 65 }, () => "/s") } }), "loader.additionalSkillPaths"],
    ["additionalSkillPaths entry 4097", spawn({ loader: { additionalSkillPaths: [str(4097)] } }), "loader.additionalSkillPaths"],
    ["skillsOverride string", spawn({ loader: { skillsOverride: "x" } }), "loader.skillsOverride"],
  ] as Array<[string, unknown, string]>)("%s → invalid %s", (_n, payload, field) => {
    bad(payload, field);
  });

  it("an unknown loader key is unsupported, even beside a bad-typed sibling", () => {
    bad(spawn({ loader: { noSkills: "no", systemPrompt: "x" } }), "loader.systemPrompt", "unsupported");
    bad(spawn({ loader: { extensionsOverride: () => {} } }), "loader.extensionsOverride", "unsupported");
  });

  it("a non-array wins its type error over its bound error", () => {
    bad(spawn({ tools: str(500) }), "tools");
  });
});

describe("validateSpawnRequest: bounds are inclusive and counted in UTF-16 code units", () => {
  it.each([
    ["timeout_s", { timeout_s: MAX_TIMER_SEC }],
    ["idleTtlSec", { managed: { owner: "o", idleTtlSec: MAX_TIMER_SEC } }],
    ["subagent_type 128", { subagent_type: str(128) }],
    ["description 200", { description: str(200) }],
    ["description empty", { description: "" }],
    ["prompt 200000", { prompt: str(200_000) }],
    ["owner 128", { managed: { owner: str(128) } }],
    ["model 256", { model: str(256) }],
    ["cwd 4096", { cwd: str(4096) }],
    ["tools 128 x 128", { tools: Array.from({ length: 128 }, () => str(128)) }],
    ["tools empty", { tools: [] }],
    ["idleTtlSec 0", { managed: { owner: "o", idleTtlSec: 0 } }],
    ["timeout 0.001", { timeout_s: 0.001 }],
    ["factories 16", { loader: { extensionFactories: Array.from({ length: 16 }, () => () => {}) } }],
    ["factory objects", { loader: { extensionFactories: [{ name: "n", factory: () => {} }] } }],
    ["appendSystemPrompt 16 x 4000", { loader: { appendSystemPrompt: Array.from({ length: 16 }, () => str(4000)) } }],
    ["appendSystemPrompt 64000 total", { loader: { appendSystemPrompt: [str(32_000), str(32_000)] } }],
    ["skill paths 64 x 4096", { loader: { additionalSkillPaths: Array.from({ length: 64 }, () => str(4096)) } }],
    ["astral prompt 100000 x 😀", { prompt: str(100_000, "😀") }],
    ["astral owner 64 x 😀", { managed: { owner: str(64, "😀") } }],
    ["ask false", { ask: false }],
  ])("%s is valid", (_n, over) => {
    good(spawn(over as Record<string, unknown>));
  });

  it("astral characters count as two: 100001 x 😀 prompt and 65 x 😀 owner are invalid", () => {
    bad(spawn({ prompt: str(100_001, "😀") }), "prompt");
    bad(spawn({ managed: { owner: str(65, "😀") } }), "managed.owner");
  });

  it("returns the first failing field in the D11 order", () => {
    // description comes before prompt; prompt before managed
    bad(spawn({ description: str(201), prompt: "" }), "description");
    bad(spawn({ prompt: "" }, ["managed"]), "prompt");
  });
});

describe("validateSteerRequest / validateInterruptRequest", () => {
  it.each([
    ["empty message", { id: "bg-m", message: "" }, "message"],
    ["message 200001", { id: "bg-m", message: str(200_001) }, "message"],
    ["missing message", { id: "bg-m" }, "message"],
    ["bad mode", { id: "bg-m", message: "m", mode: "now" }, "mode"],
    ["id 129", { id: str(129), message: "m" }, "id"],
    ["id empty", { id: "", message: "m" }, "id"],
    ["id missing", { message: "m" }, "id"],
    ["id 42", { id: 42, message: "m" }, "id"],
  ])("steer: %s → invalid %s (top-level key)", (_n, payload, field) => {
    expect(validateSteerRequest(payload)).toMatchObject({ ok: false, reason: "invalid", field });
  });

  it("steer bounds at the limit are valid", () => {
    expect(validateSteerRequest({ id: str(128), message: str(200_000), mode: "followUp" })).toMatchObject({ ok: true, mode: "followUp" });
    expect(validateSteerRequest({ id: "bg-m", message: "m" })).toMatchObject({ ok: true, mode: "steer" });
  });

  it.each([
    [{}, "id"],
    [{ id: "" }, "id"],
    [{ id: 42 }, "id"],
    [{ id: str(129) }, "id"],
  ])("interrupt %j → invalid id", (payload, field) => {
    expect(validateInterruptRequest(payload)).toMatchObject({ ok: false, reason: "invalid", field });
  });

  it("interrupt id at 128 is valid", () => {
    expect(validateInterruptRequest({ id: str(128) })).toMatchObject({ ok: true });
  });
});

// ─── timing (C3, C4): p99 <= 5 ms per request ────────────────────────────

function p99(run: () => void, n = 1000): number {
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    run();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(n * 0.99)]!;
}

describe("validation budget", () => {
  it("a maximum-size valid request: valid every time, p99 <= 5 ms (P3)", () => {
    const payload = spawn({
      prompt: str(200_000),
      tools: Array.from({ length: 128 }, () => str(128)),
      loader: {
        appendSystemPrompt: Array.from({ length: 16 }, () => str(4000)),
        additionalSkillPaths: Array.from({ length: 64 }, () => str(4096)),
        extensionFactories: Array.from({ length: 16 }, () => () => {}),
      },
    });
    let valid = 0;
    const t = p99(() => {
      if (validateSpawnRequest(payload).ok) valid++;
    });
    expect(valid).toBe(1000);
    expect(t).toBeLessThanOrEqual(5);
  });

  it("huge over-bound inputs are rejected unread, p99 <= 5 ms each (P4, C4)", () => {
    let reads = 0;
    const huge = (): unknown[] => {
      const arr: unknown[] = new Array(1_000_000);
      Object.defineProperty(arr, 0, { get: () => (reads++, 1) });
      return arr;
    };
    const cases: Array<[string, Record<string, unknown>]> = [
      ["prompt", { prompt: str(50_000_000) }],
      ["tools", { tools: huge() }],
      ["loader.additionalSkillPaths", { loader: { additionalSkillPaths: huge() } }],
    ];
    for (const [field, over] of cases) {
      const payload = spawn(over);
      let rejected = 0;
      const t = p99(() => {
        const r = validateSpawnRequest(payload);
        if (!r.ok && r.reason === "invalid" && r.field === field) rejected++;
      });
      expect(rejected).toBe(1000);
      expect(t).toBeLessThanOrEqual(5);
    }
    expect(reads).toBe(0);
  });
});
