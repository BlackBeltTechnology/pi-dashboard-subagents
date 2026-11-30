/**
 * End-to-end test of the bus API in REAL pi: one parent `AgentSession` whose resource loader runs this package's
 * `activate` plus a stand-in consumer extension (a second extension of the same runtime, as agent-teams is), real
 * child sessions (lean loader, real agent loop, inline extensions) and pi-ai's scripted faux provider on pi's real
 * event bus. Headless, no network.
 *
 *  - O16/X7: capabilities → spawn → idle → steer → interrupt → stop → reload → not_alive; the lead model is never
 *    called; no mail/push; a throwing consumer listener cannot break the same-tick `idle`.
 *  - E16: inline extensions keep `tool_call`, `before_agent_start` and `input` handlers; `agent_end` is stripped.
 *  - O14: queued follow-ups survive an interrupt (pi `AgentSession.abort()` keeps its queues).
 *
 * See change: add-agent-teams-bus-api.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Type } from "@sinclair/typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("bus API on a real parent session", () => {
  let root: string;
  let cwd: string;
  let agentDir: string;
  let previousAgentDir: string | undefined;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-bus-faux-"));
    cwd = join(root, "project");
    agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(agentDir, "extensions", "pi-dashboard-subagents"), { recursive: true });
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(
      join(agentDir, "extensions", "pi-dashboard-subagents", "config.json"),
      JSON.stringify({ inheritContext: false, maxConcurrent: 0, notifyParent: true }),
    );
  });

  afterAll(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  async function setup(tokensPerSecond?: number) {
    const [piAi, { default: activate }, { invalidateSettingsCache }, sdk] = await Promise.all([
      import("@earendil-works/pi-ai"),
      import("../agent.js"),
      import("../settings.js"),
      import("@earendil-works/pi-coding-agent"),
    ]);
    invalidateSettingsCache();
    // the registry is process-wide: start every test from an empty one
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-dashboard-subagents.bus")];

    const registration = piAi.fauxProvider({
      provider: "bus-faux",
      models: [{ id: "bus-model", reasoning: false }],
      tokenSize: { min: 2, max: 4 },
      ...(tokensPerSecond ? { tokensPerSecond } : {}),
    });
    const model = registration.getModel();
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    modelRuntime.registerNativeProvider(registration.provider);
    await modelRuntime.setRuntimeApiKey(model.provider, "faux-test-key");

    // The stand-in consumer: a second extension on the same runtime. It keeps the latest `pi` handle (a reload runs
    // its factory again) and records everything it hears on the shared bus.
    const heard: Array<{ channel: string; data: any }> = [];
    const consumer: { pi: any } = { pi: undefined };
    const CHANNELS = ["created", "started", "completed", "failed", "idle", "disposed", "mail", "push", "result_read", "steer"];
    const consumerFactory = (pi: any) => {
      consumer.pi = pi;
      for (const c of CHANNELS) pi.events.on(`subagents:${c}`, (data: any) => heard.push({ channel: `subagents:${c}`, data }));
    };

    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [activate, consumerFactory],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      modelRuntime,
      model,
    });
    await session.bindExtensions({}); // emits session_start, as print mode does

    const of = (channel: string) => heard.filter((e) => e.channel === channel).map((e) => e.data);
    /** Resolves on the next `channel` event (after `skip` earlier ones) that matches. */
    const next = (channel: string, match: (d: any) => boolean = () => true): Promise<any> =>
      new Promise((resolve) => {
        const off = consumer.pi.events.on(channel, (d: any) => {
          if (!match(d)) return;
          off();
          resolve(d);
        });
      });
    const emit = <T extends { out?: any }>(channel: string, payload: T): T => {
      consumer.pi.events.emit(channel, payload);
      return payload;
    };
    return { piAi, registration, model, session, consumer, heard, of, next, emit, loader };
  }

  const spawnReq = (over: Record<string, unknown> = {}) => ({
    subagent_type: "teammate",
    description: "bob - task",
    prompt: "do it",
    inline: true,
    isolated: true,
    ask: false,
    managed: { owner: "teams", keepAlive: true },
    ...over,
  });

  it("capabilities → spawn → idle → steer → interrupt → stop → reload → not_alive; the lead model is never called", async () => {
    const { piAi, registration, session, of, next, emit, heard } = await setup(40);
    const lead = registration.state.callCount;
    registration.setResponses([
      piAi.fauxAssistantMessage(piAi.fauxText("first answer")), // run 1
      piAi.fauxAssistantMessage(piAi.fauxText("a very long answer that streams slowly enough to be interrupted. ".repeat(12))), // run 2
    ]);

    const caps = emit("subagents:capabilities", {} as { out?: any });
    expect(caps.out).toMatchObject({ apiVersion: 1, features: expect.arrayContaining(["spawn", "steer", "interrupt"]) });

    const idle1 = next("subagents:idle", (d) => d.run === 1);
    const spawned = emit("subagents:spawn", { request: spawnReq() } as { request: any; out?: any });
    expect(spawned.out).toMatchObject({ ok: true, status: "running" });
    const { id, agentId } = spawned.out;
    expect(await idle1).toMatchObject({ agentId, run: 1 });
    expect(of("subagents:completed").at(-1).result).toBe("first answer");

    // steer: the idle child continues on the same history
    const started2 = next("subagents:started", (d) => d.agentId === agentId && d.details.status === "running");
    expect(await emit("subagents:steer_request", { id, message: "two" } as { out?: Promise<any> } & { id: string; message: string }).out).toBe("started");
    await started2;

    // interrupt while the long answer streams
    await next("subagents:delta", (d) => d.agentId === agentId);
    const idleAborted = next("subagents:idle", (d) => d.aborted === true);
    expect(await emit("subagents:interrupt_request", { id } as { out?: Promise<any> } & { id: string }).out).toBe("interrupted");
    expect(await idleAborted).toMatchObject({ agentId, run: 2, aborted: true });
    const completed = of("subagents:completed");
    expect(completed).toHaveLength(2); // interrupted run ended as completed, never failed
    expect(of("subagents:failed")).toEqual([]);

    // stop frees the idle child
    const disposed = next("subagents:disposed");
    consumerStop(emit, agentId);
    expect(await disposed).toMatchObject({ agentId, reason: "cancel" });

    // the lead's own model was never called, and nothing reached the lead model
    expect(registration.getPendingResponseCount()).toBe(0);
    expect(registration.state.callCount - lead).toBe(2); // exactly the two child runs
    expect(of("subagents:mail")).toEqual([]);
    expect(of("subagents:push")).toEqual([]);
    expect(of("subagents:result_read")).toEqual([]);
    expect(heard.length).toBeGreaterThan(0);

    // reload: the old activation shuts down; its id is tombstoned
    await session.reload();
    expect(await emit("subagents:steer_request", { id, message: "late" } as { out?: Promise<any> } & { id: string; message: string }).out).toBe("not_alive");
    expect(await emit("subagents:interrupt_request", { id } as { out?: Promise<any> } & { id: string }).out).toBe("not_alive");
  }, 60_000);

  it("a throwing consumer listener cannot break the same-tick idle, and the child keeps answering steers", async () => {
    const { piAi, registration, consumer, next, emit } = await setup();
    registration.setResponses([piAi.fauxAssistantMessage(piAi.fauxText("one")), piAi.fauxAssistantMessage(piAi.fauxText("two"))]);
    consumer.pi.events.on("subagents:completed", () => {
      throw new Error("consumer listener blew up");
    });
    const micro: number[] = [];
    consumer.pi.events.on("subagents:completed", () => queueMicrotask(() => micro.push(Date.now())));
    const idle1 = next("subagents:idle", (d) => d.run === 1);
    const spawned = emit("subagents:spawn", { request: spawnReq() } as { request: any; out?: any });
    expect(spawned.out.ok).toBe(true);
    await idle1;
    expect(micro).toHaveLength(1);
    const idle2 = next("subagents:idle", (d) => d.run === 2);
    expect(await emit("subagents:steer_request", { id: spawned.out.id, message: "again" } as { out?: Promise<any> } & { id: string; message: string }).out).toBe("started");
    await idle2;
    consumerStop(emit, spawned.out.agentId);
  }, 30_000);

  it("inline extensions keep tool_call, before_agent_start and input handlers; agent_end is stripped (E16)", async () => {
    const { piAi, registration, next, emit, of } = await setup();
    const seen = { inputs: [] as string[], beforeStart: 0, agentEnd: 0, blocked: [] as string[] };
    const childExt = (pi: any) => {
      pi.on("tool_call", (e: any) => {
        if (e.toolName === "bash") {
          seen.blocked.push(e.toolName);
          return { block: true, reason: "no bash for teammates" };
        }
        return undefined;
      });
      pi.on("before_agent_start", () => {
        seen.beforeStart += 1;
        return undefined;
      });
      pi.on("input", (e: any) => {
        seen.inputs.push(e.text);
        return { action: "continue" };
      });
      pi.on("agent_end", () => {
        seen.agentEnd += 1;
      });
    };
    registration.setResponses([
      piAi.fauxAssistantMessage([piAi.fauxToolCall("bash", { command: "echo hi" }, { id: "tc-bash" })], { stopReason: "toolUse" }),
      piAi.fauxAssistantMessage(piAi.fauxText("bash was blocked")),
      piAi.fauxAssistantMessage(piAi.fauxText("second run")),
    ]);
    const idle1 = next("subagents:idle", (d) => d.run === 1);
    const spawned = emit("subagents:spawn", { request: spawnReq({ loader: { extensionFactories: [childExt], noExtensions: true } }) } as { request: any; out?: any });
    expect(spawned.out.ok).toBe(true);
    await idle1;
    const tool = of("subagents:completed")[0];
    expect(tool.details.entries.some((e: any) => e.kind === "tool" && e.toolName === "bash" && e.isError)).toBe(true);
    expect(seen.blocked).toEqual(["bash"]);
    const idle2 = next("subagents:idle", (d) => d.run === 2);
    expect(await emit("subagents:steer_request", { id: spawned.out.id, message: "next" } as { out?: Promise<any> } & { id: string; message: string }).out).toBe("started");
    await idle2;
    expect(seen.beforeStart).toBe(2);
    expect(seen.inputs.some((t) => t.includes("do it"))).toBe(true);
    expect(seen.inputs).toContain("next");
    expect(seen.agentEnd).toBe(0);
    consumerStop(emit, spawned.out.agentId);
  }, 30_000);

  it("the loader subset reaches real pi: appended prompt, context files, inline tools and the tools allowlist (E15)", async () => {
    const { piAi, registration, next, emit } = await setup();
    writeFileSync(join(cwd, "AGENTS.md"), "SECRET-AGENTS-TEXT: always be formal.\n");
    const prompts: string[] = [];
    const record = (context: any) => {
      prompts.push(JSON.stringify(context));
      return piAi.fauxAssistantMessage(piAi.fauxText("ok"));
    };
    const toolsOffered: string[][] = [];
    const sent: string[] = [];
    const childExt = (pi: any) => {
      pi.registerTool({
        name: "team_send",
        label: "team_send",
        description: "send a team message",
        parameters: Type.Object({ text: Type.String() }),
        execute: async (_id: string, params: { text: string }) => {
          sent.push(params.text);
          return { content: [{ type: "text", text: "sent" }], details: {} };
        },
      });
    };
    registration.setResponses([
      (context: any) => {
        toolsOffered.push(piAi.getCurrentTools(context.messages).map((t: any) => t.name));
        return piAi.fauxAssistantMessage([piAi.fauxToolCall("team_send", { text: "hello" }, { id: "tc-send" })], { stopReason: "toolUse" });
      },
      record,
      record,
    ]);
    const idle = next("subagents:idle");
    const a = emit("subagents:spawn", {
      request: spawnReq({
        tools: ["read", "team_send"],
        loader: { extensionFactories: [childExt], noContextFiles: true, appendSystemPrompt: ["You are teammate T."], noExtensions: true },
      }),
    } as { request: any; out?: any });
    expect(a.out.ok).toBe(true);
    await idle;
    expect(sent).toEqual(["hello"]); // the inline factory's tool was available and ran
    expect(toolsOffered[0]!.sort()).toEqual(["read", "team_send"]); // exactly the allowlist
    expect(prompts[0]).toContain("You are teammate T.");
    expect(prompts[0]).not.toContain("SECRET-AGENTS-TEXT");
    emit("subagents:stop", { agentId: a.out.agentId } as { agentId: string; out?: any });

    // control: without noContextFiles the same file reaches the system prompt
    const idleB = next("subagents:idle", (d) => d.agentId !== a.out.agentId);
    const b = emit("subagents:spawn", { request: spawnReq({ loader: { noExtensions: true } }) } as { request: any; out?: any });
    await idleB;
    expect(prompts[1]).toContain("SECRET-AGENTS-TEXT");
    emit("subagents:stop", { agentId: b.out.agentId } as { agentId: string; out?: any });
  }, 30_000);

  it("queued follow-up messages survive an interrupt and are delivered in the next run (O14)", async () => {
    const { piAi, registration, next, emit } = await setup(40);
    // every request after the interrupted one: which of the two messages does its context hold?
    const afterInterrupt: string[][] = [];
    const record = (reply: string) => (context: any) => {
      afterInterrupt.push(JSON.stringify(context.messages ?? context).match(/FOLLOWUP-F|STEER-G/g) ?? []);
      return piAi.fauxAssistantMessage(piAi.fauxText(reply));
    };
    registration.setResponses([
      piAi.fauxAssistantMessage(piAi.fauxText("slow first answer that keeps streaming for a while. ".repeat(20))),
      record("second done"),
      record("follow-up handled"),
      record("fallback"),
    ]);
    const spawned = emit("subagents:spawn", { request: spawnReq() } as { request: any; out?: any });
    const { id, agentId } = spawned.out;
    await next("subagents:delta", (d) => d.agentId === agentId);
    expect(await emit("subagents:steer_request", { id, message: "FOLLOWUP-F", mode: "followUp" } as { out?: Promise<any> } & { id: string; message: string; mode: string }).out).toBe("queued");
    const idleAborted = next("subagents:idle", (d) => d.aborted === true);
    expect(await emit("subagents:interrupt_request", { id } as { out?: Promise<any> } & { id: string }).out).toBe("interrupted");
    await idleAborted;
    const idle2 = next("subagents:idle", (d) => d.run === 2);
    expect(await emit("subagents:steer_request", { id, message: "STEER-G" } as { out?: Promise<any> } & { id: string; message: string }).out).toBe("started");
    await idle2;
    // g starts run 2; pi delivers the surviving follow-up f at the end of that same run: both are seen by the child
    const seenMessages = new Set(afterInterrupt.flat());
    expect(seenMessages.has("STEER-G")).toBe(true);
    expect(seenMessages.has("FOLLOWUP-F")).toBe(true);
    consumerStop(emit, agentId);
  }, 60_000);
});

function consumerStop(emit: <T extends { out?: any }>(channel: string, payload: T) => T, agentId: string): void {
  emit("subagents:stop", { agentId } as { agentId: string; out?: any });
}
