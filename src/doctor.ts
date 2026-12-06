/**
 * `opencode-bridge doctor` — fast, read-only diagnostics for the local bridge.
 *
 * The doctor never mutates an OpenCode session, never starts a daemon (unless
 * the caller's config already enables `OPENCODE_AUTO_START`) and never prints
 * credentials. Discovery runs through the same `discoverOpenCodeEndpoint`
 * helper used by the MCP server, and every emitted line is passed through the
 * shared `redactSecrets` filter.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { type BridgeConfig, loadConfig, redactSecrets } from "./config.js";
import { type DiscoveredEndpoint, discoverOpenCodeEndpoint } from "./discovery.js";
import type { Logger } from "./logger.js";
import { resolveDefaultDataDir } from "./preferences.js";
import { redactObjectStrings } from "./secrets.js";
import { SERVER_VERSION } from "./server.js";
import {
  PANEL_INTEGRITY_MAX_BYTES,
  PANEL_MAX_BYTES,
  type PanelIntegrityManifest,
  verifyPanelHtmlIntegrity,
} from "./ui-resource.js";

export type DoctorCheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheckItem {
  readonly name: string;
  readonly status: DoctorCheckStatus;
  readonly detail: string;
  readonly duration_ms?: number;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly version: string;
  readonly platform: string;
  readonly node_version: string;
  readonly data_dir: string;
  readonly checks: readonly DoctorCheckItem[];
  /** Remediation applied by `doctor --fix`, when requested. */
  readonly fixes?: readonly string[];
  readonly generated_at: string;
}

export type DoctorSseProbe = (
  url: string,
  headers: Readonly<Record<string, string>>,
) => Promise<void>;

export interface DoctorOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly dataDir?: string;
  readonly config?: BridgeConfig;
  readonly probeSse?: DoctorSseProbe;
  /** Directory holding the deployed panel.html/integrity.json; defaults to the module directory. */
  readonly panelDir?: string;
  /** Clock override, mainly for deterministic tests. */
  readonly now?: () => number;
}

export interface DoctorCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly dataDir?: string;
  readonly config?: BridgeConfig;
  readonly probeSse?: DoctorSseProbe;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly now?: () => number;
}

const MINIMUM_NODE_MAJOR = 20;
const SSE_PROBE_TIMEOUT_MS = 4_000;
const DOCTOR_USAGE = "Usage: opencode-bridge doctor [--json] [--fix] [--data-dir=<path>]";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const silentLogger: Logger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function writeStdoutLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

function writeStderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { readonly value: string; readonly nextIndex: number } {
  if (inlineValue !== undefined) {
    const trimmed = inlineValue.trim();
    if (trimmed.length === 0) {
      throw new Error(`Missing value for ${flag}. Pass ${flag} <value> or ${flag}=<value>.`);
    }
    return { value: trimmed, nextIndex: index };
  }
  const candidate = argv[index + 1];
  if (candidate === undefined || candidate.trim().length === 0 || candidate.startsWith("-")) {
    throw new Error(`Missing value for ${flag}. Pass ${flag} <value> or ${flag}=<value>.`);
  }
  return { value: candidate.trim(), nextIndex: index + 1 };
}

function nodeMajorVersion(version: string): number | undefined {
  const match = /^v?(\d+)(?:\.|$)/.exec(version.trim());
  const major = match?.[1];
  if (major === undefined) return undefined;
  const parsed = Number.parseInt(major, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function expandDataDirPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return resolvePath(homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolvePath(homedir(), trimmed.slice(2));
  }
  return resolvePath(trimmed);
}

function buildApiUrl(baseUrl: string, path: string): URL {
  const parsed = new URL(baseUrl);
  parsed.search = "";
  parsed.hash = "";
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/api/${path}`;
  return parsed;
}

async function defaultProbeSse(
  baseUrl: string,
  headers: Readonly<Record<string, string>>,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SSE_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(buildApiUrl(baseUrl, "event"), {
      method: "GET",
      headers: { ...headers, accept: "text/event-stream" },
      signal: controller.signal,
    });
    try {
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("text/event-stream")) {
        throw new Error(
          `unexpected content-type "${contentType.length > 0 ? contentType : "none"}"`,
        );
      }
    } finally {
      const body = response.body;
      if (body !== null) {
        await body.cancel().catch(() => undefined);
      }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`timed out after ${SSE_PROBE_TIMEOUT_MS} ms`);
    }
    throw new Error(errorMessage(error));
  } finally {
    clearTimeout(timer);
  }
}

async function probeDataDirWritable(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const probePath = join(dataDir, `.doctor-${process.pid}-${randomUUID()}.tmp`);
  try {
    const handle = await open(probePath, "w", 0o600);
    try {
      await handle.writeFile("ok", "utf8");
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
  } finally {
    await unlink(probePath).catch(() => undefined);
  }
}

async function findExistingFile(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function bundleCandidates(): {
  readonly hooks: readonly string[];
  readonly hook: readonly string[];
} {
  return {
    hooks: [
      join(MODULE_DIR, "hooks.json"),
      join(MODULE_DIR, "..", "hooks.json"),
      join(process.cwd(), "dist", "plugin", "hooks.json"),
    ],
    hook: [
      join(MODULE_DIR, "pre-invocation-hook.mjs"),
      join(MODULE_DIR, "..", "dist", "pre-invocation-hook.mjs"),
      join(process.cwd(), "dist", "plugin", "dist", "pre-invocation-hook.mjs"),
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDoctorDataDir(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  const trimmed = explicit?.trim();
  return trimmed !== undefined && trimmed.length > 0
    ? expandDataDirPath(trimmed)
    : resolvePath(resolveDefaultDataDir(env));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function fileSize(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

interface PanelIntegrityCheck {
  readonly status: DoctorCheckStatus;
  readonly detail: string;
}

async function checkPanelIntegrity(panelDir: string): Promise<PanelIntegrityCheck> {
  const panelPath = join(panelDir, "panel.html");
  const integrityPath = join(panelDir, "integrity.json");
  const [panelSize, integritySize] = await Promise.all([
    fileSize(panelPath),
    fileSize(integrityPath),
  ]);

  if (panelSize === undefined && integritySize === undefined) {
    const sourceHint =
      basename(panelDir) === "src" ? " Doctor is running from an unbuilt src/ checkout." : "";
    return {
      status: "warn",
      detail: `No bundled panel.html or integrity.json found in ${panelDir}.${sourceHint} Run \`npm run build\` to produce the plugin bundle.`,
    };
  }
  if (panelSize === undefined) {
    return {
      status: "fail",
      detail: `Found ${integrityPath} but panel.html is missing next to it; rebuild the plugin bundle.`,
    };
  }
  if (integritySize === undefined) {
    return {
      status: "warn",
      detail: `Found ${panelPath} but integrity.json is missing; the panel cannot be verified. Run \`npm run build\` to regenerate it.`,
    };
  }
  if (panelSize > PANEL_MAX_BYTES) {
    return {
      status: "fail",
      detail: `panel.html exceeds the ${PANEL_MAX_BYTES}-byte limit: ${panelPath}.`,
    };
  }
  if (integritySize > PANEL_INTEGRITY_MAX_BYTES) {
    return {
      status: "fail",
      detail: `integrity.json exceeds the ${PANEL_INTEGRITY_MAX_BYTES}-byte limit: ${integrityPath}.`,
    };
  }

  try {
    const [html, rawManifest] = await Promise.all([
      readFile(panelPath, "utf8"),
      readFile(integrityPath, "utf8"),
    ]);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawManifest);
    } catch {
      return {
        status: "fail",
        detail: `Integrity manifest is not valid JSON: ${integrityPath}.`,
      };
    }
    if (!isRecord(parsed) || parsed["schema_version"] !== 1 || !isRecord(parsed["files"])) {
      return {
        status: "fail",
        detail: `Integrity manifest is corrupt or uses an unsupported schema version: ${integrityPath}.`,
      };
    }

    const files: Record<string, string> = {};
    for (const [name, digest] of Object.entries(parsed["files"])) {
      if (typeof digest !== "string") {
        return {
          status: "fail",
          detail: `Integrity manifest contains a non-string digest for "${name}": ${integrityPath}.`,
        };
      }
      files[name] = digest;
    }

    const manifest: PanelIntegrityManifest = { schema_version: 1, files };
    verifyPanelHtmlIntegrity(html, manifest);
    const digest = files["panel.html"] ?? "";
    return {
      status: "ok",
      detail: `panel.html matches integrity.json (SHA-256 ${digest.slice(0, 12)}…) in ${panelDir}.`,
    };
  } catch (error) {
    return { status: "fail", detail: `Panel integrity check failed: ${errorMessage(error)}` };
  }
}

function statusLabel(status: DoctorCheckStatus): string {
  return status.toUpperCase();
}

function formatDoctorReportLines(report: DoctorReport): string[] {
  const counts = {
    ok: report.checks.filter((check) => check.status === "ok").length,
    warn: report.checks.filter((check) => check.status === "warn").length,
    fail: report.checks.filter((check) => check.status === "fail").length,
  };
  const lines: string[] = [
    `opencode-bridge doctor ${report.version}`,
    `Node.js: ${report.node_version} | Platform: ${report.platform}`,
    `Data dir: ${report.data_dir}`,
    "",
  ];
  for (const check of report.checks) {
    const duration = check.duration_ms !== undefined ? ` (${check.duration_ms} ms)` : "";
    lines.push(`[${statusLabel(check.status)}] ${check.name}: ${check.detail}${duration}`);
  }
  if (report.fixes !== undefined && report.fixes.length > 0) {
    lines.push("", "Applied fixes:");
    for (const fix of report.fixes) {
      lines.push(`- ${fix}`);
    }
  }
  lines.push(
    "",
    `Result: ${report.ok ? "OK" : "FAILED"} (${counts.ok} ok, ${counts.warn} warn, ${counts.fail} fail)`,
  );
  return lines;
}

/**
 * Runs every diagnostic check and returns a redacted, machine-readable report.
 * This function never throws for ordinary environment failures: each check
 * records its own `fail`/`warn` entry instead.
 */
export async function runDoctorDiagnostics(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const explicitDataDir = options.dataDir?.trim();
  const dataDir =
    explicitDataDir !== undefined && explicitDataDir.length > 0
      ? expandDataDirPath(explicitDataDir)
      : resolvePath(resolveDefaultDataDir(env));

  const checks: DoctorCheckItem[] = [];
  const secrets = new Set<string>();
  const envPassword = env["OPENCODE_PASSWORD"];
  if (envPassword !== undefined && envPassword.length > 0) secrets.add(envPassword);
  if (options.config?.password !== undefined && options.config.password.length > 0) {
    secrets.add(options.config.password);
  }
  const getSecrets = (): readonly (string | undefined)[] => [...secrets];

  const record = (
    name: string,
    status: DoctorCheckStatus,
    detail: string,
    durationMs?: number,
  ): void => {
    checks.push({
      name,
      status,
      detail: redactSecrets(detail, getSecrets()),
      ...(durationMs !== undefined ? { duration_ms: Math.max(0, Math.round(durationMs)) } : {}),
    });
  };

  const nodeMajor = nodeMajorVersion(process.version);
  if (nodeMajor === undefined) {
    record("node_version", "fail", `Could not parse Node.js version "${process.version}".`);
  } else if (nodeMajor < MINIMUM_NODE_MAJOR) {
    record(
      "node_version",
      "fail",
      `Node.js ${process.version} is too old; Node.js v${MINIMUM_NODE_MAJOR}+ is required.`,
    );
  } else {
    record("node_version", "ok", `Node.js ${process.version} (v${MINIMUM_NODE_MAJOR}+ required).`);
  }

  const dataDirStartedAt = now();
  try {
    await probeDataDirWritable(dataDir);
    record("data_dir", "ok", `Data directory is writable: ${dataDir}`, now() - dataDirStartedAt);
  } catch (error) {
    record(
      "data_dir",
      "fail",
      `Data directory is not writable (${dataDir}): ${errorMessage(error)}`,
      now() - dataDirStartedAt,
    );
  }

  let config: BridgeConfig | undefined = options.config;
  let configError: string | undefined;
  if (config === undefined) {
    try {
      config = loadConfig(env);
    } catch (error) {
      configError = redactSecrets(errorMessage(error), getSecrets());
    }
  }
  if (config?.password !== undefined && config.password.length > 0) {
    secrets.add(config.password);
  }

  let endpoint: DiscoveredEndpoint | undefined;
  if (config === undefined) {
    record(
      "opencode_daemon",
      "fail",
      `Daemon discovery skipped because the configuration is invalid: ${configError ?? "unknown configuration error"}.`,
    );
  } else {
    const daemonStartedAt = now();
    try {
      endpoint = await discoverOpenCodeEndpoint({ ...config, autoStart: false }, silentLogger);
      if (endpoint.secret !== undefined && endpoint.secret.length > 0) {
        secrets.add(endpoint.secret);
      }
      const version = endpoint.version?.trim();
      const durationMs = now() - daemonStartedAt;
      if (version === undefined || version.length === 0) {
        record(
          "opencode_daemon",
          "warn",
          `OpenCode daemon reachable at ${endpoint.url}, but /api/info did not report a version.`,
          durationMs,
        );
      } else if (/^v?2(?:\.|$)/.test(version)) {
        record(
          "opencode_daemon",
          "ok",
          `OpenCode 2.x daemon reachable at ${endpoint.url} (version ${version}).`,
          durationMs,
        );
      } else {
        record(
          "opencode_daemon",
          "fail",
          `OpenCode daemon at ${endpoint.url} reports version ${version}; OpenCode 2.x is required.`,
          durationMs,
        );
      }
    } catch (error) {
      record(
        "opencode_daemon",
        "fail",
        `OpenCode daemon discovery failed: ${errorMessage(error)}`,
        now() - daemonStartedAt,
      );
    }
  }

  if (endpoint === undefined) {
    record(
      "sse_stream",
      "fail",
      config === undefined
        ? "SSE probe skipped because the configuration is invalid."
        : "SSE probe skipped because the OpenCode daemon was not reachable.",
    );
  } else {
    const sseStartedAt = now();
    const probeSse = options.probeSse ?? defaultProbeSse;
    try {
      await probeSse(endpoint.url, endpoint.headers);
      record(
        "sse_stream",
        "ok",
        `SSE endpoint accepted a text/event-stream connection at ${buildApiUrl(endpoint.url, "event").toString()}.`,
        now() - sseStartedAt,
      );
    } catch (error) {
      record(
        "sse_stream",
        "fail",
        `SSE stream is unreachable: ${errorMessage(error)}`,
        now() - sseStartedAt,
      );
    }
  }

  const hooksStartedAt = now();
  const candidates = bundleCandidates();
  const [hooksPath, hookPath] = await Promise.all([
    findExistingFile(candidates.hooks),
    findExistingFile(candidates.hook),
  ]);
  if (hooksPath !== undefined && hookPath !== undefined) {
    record(
      "plugin_hooks",
      "ok",
      `Bundled plugin hooks found: ${hooksPath} and ${hookPath}.`,
      now() - hooksStartedAt,
    );
  } else if (hooksPath !== undefined) {
    record(
      "plugin_hooks",
      "fail",
      `Found ${hooksPath} but pre-invocation-hook.mjs is missing; rebuild the plugin bundle.`,
      now() - hooksStartedAt,
    );
  } else if (hookPath !== undefined) {
    record(
      "plugin_hooks",
      "fail",
      `Found ${hookPath} but hooks.json is missing; rebuild the plugin bundle.`,
      now() - hooksStartedAt,
    );
  } else {
    record(
      "plugin_hooks",
      "warn",
      "No bundled hooks.json / pre-invocation-hook.mjs found; this is expected for a source checkout. Run `npm run build` to produce the plugin bundle.",
      now() - hooksStartedAt,
    );
  }

  const panelStartedAt = now();
  try {
    const panel = await checkPanelIntegrity(options.panelDir ?? MODULE_DIR);
    record("panel_integrity", panel.status, panel.detail, now() - panelStartedAt);
  } catch (error) {
    record(
      "panel_integrity",
      "fail",
      `Panel integrity check failed: ${errorMessage(error)}`,
      now() - panelStartedAt,
    );
  }

  return {
    ok: checks.every((check) => check.status !== "fail"),
    version: SERVER_VERSION,
    platform: process.platform,
    node_version: process.version,
    data_dir: dataDir,
    checks,
    generated_at: new Date(now()).toISOString(),
  };
}

/**
 * CLI entry point for `server.mjs doctor`.
 *
 * Supports `--json`, `--fix` and `--data-dir=<path>` (or the spaced form).
 * Returns `0` when the report is healthy, `1` when any check failed, and `2`
 * for usage errors.
 */
export async function runDoctorCommand(
  argv: readonly string[],
  options: DoctorCommandOptions = {},
): Promise<number> {
  const writeOut = options.stdout ?? writeStdoutLine;
  const writeErr = options.stderr ?? writeStderrLine;
  const env = options.env ?? process.env;
  const commandSecrets = (): (string | undefined)[] => [
    env["OPENCODE_PASSWORD"],
    options.config?.password,
  ];

  let json = false;
  let fix = false;
  let dataDir: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === undefined) continue;

    if (raw === "--json") {
      json = true;
      continue;
    }
    if (raw === "--fix") {
      fix = true;
      continue;
    }
    if (raw === "--help" || raw === "-h") {
      writeOut(DOCTOR_USAGE);
      return 0;
    }

    const equalsIndex = raw.indexOf("=");
    const flag = equalsIndex >= 0 ? raw.slice(0, equalsIndex) : raw;
    const inlineValue = equalsIndex >= 0 ? raw.slice(equalsIndex + 1) : undefined;

    if (flag === "--data-dir") {
      try {
        const parsed = readFlagValue(argv, index, flag, inlineValue);
        dataDir = parsed.value;
        index = parsed.nextIndex;
      } catch (error) {
        writeErr(redactSecrets(`[doctor] error: ${errorMessage(error)}`, commandSecrets()));
        return 2;
      }
      continue;
    }

    if (raw.startsWith("-")) {
      writeErr(redactSecrets(`[doctor] error: Unknown doctor option "${raw}".`, commandSecrets()));
      return 2;
    }
    writeErr(redactSecrets(`[doctor] error: Unexpected argument "${raw}".`, commandSecrets()));
    return 2;
  }

  const fixes: string[] = [];
  if (fix) {
    const targetDir = resolveDoctorDataDir(dataDir ?? options.dataDir, env);
    const existed = await pathExists(targetDir);
    try {
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      if (process.platform === "win32") {
        fixes.push(`${existed ? "Verified" : "Created"} data directory ${targetDir}.`);
      } else {
        await chmod(targetDir, 0o700);
        fixes.push(
          `${existed ? "Verified" : "Created"} data directory ${targetDir} with mode 0700.`,
        );
      }
    } catch (error) {
      writeErr(
        redactSecrets(
          `[doctor] error: Could not remediate data directory ${targetDir}: ${errorMessage(error)}`,
          commandSecrets(),
        ),
      );
    }
  }

  const report = await runDoctorDiagnostics({
    env,
    ...(dataDir !== undefined
      ? { dataDir }
      : options.dataDir !== undefined
        ? { dataDir: options.dataDir }
        : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.probeSse !== undefined ? { probeSse: options.probeSse } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const finalReport: DoctorReport = fixes.length > 0 ? { ...report, fixes } : report;

  const secrets: (string | undefined)[] = [env["OPENCODE_PASSWORD"], options.config?.password];
  const output = json
    ? JSON.stringify(redactObjectStrings(finalReport, secrets), null, 2)
    : redactSecrets(formatDoctorReportLines(finalReport).join("\n"), secrets);
  writeOut(output);
  return finalReport.ok ? 0 : 1;
}
