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
  renderDiffMarkdown,
  truncateText,
} from "../../src/formatters.js";
import { createLogger } from "../../src/logger.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });

describe("discovery", () => {
  it("normalizes wildcard bind addresses to loopback", () => {
    expect(normalizeLoopbackUrl("http://0.0.0.0:49374/")).toBe("http://127.0.0.1:49374");
    expect(normalizeLoopbackUrl("http://[::]:4096")).toBe("http://[::1]:4096");
    expect(normalizeLoopbackUrl("http://127.0.0.1:4096/")).toBe("http://127.0.0.1:4096");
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
        { ...base, time: { created: 100, updated: 250, busy: 200, idle: 250 }, outcome: "succeeded" },
        false,
      ),
    ).toBe("idle");
  });

  it("truncates long strings with marker", () => {
    const res = truncateText("a".repeat(100), 30);
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(30);
    expect(res.text).toContain("[truncated]");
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
});
