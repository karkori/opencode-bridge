import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIVE_STATUS_FILE_NAME, LIVE_STATUS_SCHEMA_VERSION } from "../../src/live-status.js";
import {
  formatWatchSummaryText,
  parseWatchArgs,
  WatchArgumentError,
  type WatchSummary,
} from "../../src/watch.js";

const watchBundlePath = resolve(process.cwd(), "dist", "plugin", "dist", "server.mjs");
const hookBundlePath = resolve(process.cwd(), "dist", "plugin", "dist", "pre-invocation-hook.mjs");
const bundlesExist = existsSync(watchBundlePath) && existsSync(hookBundlePath);

const tempDirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const servers: MockServerHandle[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

type JsonObject = Record<string, unknown>;
type WatchFinalStatus = "completed" | "failed" | "interrupted";

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oc-bridge-watch-"));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch {
      // Retry until the deadline; the file is written atomically.
    }
    await sleep(25);
  }
  throw new Error("Timed out waiting for the expected watch state.");
}

interface StoredLiveStatus {
  readonly schema_version: number;
  readonly sessions: Record<
    string,
    {
      readonly status?: string;
      readonly phase?: string;
      readonly latest_milestone?: string;
      readonly completed_at?: string;
    }
  >;
}

async function readLiveStatus(dir: string): Promise<StoredLiveStatus | undefined> {
  try {
    const raw = await readFile(join(dir, LIVE_STATUS_FILE_NAME), "utf8");
    return JSON.parse(raw) as StoredLiveStatus;
  } catch {
    return undefined;
  }
}

interface MockEvent {
  readonly event: JsonObject;
  readonly delayMs?: number;
}

interface MockSession {
  readonly id: string;
  readonly title: string;
  readonly active?: boolean;
  readonly cost?: number;
  readonly messages?: readonly JsonObject[];
  readonly diff?: readonly JsonObject[];
  readonly permissions?: readonly JsonObject[];
  readonly events: readonly MockEvent[];
}

interface MockServerOptions {
  readonly sessions: readonly MockSession[];
}

interface PermissionReplyRecord {
  readonly sessionID: string;
  readonly requestID: string;
  readonly decision: unknown;
  readonly message: unknown;
}

interface MockServerHandle {
  readonly url: string;
  readonly replies: PermissionReplyRecord[];
  readonly close: () => Promise<void>;
}

function event(type: string, data: JsonObject = {}): JsonObject {
  return { type, data };
}

function sessionEvent(type: string, sessionID: string, data: JsonObject = {}): MockEvent {
  return { event: event(type, { sessionID, ...data }), delayMs: 10 };
}

function makeSessionInfo(session: MockSession, now = Date.now()): JsonObject {
  return {
    id: session.id,
    projectID: "proj_watch",
    title: session.title,
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: session.cost ?? 0.02,
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    time: {
      created: now - 60_000,
      updated: now - 1_000,
      busy: now - 2_000,
      idle: now - 1_000,
    },
    outcome: "succeeded",
    location: { directory: process.cwd() },
    permissions: session.permissions ?? [],
  };
}

function assistantMessage(
  text: string,
  options: { readonly tools?: readonly string[]; readonly error?: string } = {},
): JsonObject {
  const now = Date.now();
  return {
    id: "msg_assistant",
    type: "assistant",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    time: { created: now - 1_000, completed: now },
    finish: "stop",
    content: [
      ...(text.length > 0 ? [{ type: "text", text }] : []),
      ...(options.tools ?? []).map((name, index) => ({
        type: "tool",
        id: `tool_${index}`,
        name,
        state: { status: "completed", input: {} },
        time: { created: now - 700, completed: now - 600 },
      })),
    ],
    ...(options.error !== undefined ? { error: { message: options.error } } : {}),
  };
}

function userMessage(text: string): JsonObject {
  return {
    id: "msg_user",
    type: "user",
    time: { created: Date.now() - 5_000 },
    text,
  };
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text, "utf8"),
  });
  res.end(text);
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => resolveBody(body));
  });
}

async function startMockServer(options: MockServerOptions): Promise<MockServerHandle> {
  const sessions = new Map(options.sessions.map((session) => [session.id, session]));
  const replies: PermissionReplyRecord[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        writeJson(res, 500, { error: "mock failure" });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const parts = url.pathname.split("/").filter((part) => part.length > 0);

    if (parts[0] !== "api") {
      writeJson(res, 404, { error: "not found" });
      return;
    }

    if (parts[1] === "info" && parts.length === 2) {
      writeJson(res, 200, { version: "2.4.3", pid: process.pid });
      return;
    }

    if (parts[1] === "event" && parts.length === 2) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");

      let elapsed = 0;
      const streamEvents: MockEvent[] = [
        { event: event("server.connected"), delayMs: 0 },
        ...options.sessions.flatMap((session) => session.events),
      ];
      for (const item of streamEvents) {
        elapsed += item.delayMs ?? 0;
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(item.event)}\n\n`);
          }
        }, elapsed);
        timers.add(timer);
      }
      res.on("close", () => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
      });
      return;
    }

    if (parts[1] === "experimental" && parts[2] === "job" && parts.length === 3) {
      writeJson(res, 200, { data: [] });
      return;
    }

    if (parts[1] !== "session") {
      writeJson(res, 404, { error: "not found" });
      return;
    }

    if (parts.length === 2) {
      writeJson(res, 200, {
        data: url.searchParams.has("parentID")
          ? []
          : [...sessions.values()].map((session) => makeSessionInfo(session)),
        cursor: {},
      });
      return;
    }

    if (parts[2] === "active" && parts.length === 3) {
      const active: Record<string, { type: "running" }> = {};
      for (const session of sessions.values()) {
        if (session.active !== false) active[session.id] = { type: "running" };
      }
      writeJson(res, 200, { data: active });
      return;
    }

    const sessionID = decodeURIComponent(parts[2] ?? "");
    const session = sessions.get(sessionID);
    if (session === undefined) {
      writeJson(res, 404, { error: `unknown session ${sessionID}` });
      return;
    }

    if (parts.length === 3) {
      writeJson(res, 200, { data: makeSessionInfo(session) });
      return;
    }

    if (parts.length === 4 && parts[3] === "permission") {
      writeJson(res, 200, { data: session.permissions ?? [] });
      return;
    }

    if (parts.length === 4) {
      if (parts[3] === "message") {
        const rawLimit = Number(url.searchParams.get("limit") ?? "30");
        const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 30;
        writeJson(res, 200, {
          data: (session.messages ?? []).slice(0, limit),
          cursor: {},
        });
        return;
      }
      if (parts[3] === "diff") {
        writeJson(res, 200, { data: session.diff ?? [] });
        return;
      }
      if (parts[3] === "inbox" || parts[3] === "form") {
        writeJson(res, 200, { data: [] });
        return;
      }
    }

    if (
      req.method === "POST" &&
      parts.length === 6 &&
      parts[3] === "permission" &&
      parts[5] === "reply"
    ) {
      const body = JSON.parse(await readRequestBody(req)) as JsonObject;
      replies.push({
        sessionID,
        requestID: decodeURIComponent(parts[4] ?? ""),
        decision: body["decision"],
        message: body["message"],
      });
      res.writeHead(204);
      res.end();
      return;
    }

    writeJson(res, 404, { error: "not found" });
  }

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Mock OpenCode server did not expose a loopback port.");
  }

  const handle: MockServerHandle = {
    url: `http://127.0.0.1:${address.port}`,
    replies,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
  servers.push(handle);
  return handle;
}

function watchEnv(
  baseUrl: string,
  dataDir: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["PLUGIN_DATA"];
  delete env["OPENCODE_PASSWORD"];
  delete env["OPENCODE_PERMISSION_MODE"];
  delete env["OPENCODE_BRIDGE_DATA_DIR"];
  delete env["OPENCODE_ALLOWED_ROOTS"];
  delete env["OPENCODE_AUTO_START"];
  env["OPENCODE_BASE_URL"] = baseUrl;
  env["OPENCODE_LOG_LEVEL"] = "info";
  env["OPENCODE_BRIDGE_DATA_DIR"] = dataDir;
  return { ...env, ...extra };
}

interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface WatchRun {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<RunResult>;
}

function spawnWatch(args: readonly string[], env: NodeJS.ProcessEnv): WatchRun {
  const child = spawn(process.execPath, [watchBundlePath, "watch", ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(child);

  let stdoutText = "";
  let stderrText = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutText += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  child.stdin.end();

  const done = new Promise<RunResult>((resolveExit, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`watch process timed out. stderr:\n${stderrText}`));
    }, 20_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal, stdout: stdoutText, stderr: stderrText });
    });
  });

  return { child, done };
}

interface HookRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
}

async function runPreInvocationHook(env: NodeJS.ProcessEnv): Promise<HookRunResult> {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [hookBundlePath], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(child);

  let stdoutText = "";
  let stderrText = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutText += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  child.stdin.end();

  const code = await new Promise<number | null>((resolveExit, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("PreInvocation hook timed out."));
    }, 10_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (exitCode) => {
      clearTimeout(timer);
      resolveExit(exitCode);
    });
  });

  return { code, stdout: stdoutText, stderr: stderrText, elapsedMs: Date.now() - startedAt };
}

describe("watch argument parsing and summary formatting", () => {
  it("parses space-separated and equals-separated options", () => {
    expect(
      parseWatchArgs([
        "ses_aaaabbbb",
        "ses_ccccdddd",
        "--data-dir",
        "/tmp/data",
        "--cwd=/tmp/workspace",
        "--permission-mode",
        "readonly",
        "--any",
        "--json",
      ]),
    ).toEqual({
      sessionIDs: ["ses_aaaabbbb", "ses_ccccdddd"],
      mode: "any",
      json: true,
      dataDir: "/tmp/data",
      cwd: "/tmp/workspace",
      permissionMode: "readonly",
    });
  });

  it("rejects invalid arguments", () => {
    const invalidArgumentSets: readonly (readonly string[])[] = [
      [],
      ["not-a-session"],
      ["ses_aaaabbbb", "--unknown"],
      ["ses_aaaabbbb", "ses_ccccdddd", "--all", "--any"],
      ["ses_aaaabbbb", "--permission-mode", "auto"],
      ["ses_aaaabbbb", "--data-dir"],
      ["ses_aaaabbbb", "--cwd", "--json"],
    ];
    for (const argv of invalidArgumentSets) {
      expect(() => parseWatchArgs(argv)).toThrow(WatchArgumentError);
    }
  });

  it("formats a compact redacted Markdown/text summary", () => {
    const secret = ["bridge", "summary", "secret"].join("-");
    const summary: WatchSummary = {
      mode: "all",
      status: "completed",
      sessions: [
        {
          session_id: "ses_aaaabbbb",
          title: "Fix parser",
          status: "completed",
          model: "opencode-go/deepseek-v4.1-flash",
          agent: "build",
          response: `Done ${secret}`,
          response_truncated: false,
          tools_used: ["edit", "read"],
          cost_usd: 0.02,
          denied_permissions: [],
          diff: {
            files_changed: 1,
            total_additions: 2,
            total_deletions: 1,
            truncated: false,
            files: [
              {
                file: "src/parser.ts",
                status: "modified",
                additions: 2,
                deletions: 1,
              },
            ],
          },
        },
      ],
    };

    const text = formatWatchSummaryText(summary, [secret]);
    expect(text).toContain("ses_aaaabbbb");
    expect(text).toContain("completed");
    expect(text).toContain("src/parser.ts");
    expect(text).toContain("$0.02");
    expect(text).not.toContain(secret);
    expect(text).toContain("[REDACTED]");
  });
});

describe.skipIf(!bundlesExist)("compiled `server.mjs watch` (run `npm run build` first)", () => {
  it("streams redacted milestones, prints the final summary, exits 0 and updates live-status.json", async () => {
    const dataDir = await makeTempDir();
    const sessionID = "ses_watch_happy";
    const mock = await startMockServer({
      sessions: [
        {
          id: sessionID,
          title: "Fix parser",
          active: true,
          cost: 0.02,
          messages: [
            assistantMessage("All done: parser fixed.", { tools: ["edit", "read"] }),
            userMessage("Fix the parser"),
          ],
          diff: [
            {
              file: "src/parser.ts",
              patch: "@@ -1 +1 @@\n-old\n+new",
              additions: 1,
              deletions: 1,
              status: "modified",
            },
          ],
          events: [
            { event: event("session.step.started", { sessionID }), delayMs: 600 },
            {
              event: event("session.tool.input.started", { sessionID, id: "tool_1", name: "edit" }),
            },
            {
              event: event("session.tool.called", {
                sessionID,
                id: "tool_1",
                input: { filePath: "src/parser.ts" },
              }),
            },
            { event: event("session.execution.succeeded", { sessionID }) },
          ],
        },
      ],
    });

    const run = spawnWatch([sessionID, `--data-dir=${dataDir}`], watchEnv(mock.url, dataDir));
    await waitFor(async () => {
      const snapshot = await readLiveStatus(dataDir);
      return snapshot?.sessions[sessionID]?.status === "running";
    }, 8_000);

    const result = await run.done;
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("All done: parser fixed.");
    expect(result.stdout).toContain("completed");
    expect(result.stdout).toContain("src/parser.ts");
    expect(result.stderr).toContain(`[watch] ${sessionID} (editing)`);
    expect(result.stderr).toContain("Step 1");

    const stored = await readLiveStatus(dataDir);
    expect(stored?.schema_version).toBe(LIVE_STATUS_SCHEMA_VERSION);
    expect(stored?.sessions[sessionID]?.status).toBe("completed");
    expect(stored?.sessions[sessionID]?.completed_at).toBeDefined();
  });

  it("reports a redacted JSON failure summary with a non-zero exit code", async () => {
    const dataDir = await makeTempDir();
    const sessionID = "ses_watch_fail";
    const password = ["bridge", "watch", "pw", String(Date.now())].join("-");
    const token = ["sk", "live", randomBytes(16).toString("hex")].join("-");
    const failure = `Boom ${password} ${token}`;

    const mock = await startMockServer({
      sessions: [
        {
          id: sessionID,
          title: "Failing session",
          active: true,
          cost: 0.01,
          messages: [assistantMessage(`Partial output ${password} ${token}`, { error: failure })],
          events: [
            sessionEvent("session.step.started", sessionID),
            sessionEvent("session.execution.failed", sessionID, {
              error: { message: failure },
            }),
          ],
        },
      ],
    });

    const result = await spawnWatch(
      [sessionID, "--json", `--data-dir=${dataDir}`],
      watchEnv(mock.url, dataDir, { OPENCODE_PASSWORD: password }),
    ).done;

    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout.trim()) as {
      readonly status: WatchFinalStatus;
      readonly sessions: readonly JsonObject[];
    };
    expect(parsed.status).toBe("failed");
    expect(parsed.sessions[0]?.["status"]).toBe("failed");

    for (const secret of [password, token]) {
      expect(result.stdout).not.toContain(secret);
      expect(result.stderr).not.toContain(secret);
    }
    expect(result.stdout).toContain("[REDACTED]");
    expect(result.stderr).toContain("[REDACTED]");

    const storedRaw = await readFile(join(dataDir, LIVE_STATUS_FILE_NAME), "utf8");
    expect(storedRaw).not.toContain(password);
    expect(storedRaw).not.toContain(token);
  });

  it("supports multi-session --any and --all modes", async () => {
    const anyDataDir = await makeTempDir();
    const firstID = "ses_watch_multi1";
    const secondID = "ses_watch_multi2";

    const anyMock = await startMockServer({
      sessions: [
        {
          id: firstID,
          title: "Fast session",
          active: true,
          messages: [assistantMessage("fast done")],
          events: [
            sessionEvent("session.step.started", firstID),
            sessionEvent("session.execution.succeeded", firstID),
          ],
        },
        {
          id: secondID,
          title: "Slow session",
          active: true,
          events: [
            { event: event("session.step.started", { sessionID: secondID }), delayMs: 20 },
            {
              event: event("session.execution.succeeded", { sessionID: secondID }),
              delayMs: 5_000,
            },
          ],
        },
      ],
    });

    const anyResult = await spawnWatch(
      [firstID, secondID, "--any", "--json", `--data-dir=${anyDataDir}`],
      watchEnv(anyMock.url, anyDataDir),
    ).done;
    expect(anyResult.code).toBe(0);
    const anySummary = JSON.parse(anyResult.stdout.trim()) as {
      readonly mode: string;
      readonly status: string;
      readonly sessions: readonly JsonObject[];
    };
    expect(anySummary.mode).toBe("any");
    expect(anySummary.status).toBe("completed");
    expect(anySummary.sessions.map((session) => session["session_id"])).toEqual([firstID]);

    const allDataDir = await makeTempDir();
    const allMock = await startMockServer({
      sessions: [
        {
          id: firstID,
          title: "First session",
          active: true,
          messages: [assistantMessage("first done")],
          events: [
            { event: event("session.step.started", { sessionID: firstID }), delayMs: 10 },
            { event: event("session.execution.succeeded", { sessionID: firstID }), delayMs: 30 },
          ],
        },
        {
          id: secondID,
          title: "Second session",
          active: true,
          messages: [assistantMessage("second done")],
          events: [
            { event: event("session.step.started", { sessionID: secondID }), delayMs: 20 },
            { event: event("session.execution.succeeded", { sessionID: secondID }), delayMs: 60 },
          ],
        },
      ],
    });

    const allResult = await spawnWatch(
      [firstID, secondID, "--all", "--json", `--data-dir=${allDataDir}`],
      watchEnv(allMock.url, allDataDir),
    ).done;
    expect(allResult.code).toBe(0);
    const allSummary = JSON.parse(allResult.stdout.trim()) as {
      readonly mode: string;
      readonly status: string;
      readonly sessions: readonly JsonObject[];
    };
    expect(allSummary.mode).toBe("all");
    expect(allSummary.status).toBe("completed");
    expect(allSummary.sessions.map((session) => session["session_id"]).sort()).toEqual(
      [firstID, secondID].sort(),
    );
  });

  it("auto-approves safe reads and rejects sensitive .env reads during watch", async () => {
    const dataDir = await makeTempDir();
    const sessionID = "ses_watch_perm";

    const mock = await startMockServer({
      sessions: [
        {
          id: sessionID,
          title: "Permission session",
          active: true,
          messages: [assistantMessage("permissions handled")],
          events: [
            sessionEvent("permission.asked", sessionID, {
              id: "perm_safe",
              action: "read",
              resources: ["src/index.ts"],
            }),
            sessionEvent("permission.asked", sessionID, {
              id: "perm_env",
              action: "read",
              resources: [".env"],
            }),
            sessionEvent("session.execution.succeeded", sessionID),
          ],
        },
      ],
    });

    const result = await spawnWatch(
      [sessionID, "--json", `--data-dir=${dataDir}`],
      watchEnv(mock.url, dataDir, { OPENCODE_PERMISSION_MODE: "auto" }),
    ).done;

    expect(result.code).toBe(0);
    expect(mock.replies).toContainEqual(
      expect.objectContaining({ requestID: "perm_safe", decision: "once" }),
    );
    expect(mock.replies).toContainEqual(
      expect.objectContaining({ requestID: "perm_env", decision: "reject" }),
    );

    const parsed = JSON.parse(result.stdout.trim()) as {
      readonly sessions: readonly JsonObject[];
    };
    const denied = parsed.sessions[0]?.["denied_permissions"];
    expect(Array.isArray(denied)).toBe(true);
  });

  it("exits 2 cleanly for missing, invalid, conflicting, or unknown arguments", async () => {
    const dataDir = await makeTempDir();
    const invalidArgumentSets = [
      [],
      ["not-a-session"],
      ["ses_aaaabbbb", "--unknown"],
      ["ses_aaaabbbb", "ses_ccccdddd", "--all", "--any"],
    ];

    for (const args of invalidArgumentSets) {
      const result = await spawnWatch(args, watchEnv("http://127.0.0.1:1", dataDir)).done;
      expect(result.code).toBe(2);
      expect(result.stdout.trim()).toBe("");
      expect(result.stderr).toContain("[watch] error:");
    }
  });

  it("shuts down cleanly on SIGINT (POSIX) or a forced kill (Windows)", async () => {
    const dataDir = await makeTempDir();
    const sessionID = "ses_watch_signal";

    const mock = await startMockServer({
      sessions: [
        {
          id: sessionID,
          title: "Long running",
          active: true,
          events: [{ event: event("session.step.started", { sessionID }), delayMs: 50 }],
        },
      ],
    });

    const run = spawnWatch([sessionID, `--data-dir=${dataDir}`], watchEnv(mock.url, dataDir));
    await waitFor(async () => {
      const snapshot = await readLiveStatus(dataDir);
      return snapshot?.sessions[sessionID]?.status === "running";
    }, 8_000);

    if (process.platform === "win32") {
      // Windows does not deliver POSIX signals to child processes; verify the
      // watcher can be terminated (no hang / open handles) instead.
      run.child.kill();
      const result = await run.done;
      expect(result.code !== null || result.signal !== null).toBe(true);
    } else {
      run.child.kill("SIGINT");
      const result = await run.done;
      expect(result.code).toBe(130);
      expect(result.stderr).toContain("[watch] received SIGINT");
    }
  });
});

describe.skipIf(!bundlesExist)("compiled PreInvocation hook (run `npm run build` first)", () => {
  it("returns {} for empty and terminal-only data dirs and injects active live status quickly", async () => {
    const emptyDir = await makeTempDir();
    const emptyEnv: NodeJS.ProcessEnv = { ...process.env, PLUGIN_DATA: emptyDir };
    delete emptyEnv["OPENCODE_BRIDGE_DATA_DIR"];

    const empty = await runPreInvocationHook(emptyEnv);
    expect(empty.code).toBe(0);
    expect(empty.stdout.trim()).toBe("{}");
    expect(empty.elapsedMs).toBeLessThan(2_000);

    const dataDir = await makeTempDir();
    const sessionID = "ses_hook_alive";
    const now = new Date().toISOString();
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, LIVE_STATUS_FILE_NAME),
      `${JSON.stringify({
        schema_version: LIVE_STATUS_SCHEMA_VERSION,
        sessions: {
          [sessionID]: {
            session_id: sessionID,
            title: "Hook session",
            status: "running",
            phase: "testing",
            latest_milestone: "Step 2 · vitest",
            updated_at: now,
          },
        },
      })}\n`,
      "utf8",
    );

    const activeEnv: NodeJS.ProcessEnv = { ...process.env, PLUGIN_DATA: dataDir };
    delete activeEnv["OPENCODE_BRIDGE_DATA_DIR"];
    const active = await runPreInvocationHook(activeEnv);
    expect(active.code).toBe(0);
    expect(active.elapsedMs).toBeLessThan(2_000);
    const injected = JSON.parse(active.stdout.trim()) as {
      readonly injectSteps?: readonly {
        readonly systemMessage?: { readonly systemMessage?: string };
      }[];
    };
    expect(injected.injectSteps).toHaveLength(1);
    expect(injected.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(sessionID);

    await writeFile(
      join(dataDir, LIVE_STATUS_FILE_NAME),
      `${JSON.stringify({
        schema_version: LIVE_STATUS_SCHEMA_VERSION,
        sessions: {
          ses_hook_done: {
            session_id: "ses_hook_done",
            title: "Finished session",
            status: "completed",
            phase: "completed",
            latest_milestone: "All done",
            updated_at: now,
            completed_at: now,
          },
          ses_hook_failed: {
            session_id: "ses_hook_failed",
            title: "Failed session",
            status: "failed",
            phase: "failed",
            latest_milestone: "Build failed",
            updated_at: now,
            completed_at: now,
          },
          ses_hook_interrupted: {
            session_id: "ses_hook_interrupted",
            title: "Interrupted session",
            status: "interrupted",
            phase: "interrupted",
            latest_milestone: "Cancelled",
            updated_at: now,
            completed_at: now,
          },
        },
      })}\n`,
      "utf8",
    );

    const terminalOnly = await runPreInvocationHook(activeEnv);
    expect(terminalOnly.code).toBe(0);
    expect(terminalOnly.stdout.trim()).toBe("{}");
  });
});
