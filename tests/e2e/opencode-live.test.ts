import { OpenCode } from "@opencode/client";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { discoverOpenCodeEndpoint } from "../../src/discovery.js";
import { createLogger } from "../../src/logger.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";

const skipE2e = process.env["OPENCODE_E2E_SKIP"] === "1";

describe.skipIf(skipE2e)("OpenCode 2.x live end-to-end integration", () => {
  const config = loadConfig({
    ...process.env,
    OPENCODE_PERMISSION_MODE: "readonly",
    OPENCODE_PROMPT_TIMEOUT_MS: "120000",
    OPENCODE_LOG_LEVEL: "warn",
  });
  const logger = createLogger({ level: "warn" });
  const bridge = new OpenCodeBridgeService(config, logger);
  const createdSessionIds: string[] = [];

  afterAll(async () => {
    try {
      const endpoint = await discoverOpenCodeEndpoint(config, logger);
      const rawClient = OpenCode.make({ baseUrl: endpoint.url, headers: endpoint.headers });
      for (const sessionID of createdSessionIds) {
        await rawClient.session.remove({ sessionID }).catch(() => undefined);
      }
    } catch {
      // Ignore cleanup errors if OpenCode is unavailable
    } finally {
      bridge.close();
    }
  });

  it("preserves multi-turn context on the same explicit session_id, inspects status, and forks cleanly", async () => {
    const cwd = process.cwd();

    // 1. Discover models
    const modelsResult = await bridge.listModels({ cwd });
    expect(modelsResult.models.length).toBeGreaterThan(0);

    // Prefer a fast flash model if present, otherwise OpenCode default / first available
    const preferredOrder = [
      "github-copilot/gemini-3.8-flash",
      "opencode-go/deepseek-v4.1-flash",
      "github-copilot/inditex/KAIA/deepseek-v4.1-flash",
      "opencode-go/glm-5.3-flash",
    ];
    const selectedModel =
      preferredOrder.find((m) => modelsResult.models.some((entry) => entry.model === m)) ??
      modelsResult.default_model ??
      modelsResult.models[0]?.model;
    expect(selectedModel).toBeDefined();

    // 2. Create a persistent read-only session
    const created = await bridge.createSession({
      cwd,
      title: "opencode-bridge E2E context test",
      ...(selectedModel !== undefined ? { model: selectedModel } : {}),
      permission_mode: "readonly",
    });
    createdSessionIds.push(created.session_id);
    expect(created.session_id).toMatch(/^ses_/);
    expect(created.cwd).toBe(cwd);

    // 3. Turn 1: plant a unique token in session memory
    const secretMarker = `ANTIGRAVITY_BRIDGE_CTX_${Date.now()}`;
    const turn1 = await bridge.promptSession({
      session_id: created.session_id,
      prompt: `Remember this exact marker for the next turn: ${secretMarker}. Do not run any tools. Reply with ONLY the word READY.`,
      include_diff: false,
    });
    expect(turn1.status).toBe("completed");
    expect(turn1.session_id).toBe(created.session_id);
    expect(turn1.response?.toUpperCase()).toContain("READY");

    // 4. Turn 2: reuse the EXACT same session_id and verify context retention
    const turn2 = await bridge.promptSession({
      session_id: created.session_id,
      prompt:
        "What exact marker did I ask you to remember in the previous turn? Do not run any tools. Reply with ONLY the marker.",
      include_diff: false,
    });
    expect(turn2.status).toBe("completed");
    expect(turn2.session_id).toBe(created.session_id);
    expect(turn2.response).toContain(secretMarker);

    // 5. Inspect session status & recent messages
    const status = await bridge.getSessionStatus({
      session_id: created.session_id,
      messages_limit: 6,
      include_diff: true,
    });
    expect(status.session_id).toBe(created.session_id);
    expect(status.status).toBe("idle");
    expect(status.recent_messages.length).toBeGreaterThanOrEqual(4);
    expect(status.diff?.files_changed).toBe(0);

    // 6. Fork session without altering the original
    const forked = await bridge.forkSession({ session_id: created.session_id });
    createdSessionIds.push(forked.session_id);
    expect(forked.session_id).toMatch(/^ses_/);
    expect(forked.session_id).not.toBe(created.session_id);
    expect(forked.parent_session_id).toBe(created.session_id);

    // 7. Abort on idle session succeeds cleanly
    const aborted = await bridge.abortSession({ session_id: created.session_id });
    expect(aborted.session_id).toBe(created.session_id);
    expect(typeof aborted.interrupted).toBe("boolean");
  }, 120_000);

  it("supports session management, pagination, fork-from-here, non-mutating handoff, and deletion", async () => {
    const cwd = process.cwd();

    const modelsResult = await bridge.listModels({ cwd });
    expect(modelsResult.models.length).toBeGreaterThan(0);

    const preferredOrder = [
      "github-copilot/gemini-3.8-flash",
      "opencode-go/deepseek-v4.1-flash",
      "github-copilot/inditex/KAIA/deepseek-v4.1-flash",
      "opencode-go/glm-5.3-flash",
    ];
    const selectedModel =
      preferredOrder.find((m) => modelsResult.models.some((entry) => entry.model === m)) ??
      modelsResult.default_model ??
      modelsResult.models[0]?.model;

    const created = await bridge.createSession({
      cwd,
      title: "opencode-bridge E2E Phase 2-3 initial",
      ...(selectedModel !== undefined ? { model: selectedModel } : {}),
      permission_mode: "readonly",
    });
    createdSessionIds.push(created.session_id);

    const turn1 = await bridge.promptSession({
      session_id: created.session_id,
      prompt: "Reply with ONLY the word ALPHA. Do not run any tools.",
      include_diff: false,
    });
    expect(turn1.status).toBe("completed");

    // Rename & verify
    const renamed = await bridge.renameSession({
      session_id: created.session_id,
      title: "opencode-bridge E2E Phase 2-3 renamed",
    });
    expect(renamed.title).toBe("opencode-bridge E2E Phase 2-3 renamed");

    const statusBeforeHandoff = await bridge.getSessionStatus({
      session_id: created.session_id,
      messages_limit: 10,
      include_diff: false,
    });
    expect(statusBeforeHandoff.title).toBe("opencode-bridge E2E Phase 2-3 renamed");
    const firstMsgId = statusBeforeHandoff.recent_messages[0]?.id;
    expect(firstMsgId).toBeDefined();

    // Archive, list with include_archived, and unarchive
    await bridge.setSessionArchived({ session_id: created.session_id, archived: true });
    const archivedList = await bridge.listSessions({
      cwd,
      include_archived: true,
      limit: 50,
    });
    expect(archivedList.sessions.some((s) => s.session_id === created.session_id)).toBe(true);
    await bridge.setSessionArchived({ session_id: created.session_id, archived: false });

    // Fork from here (before_message_id)
    if (firstMsgId) {
      const forkedFromMsg = await bridge.forkSession({
        session_id: created.session_id,
        before_message_id: firstMsgId,
      });
      createdSessionIds.push(forkedFromMsg.session_id);
      expect(forkedFromMsg.session_id).toMatch(/^ses_/);
      expect(forkedFromMsg.session_id).not.toBe(created.session_id);
    }

    // Pagination check when >= 2 sessions exist
    const page1 = await bridge.listSessions({ cwd, limit: 1 });
    expect(page1.sessions.length).toBeLessThanOrEqual(1);
    if (page1.next_cursor) {
      const page2 = await bridge.listSessions({ cwd, limit: 1, cursor: page1.next_cursor });
      expect(page2.sessions[0]?.session_id).not.toBe(page1.sessions[0]?.session_id);
    }

    // Non-mutating AI handoff summary
    const summary = await bridge.summarizeSession({
      session_id: created.session_id,
      focus: "What single word was requested?",
    });
    expect(summary.summary.trim().length).toBeGreaterThan(0);

    const statusAfterHandoff = await bridge.getSessionStatus({
      session_id: created.session_id,
      messages_limit: 10,
      include_diff: false,
    });
    expect(statusAfterHandoff.recent_messages.length).toBe(
      statusBeforeHandoff.recent_messages.length,
    );

    // Structured timeline check (app-only backend API)
    const timeline = await bridge.getSessionTimeline({
      session_id: created.session_id,
      limit: 20,
    });
    expect(timeline.items.some((i) => i.kind === "user")).toBe(true);
    expect(timeline.items.some((i) => i.kind === "assistant" && i.text.trim().length > 0)).toBe(
      true,
    );

    // Explicit delete
    const deleted = await bridge.deleteSession({ session_id: created.session_id });
    expect(deleted.deleted).toBe(true);
  }, 120_000);
});
