import { describe, expect, it } from "vitest";
import { loadConfig, redactSecrets } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";

describe("loadConfig", () => {
  it("provides zero-config defaults when env is empty", () => {
    const cfg = loadConfig({});
    expect(cfg.baseUrl).toBeUndefined();
    expect(cfg.username).toBe("opencode");
    expect(cfg.password).toBeUndefined();
    expect(cfg.autoStart).toBe(false);
    expect(cfg.allowedModels).toEqual([]);
    expect(cfg.blockedModels).toEqual([]);
    expect(cfg.permissionMode).toBe("safe");
    expect(cfg.promptTimeoutMs).toBe(300_000);
    expect(cfg.maxDiffChars).toBe(12_000);
    expect(cfg.maxMessageChars).toBe(8_000);
    expect(cfg.logLevel).toBe("info");
  });

  it("parses optional overrides cleanly", () => {
    const cfg = loadConfig({
      OPENCODE_BASE_URL: "http://127.0.0.1:4096/",
      OPENCODE_USERNAME: "custom",
      OPENCODE_PASSWORD: "s3cr3t-value",
      OPENCODE_AUTO_START: "true",
      OPENCODE_ALLOWED_MODELS: "github-copilot/*, opencode-go/deepseek-* ",
      OPENCODE_BLOCKED_MODELS: "*/legacy-*",
      OPENCODE_PERMISSION_MODE: "readonly",
      OPENCODE_PROMPT_TIMEOUT_MS: "60000",
      OPENCODE_MAX_DIFF_CHARS: "5000",
      OPENCODE_MAX_MESSAGE_CHARS: "3000",
      OPENCODE_LOG_LEVEL: "debug",
    });

    expect(cfg.baseUrl).toBe("http://127.0.0.1:4096");
    expect(cfg.username).toBe("custom");
    expect(cfg.password).toBe("s3cr3t-value");
    expect(cfg.autoStart).toBe(true);
    expect(cfg.allowedModels).toEqual(["github-copilot/*", "opencode-go/deepseek-*"]);
    expect(cfg.blockedModels).toEqual(["*/legacy-*"]);
    expect(cfg.permissionMode).toBe("readonly");
    expect(cfg.promptTimeoutMs).toBe(60_000);
    expect(cfg.maxDiffChars).toBe(5_000);
    expect(cfg.maxMessageChars).toBe(3_000);
    expect(cfg.logLevel).toBe("debug");
  });

  it("rejects invalid URLs and out-of-range timeouts", () => {
    expect(() => loadConfig({ OPENCODE_BASE_URL: "ftp://localhost:4096" })).toThrow(/http/);
    expect(() => loadConfig({ OPENCODE_PROMPT_TIMEOUT_MS: "100" })).toThrow(
      /OPENCODE_PROMPT_TIMEOUT_MS/,
    );
  });

  it("accepts the 540000 ms prompt timeout ceiling and rejects overflow", () => {
    expect(loadConfig({ OPENCODE_PROMPT_TIMEOUT_MS: "540000" }).promptTimeoutMs).toBe(540_000);
    expect(() => loadConfig({ OPENCODE_PROMPT_TIMEOUT_MS: "540001" })).toThrow(
      /OPENCODE_PROMPT_TIMEOUT_MS/,
    );
  });

  it("rejects partial numbers instead of truncating or ignoring trailing junk", () => {
    expect(() => loadConfig({ OPENCODE_MAX_DIFF_CHARS: "5000junk" })).toThrow(
      /OPENCODE_MAX_DIFF_CHARS/,
    );
    expect(() => loadConfig({ OPENCODE_PROMPT_TIMEOUT_MS: "5.9" })).toThrow(
      /OPENCODE_PROMPT_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ OPENCODE_MAX_MESSAGE_CHARS: "1e4" })).toThrow(
      /OPENCODE_MAX_MESSAGE_CHARS/,
    );
  });

  it("normalizes permission mode and log level case-insensitively", () => {
    const cfg = loadConfig({
      OPENCODE_PERMISSION_MODE: " SAFE ",
      OPENCODE_LOG_LEVEL: "DEBUG",
    });
    expect(cfg.permissionMode).toBe("safe");
    expect(cfg.logLevel).toBe("debug");
  });
});

describe("redactSecrets and createLogger", () => {
  it("redacts explicit secrets and auth headers", () => {
    const raw =
      'Failed request Authorization: Basic dXNlcjpwYXNz with secret-abc-123 and "password":"hidden"';
    const safe = redactSecrets(raw, ["secret-abc-123"]);
    expect(safe).not.toContain("dXNlcjpwYXNz");
    expect(safe).not.toContain("secret-abc-123");
    expect(safe).not.toContain("hidden");
    expect(safe).toContain("[REDACTED]");
  });

  it("filters log levels and redacts sensitive metadata keys", () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: "info",
      getSecrets: () => ["topsecret999"],
      write: (line) => lines.push(line),
    });

    logger.debug("should be filtered out");
    logger.info("Connecting with topsecret999", {
      password: "raw-password",
      url: "http://127.0.0.1:4096",
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[INFO]");
    expect(lines[0]).not.toContain("topsecret999");
    expect(lines[0]).not.toContain("raw-password");
    expect(lines[0]).toContain("[REDACTED]");
    expect(lines[0]).toContain("http://127.0.0.1:4096");
  });
});
