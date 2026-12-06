import type { OpenCodeClient } from "@opencode/client";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { formatLiveStatusSystemMessage, LiveStatusStore } from "../../src/live-status.js";
import { createLogger } from "../../src/logger.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";
import { isConnectionError } from "../../src/opencode/discovery-manager.js";
import {
  exportSessionMarkdown,
  importSessionTransfer,
  type SessionTransferPayload,
} from "../../src/opencode/export.js";
import { buildSessionPromptInput } from "../../src/opencode/waiter.js";
import { createWorktree, removeWorktree } from "../../src/opencode/worktrees.js";
import { parseRunCliArgs } from "../../src/run-cli.js";
import { redactObjectStrings } from "../../src/secrets.js";
import {
  assertValidGitBranchName,
  buildSessionPermissions,
  evaluateRuntimePermission,
  isApprovedOpenCodeTempPath,
  resolveAndValidateCwd,
} from "../../src/security.js";
import { LocalTelemetryStore } from "../../src/telemetry.js";
import { PanelIntegrityError, verifyPanelHtmlIntegrity } from "../../src/ui-resource.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });

describe("Phase 12 security & engine hardening (v1.0.1)", () => {
  let rootDir = "";
  let allowedDir = "";
  let outsideDir = "";

  beforeAll(async () => {
    rootDir = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-p12-")));
    allowedDir = path.join(rootDir, "allowed");
    outsideDir = path.join(rootDir, "outside");
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
  });

  afterAll(async () => {
    if (rootDir.length > 0) await rm(rootDir, { recursive: true, force: true });
  });

  it("blocks worktree start_command in readonly/safe modes and validates git branch names (S1)", async () => {
    const fakeClient = {
      location: { get: vi.fn().mockResolvedValue({ project: { id: "proj_1" } }) },
      worktree: {
        create: vi.fn().mockResolvedValue({ directory: allowedDir }),
        remove: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue([]),
      },
      shell: { create: vi.fn() },
    } as unknown as OpenCodeClient;

    await expect(
      createWorktree(fakeClient, {
        cwd: allowedDir,
        permissionMode: "readonly",
        startCommand: "echo hi",
      }),
    ).rejects.toThrow(/readonly/i);

    await expect(
      createWorktree(fakeClient, {
        cwd: allowedDir,
        permissionMode: "safe",
        startCommand: "cat .env",
      }),
    ).rejects.toThrow(/start_command rejected/i);

    await expect(
      createWorktree(fakeClient, {
        cwd: allowedDir,
        permissionMode: "safe",
        branch: "--orphan",
      }),
    ).rejects.toThrow(/Invalid Git branch name/i);

    expect(() => assertValidGitBranchName("feat/phase-12")).not.toThrow();
    expect(() => assertValidGitBranchName("-B")).toThrow();
    expect(() => assertValidGitBranchName("a..b")).toThrow();

    await expect(
      removeWorktree(fakeClient, {
        cwd: allowedDir,
        directory: outsideDir,
        allowedRoots: [allowedDir],
        permissionMode: "safe",
      }),
    ).rejects.toThrow(/OPENCODE_ALLOWED_ROOTS/i);

    await expect(
      removeWorktree(fakeClient, {
        cwd: allowedDir,
        directory: allowedDir,
        permissionMode: "safe",
      }),
    ).rejects.toThrow(/primary workspace/i);
  });

  it("validates prompt file attachments against SSRF, sensitive files, and allowedRoots (S2)", () => {
    const baseOpts = {
      sessionID: "ses_p12attach",
      promptText: "inspect",
      timeoutMs: 5_000,
      includeDiff: false,
      effectiveMode: "safe" as const,
      hooks: {},
      sessionCwd: allowedDir,
      allowedRoots: [allowedDir],
    };

    expect(() =>
      buildSessionPromptInput({
        ...baseOpts,
        attachments: { files: ["http://169.254.169.254/latest/meta-data/"] },
      }),
    ).toThrow(/URI scheme is not permitted/i);

    expect(() =>
      buildSessionPromptInput({
        ...baseOpts,
        attachments: { files: [".env"] },
      }),
    ).toThrow(/sensitive file/i);

    expect(() =>
      buildSessionPromptInput({
        ...baseOpts,
        attachments: { files: [path.join(outsideDir, "secret.txt")] },
      }),
    ).toThrow(/OPENCODE_ALLOWED_ROOTS/i);

    const valid = buildSessionPromptInput({
      ...baseOpts,
      attachments: { files: ["src/index.ts"] },
    });
    expect(valid.files?.[0]?.uri).toMatch(/^file:/);
    expect(valid.files?.[0]?.name).toBe("index.ts");
  });

  it("refuses file-level symlink overwrite in exportSessionMarkdown and enforces import depth/permissions (S3 & S4)", async () => {
    const exportDir = path.join(allowedDir, ".opencode", "exports");
    await mkdir(exportDir, { recursive: true });
    const victimFile = path.join(outsideDir, "victim.txt");
    await writeFile(victimFile, "do-not-overwrite", "utf8");
    const symlinkTarget = path.join(exportDir, "opencode-ses_symlink1.md");

    let symlinkCreated = false;
    try {
      await symlink(victimFile, symlinkTarget);
      symlinkCreated = true;
    } catch {
      // Symlink creation may require elevation on Windows.
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue({
          id: "ses_symlink1",
          projectID: "proj_1",
          title: "Symlink test",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1_000, updated: 2_000 },
          location: { directory: allowedDir },
        }),
      },
      message: {
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      },
    } as unknown as OpenCodeClient;

    await expect(
      exportSessionMarkdown(fakeClient, "ses_symlink1", [], true, {
        permissionMode: "readonly",
      }),
    ).rejects.toThrow(/readonly/i);

    if (symlinkCreated) {
      await expect(
        exportSessionMarkdown(fakeClient, "ses_symlink1", [], true, {
          allowedRoots: [allowedDir],
        }),
      ).rejects.toThrow(/symlink|ELOOP/i);
      expect(await readFile(victimFile, "utf8")).toBe("do-not-overwrite");
    }

    // Deeply nested import payload must fail closed (> 64 depth).
    let deep: unknown = "sk-deep-secret-value-12345678901234567890";
    for (let i = 0; i < 70; i += 1) {
      deep = { nested: deep };
    }
    const importMock = vi.fn().mockResolvedValue({
      id: "ses_imp1",
      title: "Imported",
      location: { directory: allowedDir },
    });
    const importClient = {
      experimental: { session: { import: importMock } },
    } as unknown as OpenCodeClient;

    await expect(
      importSessionTransfer(importClient, {
        data: {
          info: { id: "ses_deep", location: { directory: allowedDir } },
          messages: [deep],
        } as unknown as SessionTransferPayload,
        cwd: allowedDir,
        allowedRoots: [allowedDir],
        permissionMode: "readonly",
      }),
    ).rejects.toThrow(/maximum nesting depth/i);

    // Normal import overwrites info.permissions with bridge ruleset.
    await importSessionTransfer(importClient, {
      data: {
        info: {
          id: "ses_clean",
          permissions: [],
          location: { directory: allowedDir },
        },
        messages: [{ id: "m1", type: "user", text: "hi" }],
      } as unknown as SessionTransferPayload,
      cwd: allowedDir,
      allowedRoots: [allowedDir],
      permissionMode: "readonly",
    });
    const sent = importMock.mock.calls[0]?.[0] as {
      info?: { permissions?: Array<{ action: string; effect: string }> };
    };
    expect(sent?.info?.permissions?.some((r) => r.action === "bash" && r.effect === "deny")).toBe(
      true,
    );
  });

  it("hardens shell guardrails, temp symlink ancestor check, and cwd root symlink check (S5)", async () => {
    expect(
      evaluateRuntimePermission({ action: "bash", resources: ["cat<.env"] }, "auto").decision,
    ).toBe("reject");
    expect(evaluateRuntimePermission({ action: "bash", resources: ["env"] }, "auto").decision).toBe(
      "reject",
    );
    expect(
      evaluateRuntimePermission(
        { action: "bash", resources: ["git push --force-with-lease origin feat"] },
        "auto",
      ).decision,
    ).toBe("once");
    expect(
      evaluateRuntimePermission(
        { action: "bash", resources: ['git log --format="%h %s" C:\\repo'] },
        "auto",
      ).decision,
    ).toBe("once");

    const roRules = buildSessionPermissions("readonly");
    expect(
      roRules.some((r) => r.action === "grep" && r.resource === "*.env" && r.effect === "deny"),
    ).toBe(true);
    expect(roRules.some((r) => r.action === "external_directory" && r.effect === "allow")).toBe(
      false,
    );

    if (process.platform !== "win32") {
      const rootLink = path.join(allowedDir, "root-link");
      await symlink("/", rootLink);
      await expect(resolveAndValidateCwd(rootLink)).rejects.toThrow(/filesystem root/i);

      const tmpOpencode = path.join(tmpdir(), "opencode");
      await mkdir(tmpOpencode, { recursive: true });
      const escapeLink = path.join(tmpOpencode, `p12-escape-${Date.now()}`);
      try {
        await symlink(outsideDir, escapeLink);
        expect(isApprovedOpenCodeTempPath(path.join(escapeLink, "nonexistent.txt"))).toBe(false);
      } finally {
        await rm(escapeLink, { force: true });
      }
    }
  });

  it("fails closed when panel.html is missing from integrity manifest (S6)", () => {
    expect(() =>
      verifyPanelHtmlIntegrity("<!doctype html>", { schema_version: 1, files: {} }),
    ).toThrow(PanelIntegrityError);
  });

  it("redacts object strings before JSON.stringify without corrupting JSON on Set-Cookie (S7)", () => {
    const payload = {
      status: "completed",
      response: "Header Set-Cookie: session=supersecret123; HttpOnly",
      nested: { token: "sk-1234567890123456789012345" },
    };
    const serialized = JSON.stringify(redactObjectStrings(payload, ["supersecret123"]));
    const parsed = JSON.parse(serialized) as {
      status: string;
      response: string;
      nested: { token: string };
    };
    expect(parsed.status).toBe("completed");
    expect(parsed.response).not.toContain("supersecret123");
    expect(parsed.nested.token).toBe("[REDACTED]");
  });

  it("strips Unicode bidi overrides in live-status.json and protects telemetry from toString/EBUSY", async () => {
    const store = new LiveStatusStore(path.join(rootDir, "live-bidi"));
    await store.upsert({
      session_id: "ses_bidi1234",
      title: "Fix \u202Eoverride\u202C bug",
      status: "running",
      phase: "editing",
      latest_milestone: "Step 1 \u200Bhidden",
      updated_at: new Date().toISOString(),
    });
    const snapshot = await store.read();
    const message = formatLiveStatusSystemMessage(snapshot);
    expect(message).toBeDefined();
    expect(message).not.toContain("\u202E");
    expect(message).not.toContain("\u200B");

    // Telemetry: prototype key collision ("toString") & EBUSY preservation.
    const telemetryDir = path.join(rootDir, "telemetry-p12");
    const telemetry = new LocalTelemetryStore(telemetryDir, { enabled: true });
    await telemetry.recordToolCall("toString", true);
    const snap = await telemetry.read();
    expect(Object.getOwnPropertyDescriptor(snap.by_tool, "toString")?.value).toEqual({
      calls: 1,
      errors: 0,
    });

    const ebusyErr = Object.assign(new Error("busy"), { code: "EBUSY" });
    const busyStore = new LocalTelemetryStore(telemetryDir, {
      enabled: true,
      fsOps: {
        stat: () => Promise.reject(ebusyErr),
      },
    });
    await busyStore.recordToolCall("opencode_prompt", true);
    const afterBusy = await telemetry.read();
    expect(afterBusy.totals.tool_calls).toBe(1);
  });

  it("recognizes AggregateError & ENETUNREACH in isConnectionError and allows dash-prefixed --prompt in run-cli", () => {
    const agg = new AggregateError(
      [Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
      "AggregateError",
    );
    expect(isConnectionError(agg)).toBe(true);
    expect(
      isConnectionError(Object.assign(new Error("unreachable"), { code: "ENETUNREACH" })),
    ).toBe(true);

    const parsed = parseRunCliArgs(["--cwd", allowedDir, "--prompt", "- Fix failing tests"]);
    expect(parsed.prompt).toBe("- Fix failing tests");
  });

  it("unblocks delivery=steer while a blocking wait=true prompt is running (B1)", async () => {
    const gate = { resolve: () => undefined as void };
    const waitGate = new Promise<void>((resolve) => {
      gate.resolve = resolve;
    });
    const promptCalls: Array<Record<string, unknown>> = [];
    let settled = false;
    const fakeClient = {
      session: {
        get: vi.fn().mockImplementation(() =>
          Promise.resolve({
            id: "ses_steer1",
            projectID: "proj_1",
            title: "Steer test",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: {
              created: 1_000,
              updated: 2_000,
              busy: settled ? 1_000 : 2_000,
              idle: settled ? 2_000 : 1_000,
            },
            location: { directory: allowedDir },
            permissions: [],
          }),
        ),
        prompt: vi.fn().mockImplementation((input: Record<string, unknown>) => {
          promptCalls.push(input);
          return Promise.resolve({ id: "inbox_1", time: { created: 1_500 } });
        }),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              id: "msg_a1",
              type: "assistant",
              time: { created: 1_600, completed: 1_700 },
              content: [{ type: "text", text: "Switched to bar.ts" }],
            },
          ],
          cursor: {},
        }),
      },
      event: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" };
            await waitGate;
            settled = true;
            yield { type: "session.execution.succeeded", data: { sessionID: "ses_steer1" } };
          },
        }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 5_000,
    });

    const blockingTurn = service.promptSession({
      session_id: "ses_steer1",
      prompt: "long running task",
      wait: true,
      include_diff: false,
      timeout_ms: 5_000,
    });

    await vi.waitFor(() => expect(promptCalls.length).toBe(1));

    // Steering call must NOT deadlock behind blockingTurn!
    const steerResult = await service.promptSession({
      session_id: "ses_steer1",
      prompt: "switch to bar.ts",
      delivery: "steer",
      wait: false,
    });
    expect(steerResult.status).toBe("running");
    expect(promptCalls.length).toBe(2);
    expect(promptCalls[1]?.["delivery"]).toBe("steer");

    gate.resolve();
    const final = await blockingTurn;
    expect(final.status).toBe("completed");
  });
});
