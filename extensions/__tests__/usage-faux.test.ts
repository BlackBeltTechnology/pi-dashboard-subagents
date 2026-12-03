/**
 * End-to-end: a REAL parent AgentSession loads this extension inline and
 * calls `Agent`; the REAL child runs against pi-ai's faux provider. The
 * child's spend must land in the parent's session stats through pi's own
 * `pi.appendUsage`, without changing the parent's LLM context.
 *
 * See change: record-subagent-usage.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("real parent session usage accounting", () => {
  let root: string;
  let cwd: string;
  let agentDir: string;
  let previousAgentDir: string | undefined;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagents-usage-faux-"));
    cwd = join(root, "project");
    agentDir = join(root, "agent");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(agentDir, "extensions", "pi-dashboard-subagents"), { recursive: true });
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(
      join(agentDir, "extensions", "pi-dashboard-subagents", "config.json"),
      JSON.stringify({ inheritContext: false, maxConcurrent: 0, background: false }),
    );
  });

  afterAll(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  it("parent stats include the child's tokens; parent context is unchanged by usage entries", async () => {
    const [piAi, { default: activate }, { invalidateSettingsCache }, sdk] = await Promise.all([
      import("@earendil-works/pi-ai"),
      import("../agent.js"),
      import("../settings.js"),
      import("@earendil-works/pi-coding-agent"),
    ]);
    invalidateSettingsCache();

    const registration = piAi.fauxProvider({ provider: "usage-faux", models: [{ id: "usage-model" }] });
    const model = registration.getModel();
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    try {
      modelRuntime.registerNativeProvider(registration.provider);
      await modelRuntime.setRuntimeApiKey(model.provider, "faux-test-key");

      const settingsManager = sdk.SettingsManager.inMemory();
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [activate],
      } as any);
      await resourceLoader.reload();
      const sessionManager = sdk.SessionManager.inMemory(cwd);
      const { session } = await sdk.createAgentSession({
        cwd,
        sessionManager,
        settingsManager,
        resourceLoader,
        modelRuntime,
        model,
      });
      await session.bindExtensions({});

      // Parent turn 1 → Agent call; child replies; parent turn 2 finishes.
      registration.setResponses([
        piAi.fauxAssistantMessage(
          [piAi.fauxToolCall("Agent", { subagent_type: "faux", description: "d", prompt: "child task" }, { id: "a1" })],
          { stopReason: "toolUse" },
        ),
        piAi.fauxAssistantMessage("child answer"),
        piAi.fauxAssistantMessage("parent done"),
      ]);
      await session.prompt("go");

      const entries = sessionManager.getEntries();
      const usageEntries = entries.filter((e: any) => e.type === "usage") as any[];
      expect(usageEntries).toHaveLength(1);
      expect(usageEntries[0]).toMatchObject({ kind: "subagent", provider: "usage-faux", model: "usage-model" });
      expect(usageEntries[0].note).toMatch(/^faux /);

      // Stats = parent's own assistant messages + the child's usage entry.
      const parentOwn = entries
        .filter((e: any) => e.type === "message" && e.message.role === "assistant")
        .reduce((n: number, e: any) => n + e.message.usage.totalTokens, 0);
      const stats = session.getSessionStats();
      expect(usageEntries[0].usage.totalTokens).toBeGreaterThan(0);
      expect(stats.tokens.total).toBe(parentOwn + usageEntries[0].usage.totalTokens);

      // The usage entry never reaches the parent's LLM context.
      const roles = session.messages.map((m: any) => m.role).filter((r: string) => r !== "system");
      expect(roles).toEqual(["user", "assistant", "toolResult", "assistant"]);
      session.dispose();
    } finally {
      modelRuntime.unregisterProvider(model.provider);
    }
  }, 30000);
});
