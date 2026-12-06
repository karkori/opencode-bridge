import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { discoverOpenCodeEndpoint, verifyTlsCertificatePin } from "../../src/discovery.js";
import { runDoctorCommand, runDoctorDiagnostics } from "../../src/doctor.js";
import { createLogger } from "../../src/logger.js";
import { PreferencesStore } from "../../src/preferences.js";
import { parseRunCliArgs, runHeadlessCommand, type RunCliBackend } from "../../src/run-cli.js";
import { isModelAllowed } from "../../src/security.js";
import { LocalTelemetryStore } from "../../src/telemetry.js";
import { PanelIntegrityError, computeSha256Hex, loadPanelHtml } from "../../src/ui-resource.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Phase 11 doctor diagnostics", () => {
  it("reports daemon, SSE and data-dir health without leaking the password", async () => {
    const dataDir = await makeTempDir("oc-bridge-doctor-");
    const password = ["phase11", "doctor", "secret"].join("-");
    const config = loadConfig({
      OPENCODE_BASE_URL: "http://127.0.0.1:47111",
      OPENCODE_PASSWORD: password,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ version: "2.4.0", pid: 1234 }))),
    );

    const report = await runDoctorDiagnostics({
      config,
      dataDir,
      env: {},
      probeSse: () => Promise.resolve(),
    });

    expect(report.ok).toBe(true);
    expect(report.data_dir).toBe(dataDir);
    const byName = new Map(report.checks.map((check) => [check.name, check]));
    expect(byName.get("opencode_daemon")?.status).toBe("ok");
    expect(byName.get("sse_stream")?.status).toBe("ok");
    expect(byName.get("data_dir")?.status).toBe("ok");
    expect(byName.get("plugin_hooks")?.status).not.toBe("fail");
    expect(JSON.stringify(report)).not.toContain(password);
  });

  it("prints a parseable --json report and returns 0 when healthy", async () => {
    const dataDir = await makeTempDir("oc-bridge-doctor-json-");
    const config = loadConfig({ OPENCODE_BASE_URL: "http://127.0.0.1:47112" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ version: "2.4.0" }))),
    );

    const out: string[] = [];
    const err: string[] = [];
    const code = await runDoctorCommand(["--json", `--data-dir=${dataDir}`], {
      config,
      env: {},
      probeSse: () => Promise.resolve(),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const report = JSON.parse(out.join("\n")) as {
      ok: boolean;
      checks: Array<{ name: string; status: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThan(0);
  });
});

describe("Phase 11 headless run CLI", () => {
  it("parses validated run arguments", () => {
    const parsed = parseRunCliArgs([
      "--cwd",
      process.cwd(),
      "--prompt",
      "hello",
      "--model",
      "provider/org/model#high",
      "--json",
      "--no-diff",
    ]);
    expect(parsed.cwd).toBe(process.cwd());
    expect(parsed.prompt).toBe("hello");
    expect(parsed.model).toBe("provider/org/model#high");
    expect(parsed.json).toBe(true);
    expect(parsed.includeDiff).toBe(false);

    expect(() => parseRunCliArgs(["--prompt", "hello"])).toThrow(/explicit workspace directory/);
    expect(() => parseRunCliArgs(["--cwd", process.cwd()])).toThrow(/--prompt/);
    expect(() =>
      parseRunCliArgs(["--cwd", process.cwd(), "--prompt", "x", "--permission-mode", "open"]),
    ).toThrow(/permission-mode/);
  });

  it("runs one headless prompt through the backend and prints a JSON summary", async () => {
    const config = loadConfig({});
    const calls: string[] = [];
    const backend: RunCliBackend = {
      createSession: (params) => {
        calls.push("createSession");
        return Promise.resolve({
          session_id: "ses_phase11_headless",
          title: "Headless",
          cwd: params.cwd,
          permission_mode: "safe" as const,
        });
      },
      promptSession: () => {
        calls.push("promptSession");
        return Promise.resolve({
          session_id: "ses_phase11_headless",
          status: "completed" as const,
          model: "provider/org/model",
          response: "done",
        });
      },
      getSessionStatus: () =>
        Promise.resolve({
          session_id: "ses_phase11_headless",
          title: "Headless",
          cwd: process.cwd(),
          status: "idle" as const,
          updated_at: "2026-12-06T00:00:00.000Z",
          pending_permissions: [],
          recent_messages: [],
          cost_usd: 0.25,
        }),
      getActiveSecrets: () => [],
      close: () => calls.push("close"),
    };

    const out: string[] = [];
    const err: string[] = [];
    const code = await runHeadlessCommand(
      ["--cwd", process.cwd(), "--prompt", "summarize", "--json"],
      {
        backend,
        config,
        env: {},
        registerSignalHandlers: false,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const summary = JSON.parse(out.join("\n")) as {
      status: string;
      session_id: string;
      cost_usd?: number;
      model?: string;
    };
    expect(summary.status).toBe("completed");
    expect(summary.session_id).toBe("ses_phase11_headless");
    expect(summary.cost_usd).toBe(0.25);
    expect(summary.model).toBe("provider/org/model");
    expect(calls).toEqual(["createSession", "promptSession", "close"]);
  });
});

describe("Phase 11 opt-in local telemetry", () => {
  it("is inert when disabled", async () => {
    const dir = await makeTempDir("oc-bridge-telemetry-off-");
    const store = new LocalTelemetryStore(dir, { enabled: false });
    await store.recordToolCall("opencode_prompt", true);
    await store.recordTimeout();
    await store.recordSseFallback();

    const snapshot = await store.read();
    expect(snapshot.totals).toEqual({
      tool_calls: 0,
      tool_errors: 0,
      sse_fallbacks: 0,
      timeouts: 0,
    });
    await expect(stat(store.getPath())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("records sanitized tool counters when explicitly enabled", async () => {
    const dir = await makeTempDir("oc-bridge-telemetry-on-");
    const store = new LocalTelemetryStore(dir, { enabled: true });
    await store.recordToolCall("opencode_prompt", true);
    await store.recordToolCall("opencode_prompt", false);
    await store.recordToolCall("../escape path", false);
    await store.recordTimeout();
    await store.recordSseFallback();

    const snapshot = await store.read();
    expect(snapshot.totals.tool_calls).toBe(3);
    expect(snapshot.totals.tool_errors).toBe(2);
    expect(snapshot.totals.timeouts).toBe(1);
    expect(snapshot.totals.sse_fallbacks).toBe(1);
    expect(snapshot.by_tool["opencode_prompt"]).toEqual({ calls: 2, errors: 1 });
    expect(snapshot.by_tool[".._escape_path"]).toEqual({ calls: 1, errors: 1 });

    const persisted = JSON.parse(await readFile(store.getPath(), "utf8")) as {
      schema_version: number;
      by_tool: Record<string, unknown>;
    };
    expect(persisted.schema_version).toBe(1);
    expect(Object.keys(persisted.by_tool).every((name) => !name.includes("/"))).toBe(true);
  });
});

describe("Phase 11 discovery hardening", () => {
  it("rejects invalid TLS pins before opening a socket", async () => {
    await expect(verifyTlsCertificatePin("http://example.com", "0".repeat(64))).rejects.toThrow(
      /only supported for https/i,
    );
    await expect(verifyTlsCertificatePin("https://example.com", "not-a-pin")).rejects.toThrow(
      /64 hexadecimal/i,
    );
  });

  it("fails over across multiple configured daemons", async () => {
    const config = loadConfig({
      OPENCODE_BASE_URL: "http://127.0.0.1:47901",
      OPENCODE_REMOTE_URLS: "http://127.0.0.1:47902",
    });
    const fetchFn = vi.fn((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes(":47901")) return Promise.reject(new TypeError("fetch failed"));
      return Promise.resolve(jsonResponse({ version: "2.4.0" }));
    }) as unknown as typeof globalThis.fetch;

    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger, { fetchFn });
    expect(endpoint.url).toBe("http://127.0.0.1:47902");
    expect(endpoint.version).toBe("2.4.0");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("Phase 11 panel integrity manifest", () => {
  it("serves a panel that matches integrity.json and rejects tampering", async () => {
    const dir = await makeTempDir("oc-bridge-panel-");
    const panelPath = join(dir, "panel.html");
    const html = "<!doctype html><html><body>phase11 panel</body></html>";
    await writeFile(panelPath, html, "utf8");
    await writeFile(
      join(dir, "integrity.json"),
      JSON.stringify({
        schema_version: 1,
        files: { "panel.html": computeSha256Hex(html), "server.mjs": computeSha256Hex("x") },
      }),
      "utf8",
    );

    await expect(loadPanelHtml({ panelPath, verifyIntegrity: true, env: {} })).resolves.toBe(html);

    await writeFile(panelPath, `${html}\n<!-- tampered -->`, "utf8");
    await expect(
      loadPanelHtml({ panelPath, verifyIntegrity: true, env: {} }),
    ).rejects.toBeInstanceOf(PanelIntegrityError);
  });
});

describe("Phase 11 session templates", () => {
  it("persists templates and enforces the model policy", async () => {
    const dir = await makeTempDir("oc-bridge-templates-");
    const config = loadConfig({
      OPENCODE_ALLOWED_MODELS: "provider/allowed",
      OPENCODE_BLOCKED_MODELS: "provider/blocked",
    });
    const store = new PreferencesStore(dir, silentLogger, {
      validateModel: (model) => isModelAllowed(model, config),
    });

    const updated = await store.update(
      {
        session_templates: [
          { id: "tpl-1", name: "Review", model: "provider/allowed#high", permission_mode: "safe" },
          { id: "tpl-2", name: "Docs", cwd: process.cwd(), agent: "docs" },
        ],
      },
      config,
    );
    expect(updated.session_templates).toHaveLength(2);
    expect(updated.session_templates?.[0]?.model).toBe("provider/allowed#high");

    const reloaded = new PreferencesStore(dir, silentLogger, {
      validateModel: (model) => isModelAllowed(model, config),
    });
    const persisted = await reloaded.load();
    expect(persisted.session_templates?.map((template) => template.id)).toEqual(["tpl-1", "tpl-2"]);

    await expect(
      store.update(
        { session_templates: [{ id: "tpl-3", name: "Nope", model: "provider/blocked" }] },
        config,
      ),
    ).rejects.toThrow(/blocked|not allowed/i);
  });

  it("drops template models rejected by the current policy on load", async () => {
    const dir = await makeTempDir("oc-bridge-templates-policy-");
    await writeFile(
      join(dir, "preferences.json"),
      JSON.stringify({
        schema_version: 1,
        session_templates: [
          { id: "tpl-legacy", name: "Legacy", model: "provider/blocked" },
          { id: "tpl-ok", name: "Good", model: "provider/allowed" },
        ],
      }),
      "utf8",
    );
    const config = loadConfig({
      OPENCODE_ALLOWED_MODELS: "provider/allowed",
      OPENCODE_BLOCKED_MODELS: "provider/blocked",
    });
    const store = new PreferencesStore(dir, silentLogger, {
      validateModel: (model) => isModelAllowed(model, config),
    });

    const defaults = await store.load();
    expect(defaults.session_templates).toHaveLength(2);
    expect(defaults.session_templates?.[0]).toEqual({ id: "tpl-legacy", name: "Legacy" });
    expect(defaults.session_templates?.[1]?.model).toBe("provider/allowed");
  });
});
