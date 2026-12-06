import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { runDoctorCommand, runDoctorDiagnostics } from "../../src/doctor.js";
import {
  RUN_USAGE,
  parseRunCliArgs,
  runHeadlessCommand,
  type RunCliBackend,
} from "../../src/run-cli.js";
import { computeSha256Hex } from "../../src/ui-resource.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 14 run CLI arguments", () => {
  it("parses --session-id and --ndjson and documents them in RUN_USAGE", () => {
    const parsed = parseRunCliArgs([
      "--cwd",
      process.cwd(),
      "--prompt",
      "continue the task",
      "--session-id",
      "ses_phase14resume",
      "--ndjson",
    ]);

    expect(parsed.sessionId).toBe("ses_phase14resume");
    expect(parsed.ndjson).toBe(true);
    expect(parsed.json).toBe(false);
    expect(RUN_USAGE).toContain("--session-id");
    expect(RUN_USAGE).toContain("--ndjson");
  });

  it("rejects --session-id with --worktree, --json with --ndjson, and invalid session IDs", async () => {
    expect(() =>
      parseRunCliArgs([
        "--cwd",
        process.cwd(),
        "--prompt",
        "hello",
        "--session-id",
        "ses_phase14resume",
        "--worktree",
      ]),
    ).toThrow(/--session-id.*--worktree/i);

    expect(() =>
      parseRunCliArgs(["--cwd", process.cwd(), "--prompt", "hello", "--json", "--ndjson"]),
    ).toThrow(/mutually exclusive/i);

    expect(() =>
      parseRunCliArgs([
        "--cwd",
        process.cwd(),
        "--prompt",
        "hello",
        "--session-id",
        "not-a-session",
      ]),
    ).toThrow(/ses_/i);

    const stderr: string[] = [];
    const code = await runHeadlessCommand(
      ["--cwd", process.cwd(), "--prompt", "hello", "--json", "--ndjson"],
      {
        stdout: () => undefined,
        stderr: (line) => stderr.push(line),
        registerSignalHandlers: false,
      },
    );
    expect(code).toBe(2);
    expect(stderr.join("\n")).toContain("mutually exclusive");
  });
});

describe("Phase 14 headless run resumption", () => {
  it("resumes an explicit --session-id without calling createSession", async () => {
    const dir = await makeTempDir("ocb-phase14-resume-");
    let createCalls = 0;
    const promptCalls: string[] = [];
    const statusCalls: string[] = [];

    const backend: RunCliBackend = {
      createSession: () => {
        createCalls += 1;
        return Promise.reject(new Error("createSession must not be called when resuming"));
      },
      promptSession: (params) => {
        promptCalls.push(params.session_id);
        return Promise.resolve({
          session_id: params.session_id,
          status: "completed" as const,
          response: "resumed",
          model: "provider/org/model",
        });
      },
      getSessionStatus: (params) => {
        statusCalls.push(params.session_id);
        return Promise.resolve({
          session_id: params.session_id,
          title: "Existing session",
          cwd: dir,
          status: "idle" as const,
          updated_at: "2026-12-06T00:00:00.000Z",
          pending_permissions: [],
          recent_messages: [],
          cost_usd: 0.5,
        });
      },
      getActiveSecrets: () => [],
      close: () => undefined,
    };

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runHeadlessCommand(
      ["--cwd", dir, "--prompt", "continue", "--session-id", "ses_phase14resume", "--json"],
      {
        backend,
        config: loadConfig({}),
        env: {},
        registerSignalHandlers: false,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    expect(createCalls).toBe(0);
    expect(promptCalls).toEqual(["ses_phase14resume"]);
    expect(statusCalls).toEqual(["ses_phase14resume"]);

    const summary = JSON.parse(stdout.join("\n")) as {
      session_id?: string;
      status?: string;
      cost_usd?: number;
    };
    expect(summary.session_id).toBe("ses_phase14resume");
    expect(summary.status).toBe("completed");
    expect(summary.cost_usd).toBe(0.5);
  });
});

describe("Phase 14 headless NDJSON streaming", () => {
  it("streams valid, redacted started/progress/result events", async () => {
    const dir = await makeTempDir("ocb-phase14-ndjson-");
    const secret = "phase14-ndjson-secret";

    const backend: RunCliBackend = {
      createSession: () =>
        Promise.resolve({
          session_id: "ses_phase14ndjson",
          title: "NDJSON run",
          cwd: dir,
          permission_mode: "safe" as const,
        }),
      promptSession: (params, hooks) => {
        void hooks?.onProgress?.(1, `working with ${secret}`);
        void hooks?.onProgress?.(2, "almost done");
        return Promise.resolve({
          session_id: params.session_id,
          status: "completed" as const,
          response: `done ${secret}`,
        });
      },
      getSessionStatus: (params) =>
        Promise.resolve({
          session_id: params.session_id,
          title: "NDJSON run",
          cwd: dir,
          status: "idle" as const,
          updated_at: "2026-12-06T00:00:00.000Z",
          pending_permissions: [],
          recent_messages: [],
          cost_usd: 0.25,
        }),
      getActiveSecrets: () => [secret],
      close: () => undefined,
    };

    const stdout: string[] = [];
    const code = await runHeadlessCommand(["--cwd", dir, "--prompt", "go", "--ndjson"], {
      backend,
      config: loadConfig({}),
      env: { OPENCODE_PASSWORD: secret },
      registerSignalHandlers: false,
      stdout: (line) => stdout.push(line),
      stderr: () => undefined,
    });

    expect(code).toBe(0);
    expect(stdout).toHaveLength(4);
    const events = stdout.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((event) => event["type"])).toEqual([
      "started",
      "progress",
      "progress",
      "result",
    ]);
    expect(events[0]).toMatchObject({
      type: "started",
      session_id: "ses_phase14ndjson",
      cwd: dir,
    });
    expect(events[1]).toMatchObject({ type: "progress", step: 1 });
    expect(String(events[1]?.["message"])).toContain("[REDACTED]");
    expect(events[3]).toMatchObject({
      type: "result",
      status: "completed",
      response: "done [REDACTED]",
    });
    expect(stdout.join("\n")).not.toContain(secret);
  });
});

describe("Phase 14 doctor panel integrity and --fix", () => {
  it("validates panel.html against integrity.json and reports tampering or missing digests", async () => {
    const dataDir = await makeTempDir("ocb-phase14-doctor-");
    const panelDir = await makeTempDir("ocb-phase14-panel-");
    const html = "<!doctype html><html><body>phase14 panel</body></html>";
    await writeFile(join(panelDir, "panel.html"), html, "utf8");

    const config = loadConfig({ OPENCODE_BASE_URL: "http://127.0.0.1:47114" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ version: "2.4.0" }))),
    );

    const diagnosticsFor = (targetPanelDir: string) =>
      runDoctorDiagnostics({
        config,
        dataDir,
        env: {},
        panelDir: targetPanelDir,
        probeSse: () => Promise.resolve(),
      });

    await writeFile(
      join(panelDir, "integrity.json"),
      JSON.stringify({
        schema_version: 1,
        files: { "panel.html": computeSha256Hex(html) },
      }),
      "utf8",
    );
    const valid = await diagnosticsFor(panelDir);
    expect(valid.checks.find((check) => check.name === "panel_integrity")?.status).toBe("ok");

    await writeFile(
      join(panelDir, "integrity.json"),
      JSON.stringify({ schema_version: 1, files: { "panel.html": "0".repeat(64) } }),
      "utf8",
    );
    const tampered = await diagnosticsFor(panelDir);
    const tamperedCheck = tampered.checks.find((check) => check.name === "panel_integrity");
    expect(tamperedCheck?.status).toBe("fail");
    expect(tamperedCheck?.detail).toMatch(/integrity/i);

    await writeFile(
      join(panelDir, "integrity.json"),
      JSON.stringify({ schema_version: 1, files: {} }),
      "utf8",
    );
    const missingDigest = await diagnosticsFor(panelDir);
    const missingCheck = missingDigest.checks.find((check) => check.name === "panel_integrity");
    expect(missingCheck?.status).toBe("fail");
    expect(missingCheck?.detail).toMatch(/panel\.html/);

    const unbuiltDir = await makeTempDir("ocb-phase14-unbuilt-");
    const unbuilt = await diagnosticsFor(unbuiltDir);
    expect(unbuilt.checks.find((check) => check.name === "panel_integrity")?.status).toBe("warn");
  });

  it("creates a missing data directory with --fix and records the remediation", async () => {
    const root = await makeTempDir("ocb-phase14-fix-");
    const target = join(root, "nested", "data");
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });

    const config = loadConfig({ OPENCODE_BASE_URL: "http://127.0.0.1:47115" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ version: "2.4.0" }))),
    );

    const help: string[] = [];
    expect(
      await runDoctorCommand(["--help"], {
        stdout: (line) => help.push(line),
        stderr: () => undefined,
      }),
    ).toBe(0);
    expect(help.join("\n")).toContain("--fix");

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runDoctorCommand(["--fix", `--data-dir=${target}`], {
      config,
      env: {},
      probeSse: () => Promise.resolve(),
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const info = await stat(target);
    expect(info.isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect(info.mode & 0o777).toBe(0o700);
    }

    const output = stdout.join("\n");
    expect(output).toContain("Applied fixes:");
    expect(output).toContain(`Created data directory ${target}`);
    expect(output).toContain("panel_integrity");

    const jsonTarget = join(root, "json-data");
    const jsonStdout: string[] = [];
    const jsonCode = await runDoctorCommand(["--fix", "--json", `--data-dir=${jsonTarget}`], {
      config,
      env: {},
      probeSse: () => Promise.resolve(),
      stdout: (line) => jsonStdout.push(line),
      stderr: () => undefined,
    });
    expect(jsonCode).toBe(0);
    const report = JSON.parse(jsonStdout.join("\n")) as {
      data_dir?: string;
      fixes?: string[];
    };
    expect(report.data_dir).toBe(jsonTarget);
    expect(report.fixes?.join(" ")).toContain(`Created data directory ${jsonTarget}`);
  });
});
