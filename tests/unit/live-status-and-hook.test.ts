import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LIVE_STATUS_TTL_MS,
  LIVE_STATUS_FILE_NAME,
  LIVE_STATUS_SCHEMA_VERSION,
  LiveStatusStore,
  MAX_LIVE_STATUS_MESSAGE_LENGTH,
  MAX_LIVE_STATUS_MILESTONE_LENGTH,
  MAX_LIVE_STATUS_PHASE_LENGTH,
  MAX_LIVE_STATUS_TITLE_LENGTH,
  formatLiveStatusSystemMessage,
  readLiveStatusSync,
  resolveLiveStatusDataDir,
  type LiveSessionEntry,
  type LiveStatusFsOps,
} from "../../src/live-status.js";
import { resolveDefaultDataDir } from "../../src/preferences.js";
import {
  buildPreInvocationOutput,
  runPreInvocationCli,
  type PreInvocationOutput,
} from "../../src/hooks/pre-invocation.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oc-bridge-live-status-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated filesystem lock`), { code });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function syntheticOpenAiToken(): string {
  // Assembled at runtime so secret scanners never see a contiguous token literal.
  return ["sk", "abcdefghijklmnopqrstuvwx1234"].join("-");
}

function syntheticJwtToken(): string {
  return ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signatureABC123"].join(".");
}

function makeEntry(
  overrides: Partial<LiveSessionEntry> & { readonly session_id: string },
): LiveSessionEntry {
  return {
    session_id: overrides.session_id,
    title: overrides.title ?? "Fix auth",
    status: overrides.status ?? "running",
    phase: overrides.phase ?? "testing",
    latest_milestone: overrides.latest_milestone ?? "Step 4 · vitest",
    updated_at: overrides.updated_at ?? new Date().toISOString(),
    ...(overrides.cost_usd !== undefined ? { cost_usd: overrides.cost_usd } : {}),
    ...(overrides.completed_at !== undefined ? { completed_at: overrides.completed_at } : {}),
  };
}

function createFsOps(overrides: Partial<LiveStatusFsOps> = {}): LiveStatusFsOps {
  const defaults: LiveStatusFsOps = {
    mkdir: (path, options) => fsPromises.mkdir(path, options),
    open: (path, flags, mode) => fsPromises.open(path, flags, mode),
    readFile: (path, encoding) => fsPromises.readFile(path, encoding),
    rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
    stat: async (path) => {
      const info = await fsPromises.stat(path);
      return { size: info.size, mtimeMs: info.mtimeMs };
    },
    unlink: (path) => fsPromises.unlink(path),
  };
  return {
    mkdir: overrides.mkdir ?? defaults.mkdir,
    open: overrides.open ?? defaults.open,
    readFile: overrides.readFile ?? defaults.readFile,
    rename: overrides.rename ?? defaults.rename,
    stat: overrides.stat ?? defaults.stat,
    unlink: overrides.unlink ?? defaults.unlink,
  };
}

async function writeSnapshotFile(
  dataDir: string,
  sessions: Record<string, LiveSessionEntry>,
): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    join(dataDir, LIVE_STATUS_FILE_NAME),
    `${JSON.stringify({ schema_version: LIVE_STATUS_SCHEMA_VERSION, sessions })}\n`,
    "utf8",
  );
}

class MemoryWritable extends Writable {
  private readonly chunks: string[] = [];

  override _write(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (typeof chunk === "string") {
      this.chunks.push(chunk);
    } else if (Buffer.isBuffer(chunk)) {
      this.chunks.push(chunk.toString("utf8"));
    }
    callback();
  }

  text(): string {
    return this.chunks.join("");
  }
}

function parseOutput(raw: string): PreInvocationOutput {
  return JSON.parse(raw) as PreInvocationOutput;
}

describe("resolveLiveStatusDataDir", () => {
  it("prefers PLUGIN_DATA, then OPENCODE_BRIDGE_DATA_DIR, then OS defaults", async () => {
    const dir = await makeTempDir();
    const other = await makeTempDir();

    expect(
      resolveLiveStatusDataDir({
        PLUGIN_DATA: dir,
        OPENCODE_BRIDGE_DATA_DIR: other,
      }),
    ).toBe(resolve(dir));
    expect(resolveLiveStatusDataDir({ OPENCODE_BRIDGE_DATA_DIR: other })).toBe(resolve(other));
    expect(resolveLiveStatusDataDir({})).toBe(resolveDefaultDataDir({}));
  });
});

describe("LiveStatusStore", () => {
  it("atomically upserts, reads, serializes concurrent writes, and removes entries", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const store = new LiveStatusStore(dir);

    await store.upsert(
      makeEntry({
        session_id: "ses_alpha",
        title: "Fix auth",
        phase: "testing",
        latest_milestone: "Step 4 · vitest",
        updated_at: iso(now - 2_000),
        cost_usd: 0.02,
      }),
    );

    const firstRead = await store.read();
    expect(firstRead.schema_version).toBe(LIVE_STATUS_SCHEMA_VERSION);
    expect(firstRead.sessions["ses_alpha"]?.title).toBe("Fix auth");
    expect(firstRead.sessions["ses_alpha"]?.cost_usd).toBe(0.02);

    await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        store.upsert(
          makeEntry({
            session_id: `ses_parallel_${index}`,
            updated_at: iso(now - index * 1_000),
          }),
        ),
      ),
    );

    const afterConcurrentWrites = await store.read();
    expect(Object.keys(afterConcurrentWrites.sessions)).toHaveLength(5);
    expect(
      (JSON.parse(await readFile(store.getPath(), "utf8")) as { schema_version: number })
        .schema_version,
    ).toBe(LIVE_STATUS_SCHEMA_VERSION);
    expect((await readdir(dir)).filter((name) => name.includes(".tmp."))).toEqual([]);

    const afterRemove = await store.remove("ses_alpha");
    expect(afterRemove.sessions["ses_alpha"]).toBeUndefined();
    expect(Object.keys(afterRemove.sessions)).toHaveLength(4);
  });

  it.each(["EPERM", "EBUSY", "EACCES"] as const)(
    "retries a transient %s rename and cleans up the temp file",
    async (code) => {
      const dir = await makeTempDir();
      let renameCalls = 0;
      const renameErrors: NodeJS.ErrnoException[] = [errnoError(code)];
      const store = new LiveStatusStore(dir, {
        renameRetryDelaysMs: [0, 0, 0, 0],
        fsOps: createFsOps({
          rename: async (oldPath, newPath) => {
            renameCalls += 1;
            const nextError = renameErrors.shift();
            if (nextError !== undefined) throw nextError;
            await fsPromises.rename(oldPath, newPath);
          },
        }),
      });

      const snapshot = await store.upsert(
        makeEntry({ session_id: "ses_retry", updated_at: iso(Date.now()) }),
      );
      expect(snapshot.sessions["ses_retry"]).toBeDefined();
      expect(renameCalls).toBe(2);
      expect((await readdir(dir)).filter((name) => name.includes(".tmp."))).toEqual([]);
    },
  );

  it("surfaces persistent rename failures but always removes the temp file", async () => {
    const dir = await makeTempDir();
    let renameCalls = 0;
    const store = new LiveStatusStore(dir, {
      renameRetryDelaysMs: [0, 0, 0, 0],
      fsOps: createFsOps({
        rename: () => {
          renameCalls += 1;
          return Promise.reject(errnoError("EPERM"));
        },
      }),
    });

    await expect(
      store.upsert(makeEntry({ session_id: "ses_locked", updated_at: iso(Date.now()) })),
    ).rejects.toMatchObject({ code: "EPERM" });
    expect(renameCalls).toBe(5);
    expect((await readdir(dir)).filter((name) => name.includes(".tmp."))).toEqual([]);
  });

  it("prunes entries older than the 30-minute TTL and trims the payload", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const store = new LiveStatusStore(dir);

    expect(DEFAULT_LIVE_STATUS_TTL_MS).toBe(30 * 60 * 1000);

    await store.upsert(makeEntry({ session_id: "ses_old", updated_at: iso(now - 31 * 60 * 1000) }));
    expect((await store.read()).sessions["ses_old"]).toBeUndefined();

    await store.upsert(
      makeEntry({ session_id: "ses_recent", updated_at: iso(now - 29 * 60 * 1000) }),
    );
    expect((await store.read()).sessions["ses_recent"]).toBeDefined();

    const pruned = await store.prune(now + 2 * 60 * 1000);
    expect(pruned.sessions["ses_recent"]).toBeUndefined();
    expect(pruned.sessions).toEqual({});
  });

  it("caps stored sessions to the most recently updated entries", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const store = new LiveStatusStore(dir, { maxSessions: 3 });

    for (let index = 0; index < 5; index += 1) {
      await store.upsert(
        makeEntry({
          session_id: `ses_cap_${index}`,
          title: `Session ${index}`,
          updated_at: iso(now - index * 1_000),
        }),
      );
    }

    const snapshot = await store.read();
    expect(Object.keys(snapshot.sessions).sort()).toEqual(["ses_cap_0", "ses_cap_1", "ses_cap_2"]);
  });

  it("recovers safely from corrupt, oversized, and wrong-schema files", async () => {
    const dir = await makeTempDir();
    const store = new LiveStatusStore(dir);
    const filePath = join(dir, LIVE_STATUS_FILE_NAME);

    await writeFile(filePath, "{ this is not valid JSON", "utf8");
    expect(await store.read()).toEqual({
      schema_version: LIVE_STATUS_SCHEMA_VERSION,
      sessions: {},
    });

    await writeFile(filePath, JSON.stringify({ schema_version: 99, sessions: {} }), "utf8");
    expect((await store.read()).sessions).toEqual({});

    await writeFile(filePath, "x".repeat(2048), "utf8");
    const cappedStore = new LiveStatusStore(dir, { maxBytes: 1024 });
    expect((await cappedStore.read()).sessions).toEqual({});

    const recovered = await cappedStore.upsert(
      makeEntry({ session_id: "ses_recovered", updated_at: iso(Date.now()) }),
    );
    expect(recovered.sessions["ses_recovered"]).toBeDefined();
    const persisted: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    expect(persisted).toMatchObject({ schema_version: LIVE_STATUS_SCHEMA_VERSION });
  });

  it("redacts explicit secrets, token patterns, control characters, and bounds fields", async () => {
    const dir = await makeTempDir();
    const explicitSecret = "bridge-super-secret-42";
    const openAiToken = syntheticOpenAiToken();
    const jwtToken = syntheticJwtToken();
    const store = new LiveStatusStore(dir);

    await store.upsert(
      makeEntry({
        session_id: "ses_secret",
        title: `Failed ${explicitSecret} ${"A".repeat(200)}`,
        phase: `testing\n${explicitSecret}`,
        latest_milestone: `Step ${jwtToken} ${openAiToken} ${"B".repeat(300)}`,
        updated_at: iso(Date.now()),
      }),
      [explicitSecret],
    );

    const stored = (await store.read()).sessions["ses_secret"];
    expect(stored).toBeDefined();
    expect(stored?.title).not.toContain(explicitSecret);
    expect(stored?.title).toContain("[REDACTED]");
    expect(stored?.title.length).toBeLessThanOrEqual(MAX_LIVE_STATUS_TITLE_LENGTH);
    expect(stored?.phase).not.toContain(explicitSecret);
    expect(stored?.phase).not.toContain("\n");
    expect(stored?.phase.length).toBeLessThanOrEqual(MAX_LIVE_STATUS_PHASE_LENGTH);
    expect(stored?.latest_milestone).not.toContain(jwtToken);
    expect(stored?.latest_milestone).not.toContain(openAiToken);
    expect(stored?.latest_milestone.length).toBeLessThanOrEqual(MAX_LIVE_STATUS_MILESTONE_LENGTH);

    const raw = await readFile(store.getPath(), "utf8");
    expect(raw).not.toContain(explicitSecret);
    expect(raw).not.toContain(openAiToken);
    expect(raw).not.toContain(jwtToken);
  });
});

describe("readLiveStatusSync and formatLiveStatusSystemMessage", () => {
  it("returns an empty snapshot and no message for missing, corrupt, or oversized files", async () => {
    const dir = await makeTempDir();

    expect(readLiveStatusSync(dir)).toEqual({
      schema_version: LIVE_STATUS_SCHEMA_VERSION,
      sessions: {},
    });
    expect(formatLiveStatusSystemMessage(readLiveStatusSync(dir))).toBeUndefined();

    await writeFile(join(dir, LIVE_STATUS_FILE_NAME), "{broken", "utf8");
    expect(() => readLiveStatusSync(dir)).not.toThrow();
    expect(readLiveStatusSync(dir).sessions).toEqual({});
    expect(formatLiveStatusSystemMessage(readLiveStatusSync(dir))).toBeUndefined();

    await writeFile(join(dir, LIVE_STATUS_FILE_NAME), "x".repeat(32 * 1024 + 1), "utf8");
    expect(readLiveStatusSync(dir).sessions).toEqual({});
  });

  it("tolerates a UTF-8 BOM written by Windows tooling", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const snapshot = {
      schema_version: LIVE_STATUS_SCHEMA_VERSION,
      sessions: {
        ses_bom: makeEntry({ session_id: "ses_bom", updated_at: iso(now) }),
      },
    };

    await writeFile(join(dir, LIVE_STATUS_FILE_NAME), `\uFEFF${JSON.stringify(snapshot)}`, "utf8");

    const read = readLiveStatusSync(dir, { nowMs: now });
    expect(read.sessions["ses_bom"]).toBeDefined();
    expect(formatLiveStatusSystemMessage(read, { nowMs: now })).toContain("ses_bom");
  });

  it("formats only actively running sessions by default, within 3 lines", async () => {
    const dir = await makeTempDir();
    const now = Date.now();

    await writeSnapshotFile(dir, {
      ses_run: makeEntry({
        session_id: "ses_run",
        title: "Fix auth",
        phase: "testing",
        latest_milestone: "Step 4 · vitest",
        updated_at: iso(now - 90_000),
        cost_usd: 0.02,
      }),
      ses_done: makeEntry({
        session_id: "ses_done",
        title: "Docs",
        status: "completed",
        phase: "verifying",
        latest_milestone: "Done",
        updated_at: iso(now - 2 * 60_000),
        completed_at: iso(now - 2 * 60_000),
      }),
      ses_old_done: makeEntry({
        session_id: "ses_old_done",
        title: "Too old",
        status: "completed",
        updated_at: iso(now - 6 * 60_000),
        completed_at: iso(now - 6 * 60_000),
      }),
      ses_stale_run: makeEntry({
        session_id: "ses_stale_run",
        title: "Stale",
        updated_at: iso(now - 31 * 60_000),
      }),
    });

    const snapshot = readLiveStatusSync(dir, { nowMs: now });
    const message = formatLiveStatusSystemMessage(snapshot, { nowMs: now });

    expect(message).toBeDefined();
    expect(message).toContain("[OpenCode live status]");
    expect(message).toContain("1 active");
    expect(message).toContain("ses_run");
    expect(message).toContain('"Fix auth"');
    expect(message).toContain("running · testing");
    expect(message).toContain("Step 4 · vitest");
    expect(message).toContain("$0.02");
    expect(message).not.toContain("ses_done");
    expect(message).not.toContain("ses_old_done");
    expect(message).not.toContain("ses_stale_run");
    expect(message?.split("\n").length).toBeLessThanOrEqual(3);
    expect(message?.length).toBeLessThanOrEqual(MAX_LIVE_STATUS_MESSAGE_LENGTH);

    const withTerminal = formatLiveStatusSystemMessage(snapshot, {
      nowMs: now,
      includeTerminal: true,
    });
    expect(withTerminal).toContain("ses_done");
    expect(withTerminal).not.toContain("ses_old_done");
  });

  it("returns undefined when only completed, failed, or interrupted sessions remain", async () => {
    const dir = await makeTempDir();
    const now = Date.now();

    await writeSnapshotFile(dir, {
      ses_done: makeEntry({
        session_id: "ses_done",
        status: "completed",
        updated_at: iso(now - 60_000),
        completed_at: iso(now - 60_000),
      }),
      ses_failed: makeEntry({
        session_id: "ses_failed",
        status: "failed",
        updated_at: iso(now - 30_000),
        completed_at: iso(now - 30_000),
      }),
      ses_interrupted: makeEntry({
        session_id: "ses_interrupted",
        status: "interrupted",
        updated_at: iso(now - 15_000),
        completed_at: iso(now - 15_000),
      }),
    });

    const snapshot = readLiveStatusSync(dir, { nowMs: now });
    // Terminal states remain persisted; only the PreInvocation view ignores them.
    expect(snapshot.sessions["ses_done"]?.status).toBe("completed");
    expect(snapshot.sessions["ses_failed"]?.status).toBe("failed");
    expect(snapshot.sessions["ses_interrupted"]?.status).toBe("interrupted");
    expect(snapshot.sessions["ses_done"]?.completed_at).toBeDefined();

    expect(formatLiveStatusSystemMessage(snapshot, { nowMs: now })).toBeUndefined();
    expect(
      formatLiveStatusSystemMessage(snapshot, { nowMs: now, includeTerminal: true }),
    ).toBeDefined();
  });

  it("does not duplicate elapsed/cost suffixes already embedded in latest_milestone", async () => {
    const dir = await makeTempDir();
    const now = Date.now();

    await writeSnapshotFile(dir, {
      ses_dup_run: makeEntry({
        session_id: "ses_dup_run",
        status: "running",
        phase: "editing",
        latest_milestone: "Step 2 · editing src/live-status.ts · 4s · $0.00",
        updated_at: iso(now - 8_000),
        cost_usd: 0,
      }),
      ses_dup_done: makeEntry({
        session_id: "ses_dup_done",
        status: "completed",
        phase: "completed",
        latest_milestone: "Step 2 · completed · 4s · $0.00",
        updated_at: iso(now - 8_000),
        completed_at: iso(now - 8_000),
        cost_usd: 0,
      }),
    });

    const snapshot = readLiveStatusSync(dir, { nowMs: now });
    const message = formatLiveStatusSystemMessage(snapshot, {
      nowMs: now,
      maxLines: 3,
      includeTerminal: true,
    });
    expect(message).toBeDefined();
    const lines = message?.split("\n") ?? [];
    const runningLine = lines.find((line) => line.includes("ses_dup_run")) ?? "";
    const completedLine = lines.find((line) => line.includes("ses_dup_done")) ?? "";

    expect(runningLine).toContain("(updated 8s ago)");
    expect(runningLine.match(/\$0\.00/g)).toHaveLength(1);
    expect(completedLine).not.toContain("(updated");
    expect(completedLine).not.toContain("· 8s");
    expect(completedLine.match(/\$0\.00/g)).toHaveLength(1);

    const defaultMessage = formatLiveStatusSystemMessage(snapshot, { nowMs: now, maxLines: 3 });
    expect(defaultMessage).toContain("ses_dup_run");
    expect(defaultMessage).not.toContain("ses_dup_done");
  });

  it("caps output lines and total message length", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const sessions: Record<string, LiveSessionEntry> = {};
    for (let index = 0; index < 5; index += 1) {
      sessions[`ses_line_${index}`] = makeEntry({
        session_id: `ses_line_${index}`,
        title: `Session ${index} ${"T".repeat(100)}`,
        latest_milestone: `Milestone ${index} ${"M".repeat(180)}`,
        updated_at: iso(now - index * 1_000),
      });
    }
    await writeSnapshotFile(dir, sessions);

    const message = formatLiveStatusSystemMessage(readLiveStatusSync(dir, { nowMs: now }), {
      nowMs: now,
      maxLines: 3,
    });

    expect(message).toBeDefined();
    expect(message?.split("\n")).toHaveLength(3);
    expect(message).not.toContain("ses_line_4");
    expect(message?.length).toBeLessThanOrEqual(MAX_LIVE_STATUS_MESSAGE_LENGTH);
  });

  it("redacts token-shaped values on read and in the final message pass", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const openAiToken = syntheticOpenAiToken();
    const jwtToken = syntheticJwtToken();

    await writeSnapshotFile(dir, {
      ses_tokens: makeEntry({
        session_id: "ses_tokens",
        title: `Uses ${openAiToken}`,
        latest_milestone: `Header ${jwtToken}`,
        updated_at: iso(now),
      }),
    });

    const message = formatLiveStatusSystemMessage(readLiveStatusSync(dir, { nowMs: now }), {
      nowMs: now,
    });

    expect(message).toBeDefined();
    expect(message).not.toContain(openAiToken);
    expect(message).not.toContain(jwtToken);
    expect(message).toContain("[REDACTED]");
  });
});

describe("PreInvocation hook", () => {
  it("returns {} when no session is actively running", async () => {
    const dir = await makeTempDir();
    expect(buildPreInvocationOutput(dir)).toEqual({});
  });

  it("returns {} when only completed, failed, or interrupted sessions remain", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    await writeSnapshotFile(dir, {
      ses_done: makeEntry({
        session_id: "ses_done",
        status: "completed",
        updated_at: iso(now - 60_000),
        completed_at: iso(now - 60_000),
      }),
      ses_failed: makeEntry({
        session_id: "ses_failed",
        status: "failed",
        updated_at: iso(now - 30_000),
        completed_at: iso(now - 30_000),
      }),
      ses_interrupted: makeEntry({
        session_id: "ses_interrupted",
        status: "interrupted",
        updated_at: iso(now - 10_000),
        completed_at: iso(now - 10_000),
      }),
    });

    expect(buildPreInvocationOutput(dir, { nowMs: now })).toEqual({});
  });

  it("returns the exact nested injectSteps/systemMessage contract when active", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    await writeSnapshotFile(dir, {
      ses_live: makeEntry({
        session_id: "ses_live",
        title: "Fix auth",
        phase: "testing",
        latest_milestone: "Step 4 · vitest",
        updated_at: iso(now - 30_000),
      }),
    });

    const output = buildPreInvocationOutput(dir, { nowMs: now });
    expect(output.injectSteps).toHaveLength(1);
    const step = output.injectSteps?.[0];
    expect(step).toBeDefined();
    const message = step?.systemMessage.systemMessage;
    expect(typeof message).toBe("string");
    expect(message).toContain("ses_live");

    const serialized: unknown = JSON.parse(JSON.stringify(output));
    expect(serialized).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: message } }],
    });
  });

  it("fails open with {} when the live-status file is corrupt", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, LIVE_STATUS_FILE_NAME), "{corrupt", "utf8");
    expect(buildPreInvocationOutput(dir)).toEqual({});
  });

  it("writes compact JSON for idle, active, terminal-only, invalid-stdin, and corrupt-file CLI runs", async () => {
    const dir = await makeTempDir();
    const now = Date.now();

    const idleStdout = new MemoryWritable();
    await runPreInvocationCli({
      env: { PLUGIN_DATA: dir },
      stdin: Readable.from(["{}"]),
      stdout: idleStdout,
    });
    expect(idleStdout.text()).toBe("{}\n");

    await writeSnapshotFile(dir, {
      ses_cli: makeEntry({
        session_id: "ses_cli",
        updated_at: iso(now - 5_000),
      }),
    });

    const activeStdout = new MemoryWritable();
    await runPreInvocationCli({
      env: { PLUGIN_DATA: dir },
      stdin: Readable.from(["not valid JSON at all"]),
      stdout: activeStdout,
    });
    const activeOutput = parseOutput(activeStdout.text());
    expect(activeOutput.injectSteps).toHaveLength(1);
    expect(activeOutput.injectSteps?.[0]?.systemMessage.systemMessage).toContain("ses_cli");

    await writeSnapshotFile(dir, {
      ses_cli_done: makeEntry({
        session_id: "ses_cli_done",
        status: "completed",
        updated_at: iso(now - 5_000),
        completed_at: iso(now - 5_000),
      }),
      ses_cli_failed: makeEntry({
        session_id: "ses_cli_failed",
        status: "failed",
        updated_at: iso(now - 5_000),
        completed_at: iso(now - 5_000),
      }),
    });
    const terminalStdout = new MemoryWritable();
    await runPreInvocationCli({
      env: { PLUGIN_DATA: dir },
      stdin: Readable.from(["{}"]),
      stdout: terminalStdout,
    });
    expect(terminalStdout.text()).toBe("{}\n");

    await writeFile(join(dir, LIVE_STATUS_FILE_NAME), "{corrupt", "utf8");
    const corruptStdout = new MemoryWritable();
    await runPreInvocationCli({
      env: { PLUGIN_DATA: dir },
      stdin: Readable.from(["{}"]),
      stdout: corruptStdout,
    });
    expect(corruptStdout.text()).toBe("{}\n");
  });

  it("executes in well under 50 ms without a daemon or network", async () => {
    const dir = await makeTempDir();
    const stdout = new MemoryWritable();
    const startedAt = Date.now();

    await runPreInvocationCli({
      env: { PLUGIN_DATA: dir },
      stdin: Readable.from([]),
      stdout,
    });

    expect(stdout.text()).toBe("{}\n");
    expect(Date.now() - startedAt).toBeLessThan(50);
  });

  it("ships a flat PreInvocation handler array in plugin/hooks.json", async () => {
    const raw = await readFile(resolve(process.cwd(), "plugin", "hooks.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    expect(parsed).toEqual({
      "opencode-live-status": {
        PreInvocation: [
          {
            type: "command",
            command: "node ./dist/pre-invocation-hook.mjs",
            timeout: 5,
          },
        ],
      },
    });
  });
});
