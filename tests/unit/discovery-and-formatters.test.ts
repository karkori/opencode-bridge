import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  buildBasicAuthHeaders,
  discoverOpenCodeEndpoint,
  normalizeLoopbackUrl,
} from "../../src/discovery.js";
import {
  deriveSessionState,
  formatCompactDiff,
  formatCompactMessages,
  formatSessionSummary,
  formatTokenUsage,
  renderDiffMarkdown,
  toIsoTimestamp,
  truncateText,
} from "../../src/formatters.js";
import { createLogger } from "../../src/logger.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("discovery", () => {
  it("normalizes wildcard bind addresses to loopback", () => {
    expect(normalizeLoopbackUrl("http://0.0.0.0:49374/")).toBe("http://127.0.0.1:49374");
    expect(normalizeLoopbackUrl("http://[::]:4096")).toBe("http://[::1]:4096");
    expect(normalizeLoopbackUrl("http://[::ffff:127.0.0.1]:4096/prefix")).toBe(
      "http://127.0.0.1:4096/prefix",
    );
    expect(normalizeLoopbackUrl("http://user:pass@127.0.0.1:4096/")).toBe("http://127.0.0.1:4096");
  });

  it("builds Basic auth headers only when password is present", () => {
    expect(buildBasicAuthHeaders("opencode", undefined)).toEqual({});
    const headers = buildBasicAuthHeaders("opencode", "pw123");
    expect(headers["authorization"]).toBe(
      `Basic ${Buffer.from("opencode:pw123").toString("base64")}`,
    );
  });

  it("discovers endpoint via env override and probes /api/info", async () => {
    const config = loadConfig({
      OPENCODE_BASE_URL: "http://0.0.0.0:4096",
      OPENCODE_PASSWORD: "secret-password",
    });

    const fakeFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ version: "2.4.3", pid: 42 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger, {
      fetchFn: fakeFetch,
    });
    expect(endpoint.source).toBe("env");
    expect(endpoint.url).toBe("http://127.0.0.1:4096");
    expect(endpoint.version).toBe("2.4.3");
    expect(endpoint.headers["authorization"]).toMatch(/^Basic /);
  });

  it("falls back to reading service.json with normalized loopback when Service.discover returns undefined", async () => {
    const config = loadConfig({ OPENCODE_SERVICE_FILE: "/fake/service.json" });

    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe("http://127.0.0.1:49374/api/info");
      return Promise.resolve(
        new Response(JSON.stringify({ version: "2.4.3", pid: 783 }), { status: 200 }),
      );
    };

    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger, {
      discoverService: () => Promise.resolve(undefined),
      readFileFn: () =>
        Promise.resolve(
          JSON.stringify({
            id: "svc-1",
            version: "2.4.3",
            url: "http://0.0.0.0:49374",
            pid: 783,
            password: "local-password",
          }),
        ),
      fetchFn: fakeFetch,
    });

    expect(endpoint.source).toBe("service.json");
    expect(endpoint.url).toBe("http://127.0.0.1:49374");
    expect(endpoint.version).toBe("2.4.3");
  });

  it("throws an actionable error when no OpenCode service is running", async () => {
    const config = loadConfig({ OPENCODE_SERVICE_FILE: "/missing/service.json" });
    await expect(
      discoverOpenCodeEndpoint(config, silentLogger, {
        discoverService: () => Promise.resolve(undefined),
        readFileFn: () => Promise.reject(new Error("ENOENT")),
      }),
    ).rejects.toThrow(/opencode service start/);
  });
});

describe("formatters", () => {
  it("detects running state from active map or busy > idle timestamps", () => {
    const base = {
      id: "ses_test1",
      projectID: "proj_1",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      location: { directory: "/tmp" },
    };
    expect(
      deriveSessionState({ ...base, time: { created: 100, updated: 100, busy: 150 } }, false),
    ).toBe("running");
    expect(
      deriveSessionState(
        { ...base, time: { created: 100, updated: 200, busy: 200, idle: 150 } },
        false,
      ),
    ).toBe("running");
    expect(
      deriveSessionState(
        {
          ...base,
          time: { created: 100, updated: 250, busy: 200, idle: 250 },
          outcome: "succeeded",
        },
        false,
      ),
    ).toBe("idle");
    expect(
      deriveSessionState(
        {
          ...base,
          time: { created: 100, updated: 250, busy: 200, idle: 250 },
          outcome: "succeeded",
        },
        false,
        true,
      ),
    ).toBe("running");
  });

  it("collapses consecutive tool-only steps with redacted previews, marks streaming, and surfaces partial errors", () => {
    const messages = formatCompactMessages(
      [
        {
          id: "msg_u1",
          type: "user",
          text: "Run unit tests",
          time: { created: 1_700_000_000_000 },
        },
        {
          id: "msg_t1",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_001_000, completed: 1_700_000_002_000 },
          content: [
            {
              type: "tool",
              id: "call_1",
              name: "subagent",
              state: {
                status: "completed",
                input: { agent: "runner", description: "Build with unit tests" },
                content: [{ type: "text", text: "launched" }],
              },
              time: { created: 1_700_000_001_100 },
            },
          ],
          finish: "tool-calls",
        },
        {
          id: "msg_t2",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_003_000, completed: 1_700_000_004_000 },
          content: [
            {
              type: "tool",
              id: "call_2",
              name: "shell",
              state: {
                status: "completed",
                input: { command: "curl -H 'Authorization: Bearer top-secret-tok' http://local" },
                content: [{ type: "text", text: "ok" }],
              },
              time: { created: 1_700_000_003_100 },
            },
          ],
          finish: "tool-calls",
        },
        {
          id: "msg_err",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_005_000, completed: 1_700_000_006_000 },
          content: [{ type: "text", text: "Partial draft before timeout" }],
          finish: "error",
          error: { type: "provider.transport", message: "Timed out waiting for response data" },
        },
        {
          id: "msg_stream",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_007_000 },
          content: [],
        },
      ],
      1_000,
      10,
      { secrets: ["top-secret-tok"] },
    );

    expect(messages).toHaveLength(4);
    expect(messages[1]?.text).toContain("2 tool steps");
    expect(messages[1]?.text).toContain('subagent: runner — "Build with unit tests"');
    expect(messages[1]?.text).not.toContain("top-secret-tok");
    expect(messages[1]?.text).toContain("[REDACTED]");
    expect(messages[1]?.tools_used).toEqual(["subagent", "shell"]);
    expect(messages[2]?.text).toContain("Partial draft before timeout");
    expect(messages[2]?.text).toContain(
      "[aborted with error: Timed out waiting for response data]",
    );
    expect(messages[3]?.text).toBe("[thinking / streaming…]");
  });

  it("surfaces running or failed tools alongside assistant text so stuck commands are visible", () => {
    const messages = formatCompactMessages(
      [
        {
          id: "msg_running_tool",
          type: "assistant",
          agent: "runner",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_001_000 },
          content: [
            { type: "text", text: "Real test run started. Waiting for completion." },
            {
              type: "tool",
              id: "call_sleep",
              name: "shell",
              state: {
                status: "running",
                input: { command: "sleep 240; tail -3 /tmp/opencode/mvn.log" },
                metadata: {},
              },
              time: { created: 1_700_000_001_100 },
            },
          ],
        },
      ],
      1_000,
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toContain("Real test run started.");
    expect(messages[0]?.text).toContain("shell(running): sleep 240");
  });

  it("enforces maxTotalChars while keeping the newest completed assistant answer intact", () => {
    const messages = formatCompactMessages(
      [
        {
          id: "msg_err",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_001_000, completed: 1_700_000_002_000 },
          content: [{ type: "text", text: "X".repeat(2_000) }],
          finish: "error",
          error: { type: "provider.transport", message: "Timed out" },
        },
        {
          id: "msg_final",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_003_000, completed: 1_700_000_004_000 },
          content: [{ type: "text", text: `FINAL:${"Y".repeat(900)}` }],
          finish: "stop",
        },
      ],
      4_000,
      4,
      { maxTotalChars: 1_500 },
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.truncated).toBe(true);
    expect(messages[0]!.text.length).toBeLessThanOrEqual(450);
    expect(messages[1]?.text).toBe(`FINAL:${"Y".repeat(900)}`);
    expect(messages[1]?.truncated).toBe(false);
  });

  it("truncates long strings with marker", () => {
    const res = truncateText("a".repeat(100), 30);
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(30);
    expect(res.text).toContain("[truncated]");
  });

  it("never splits UTF-16 surrogate pairs at the truncation boundary", () => {
    const emoji = "🙂";
    const boundaryAtSuffix = truncateText(`a${emoji}${"b".repeat(40)}`, 15);
    expect(boundaryAtSuffix.truncated).toBe(true);
    expect(boundaryAtSuffix.text.length).toBeLessThanOrEqual(15);
    expect(hasLoneSurrogate(boundaryAtSuffix.text)).toBe(false);
    expect(boundaryAtSuffix.text).toContain("[truncated]");

    const boundaryAtEllipsis = truncateText(`${"a".repeat(10)}${emoji}${"b".repeat(40)}`, 12);
    expect(boundaryAtEllipsis.truncated).toBe(true);
    expect(boundaryAtEllipsis.text.length).toBeLessThanOrEqual(12);
    expect(hasLoneSurrogate(boundaryAtEllipsis.text)).toBe(false);
  });

  it("keeps truncation within maxChars even when maxChars is smaller than the suffix", () => {
    for (const maxChars of [0, 1, 5, 12]) {
      const res = truncateText("a".repeat(100), maxChars);
      expect(res.truncated).toBe(true);
      expect(res.text.length).toBeLessThanOrEqual(maxChars);
    }
  });

  it("falls back to the epoch for non-finite or out-of-range timestamps", () => {
    const epoch = new Date(0).toISOString();
    expect(toIsoTimestamp(undefined)).toBe(epoch);
    expect(toIsoTimestamp(Number.NaN)).toBe(epoch);
    expect(toIsoTimestamp(Number.POSITIVE_INFINITY)).toBe(epoch);
    expect(toIsoTimestamp(1e20)).toBe(epoch);
    expect(toIsoTimestamp(-1e20)).toBe(epoch);
    expect(toIsoTimestamp(8.64e15)).toBe(new Date(8.64e15).toISOString());
  });

  it("strictly enforces maxTotalChars across many messages", () => {
    const messages = Array.from({ length: 20 }, (_, i) => ({
      id: `msg_${i}`,
      type: "user" as const,
      text: `message-${i}:${"x".repeat(500)}`,
      time: { created: 1_700_000_000_000 + i },
    }));

    const compact = formatCompactMessages(messages, 1_000, undefined, { maxTotalChars: 1_000 });
    const total = compact.reduce((sum, message) => sum + message.text.length, 0);

    expect(total).toBeLessThanOrEqual(1_000);
    expect(compact.length).toBeGreaterThan(0);
    expect(compact.length).toBeLessThan(messages.length);
    expect(compact[compact.length - 1]?.text).toContain("message-19:");

    const tiny = formatCompactMessages(messages.slice(0, 5), 1_000, undefined, {
      maxTotalChars: 40,
    });
    expect(tiny.reduce((sum, message) => sum + message.text.length, 0)).toBeLessThanOrEqual(40);
    expect(tiny.length).toBeGreaterThan(0);
  });

  it("formats compact messages extracting clean assistant text and tool names", () => {
    const messages = formatCompactMessages(
      [
        {
          id: "msg_1",
          type: "user",
          text: "Check README",
          time: { created: 1_700_000_000_000 },
        },
        {
          id: "msg_2",
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
          time: { created: 1_700_000_001_000, completed: 1_700_000_002_000 },
          content: [
            {
              type: "tool",
              id: "t1",
              name: "read",
              state: {
                status: "completed",
                input: {},
                content: [{ type: "text", text: "huge output" }],
              },
              time: { created: 1_700_000_001_100 },
            },
            { type: "text", text: "README looks clean." },
          ],
          finish: "stop",
        },
      ],
      500,
    );

    expect(messages).toHaveLength(2);
    expect(messages[1]?.role).toBe("assistant");
    expect(messages[1]?.text).toBe("README looks clean.");
    expect(messages[1]?.tools_used).toEqual(["read"]);
    expect(messages[1]?.model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  it("bounds diff output cleanly within maxDiffChars", () => {
    const diff = formatCompactDiff(
      [
        {
          file: "src/a.ts",
          status: "modified",
          additions: 10,
          deletions: 2,
          patch: "+".repeat(2_000),
        },
        {
          file: "src/b.ts",
          status: "added",
          additions: 5,
          deletions: 0,
          patch: "+".repeat(2_000),
        },
      ],
      1_200,
    );

    expect(diff.files_changed).toBe(2);
    expect(diff.total_additions).toBe(15);
    expect(diff.total_deletions).toBe(2);
    expect(diff.truncated).toBe(true);
    expect(renderDiffMarkdown(diff)).toContain("src/a.ts");
  });

  it("redacts secrets in diff patches", () => {
    const diff = formatCompactDiff(
      [
        {
          file: "src/config.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: '+const tok = "top-secret-token-999";\n+// Authorization: Bearer abcdef123',
        },
      ],
      1_200,
      ["top-secret-token-999"],
    );

    expect(diff.files[0]?.patch).not.toContain("top-secret-token-999");
    expect(diff.files[0]?.patch).not.toContain("abcdef123");
    expect(diff.files[0]?.patch).toContain("[REDACTED]");
  });

  it("marks the summary truncated when an empty patch reports more=true", () => {
    const diff = formatCompactDiff(
      [
        {
          file: "src/huge.ts",
          status: "modified",
          additions: 3,
          deletions: 1,
          patch: "",
          more: true,
        },
      ],
      1_000,
    );

    expect(diff.truncated).toBe(true);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]?.patch).toBeUndefined();

    const clean = formatCompactDiff(
      [
        {
          file: "src/empty.ts",
          status: "modified",
          additions: 0,
          deletions: 0,
          patch: "",
        },
      ],
      1_000,
    );
    expect(clean.truncated).toBe(false);
  });

  it("extracts token usage, cost, and archived flag in formatSessionSummary", () => {
    expect(
      formatTokenUsage({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
    ).toBeUndefined();

    const summary = formatSessionSummary(
      {
        id: "ses_cost1234",
        projectID: "proj_1",
        title: "Costed session",
        cost: 0.145,
        tokens: { input: 1200, output: 300, reasoning: 100, cache: { read: 400, write: 0 } },
        time: { created: 1_000, updated: 2_000, archived: 2_500 },
        location: { directory: "/workspace/demo" },
      },
      false,
    );

    expect(summary.cost_usd).toBe(0.145);
    expect(summary.tokens?.total).toBe(2000);
    expect(summary.archived).toBe(true);
  });
});
