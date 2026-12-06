import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyTlsCertificatePin } from "../../src/discovery.js";
import { runDoctorCommand, runDoctorDiagnostics } from "../../src/doctor.js";
import {
  formatHeadlessRunSummary,
  parseRunCliArgs,
  runHeadlessCommand,
} from "../../src/run-cli.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 13 CLI, Doctor & TLS certificate pinning tests", () => {
  it("rejects untrusted self-signed certificates in verifyTlsCertificatePin against an ephemeral TLS server", async () => {
    const certDir = makeTempDir("ocb-tls-");
    const keyPath = path.join(certDir, "key.pem");
    const certPath = path.join(certDir, "cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ]);

    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);
    const server = tls.createServer({ key, cert }, (socket) => {
      socket.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      await expect(
        verifyTlsCertificatePin(`https://127.0.0.1:${port}`, "0".repeat(64)),
      ).rejects.toThrow(/TLS certificate pin verification failed/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("runs doctor with real HTTP SSE probe and formats JSON/text CLI output", async () => {
    const dataDir = makeTempDir("ocb-doc-");

    const sseServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/api/info")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.4.5" }));
        return;
      }
      if (req.url?.startsWith("/api/event")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: {}\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    const addr = sseServer.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      const report = await runDoctorDiagnostics({
        dataDir,
        env: { OPENCODE_BASE_URL: `http://127.0.0.1:${port}` },
      });
      expect(report.ok).toBe(true);
      expect(report.checks.find((c) => c.name === "sse_stream")?.status).toBe("ok");

      const stdoutChunks: string[] = [];
      const helpCode = await runDoctorCommand(["--help"], {
        stdout: (s: string) => {
          stdoutChunks.push(s);
        },
        stderr: () => {},
      });
      expect(helpCode).toBe(0);
      expect(stdoutChunks.join("")).toContain("--json");

      const jsonChunks: string[] = [];
      const code = await runDoctorCommand(["--json", `--data-dir=${dataDir}`], {
        stdout: (s: string) => {
          jsonChunks.push(s);
        },
        stderr: () => {},
        env: { OPENCODE_BASE_URL: "http://127.0.0.1:1" },
      });
      const parsed = JSON.parse(jsonChunks.join("")) as {
        ok: boolean;
        checks: Array<{ name: string; status: string }>;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.checks.some((c) => c.name === "opencode_daemon")).toBe(true);
      expect(code).toBe(1);
    } finally {
      await new Promise<void>((resolve) => sseServer.close(() => resolve()));
    }
  });

  it("parses run-cli flags (--prompt-file, --worktree, --no-diff, --max-cost-usd, --timeout-ms) and executes headless run", async () => {
    const dir = makeTempDir("ocb-run-");
    const promptFile = path.join(dir, "task.md");
    writeFileSync(promptFile, "Inspect package.json", "utf8");

    const parsed = parseRunCliArgs([
      "--cwd",
      dir,
      "--prompt-file",
      promptFile,
      "--model",
      "openai/gpt-5",
      "--agent",
      "build",
      "--permission-mode",
      "readonly",
      "--worktree",
      "--max-cost-usd",
      "1.5",
      "--timeout-ms",
      "12000",
      "--no-diff",
      "--json",
    ]);
    expect(parsed.promptFile).toBe(promptFile);
    expect(parsed.worktree).toBe(true);
    expect(parsed.includeDiff).toBe(false);
    expect(parsed.maxCostUsd).toBe(1.5);
    expect(parsed.timeoutMs).toBe(12_000);
    expect(parsed.json).toBe(true);

    expect(() => parseRunCliArgs(["--unknown"])).toThrow(/Unknown run option/i);
    const errOut: string[] = [];
    expect(
      await runHeadlessCommand(["--unknown"], {
        stdout: () => {},
        stderr: (s: string) => {
          errOut.push(s);
        },
      }),
    ).toBe(2);
    expect(errOut.join("")).toContain("Unknown run option");

    const formatted = formatHeadlessRunSummary({
      status: "completed",
      duration_ms: 1500,
      cwd: dir,
      session_id: "ses_cli1",
      title: "Run test",
      permission_mode: "readonly",
      model: "openai/gpt-5",
      agent: "build",
      cost_usd: 0.01,
      response: "Hi there!",
      response_truncated: false,
    });
    expect(formatted).toContain("ses_cli1");
    expect(formatted).toContain("Hi there!");

    const out: string[] = [];
    const err: string[] = [];
    const exitCode = await runHeadlessCommand(
      ["--cwd", dir, "--prompt-file", promptFile, "--permission-mode", "readonly", "--json"],
      {
        stdout: (s: string) => {
          out.push(s);
        },
        stderr: (s: string) => {
          err.push(s);
        },
        registerSignalHandlers: false,
        backend: {
          createSession: vi.fn().mockResolvedValue({
            session_id: "ses_cli1",
            title: "Run test",
            permission_mode: "readonly",
            cwd: dir,
          }),
          promptSession: vi.fn().mockResolvedValue({
            session_id: "ses_cli1",
            status: "completed",
            response: "Hi there!",
            response_truncated: false,
          }),
          getSessionStatus: vi.fn().mockResolvedValue({
            session_id: "ses_cli1",
            status: "idle",
            cost_usd: 0.01,
          }),
          abortSession: vi.fn().mockResolvedValue({ session_id: "ses_cli1", aborted: true }),
          getActiveSecrets: () => [],
          close: vi.fn(),
        },
      },
    );
    expect(exitCode).toBe(0);
    const json = JSON.parse(out.join("")) as { status: string; response: string; cost_usd: number };
    expect(json.status).toBe("completed");
    expect(json.response).toBe("Hi there!");
    expect(json.cost_usd).toBe(0.01);
  });
});
