import { describe, expect, it } from "vitest";
import {
  assertModelAllowed,
  assertValidSessionId,
  buildSessionPermissions,
  evaluateRuntimePermission,
  formatModelRef,
  inferSessionPermissionMode,
  isModelAllowed,
  parseModelSpec,
  resolveEffectivePermissionMode,
} from "../../src/security.js";

describe("session ID validation", () => {
  it("accepts valid OpenCode session IDs", () => {
    expect(assertValidSessionId("ses_dce67f41affejWcHSoXTasgYew")).toBe(
      "ses_dce67f41affejWcHSoXTasgYew",
    );
  });

  it("rejects empty or non-ses_ identifiers", () => {
    expect(() => assertValidSessionId("")).toThrow(/Invalid session_id/);
    expect(() => assertValidSessionId("latest")).toThrow(/Invalid session_id/);
    expect(() => assertValidSessionId("--continue")).toThrow(/Invalid session_id/);
    expect(() => assertValidSessionId("ses_")).toThrow(/Invalid session_id/);
  });
});

describe("model parsing and allow/block policy", () => {
  it("parses provider/model, multi-slash model IDs, and #variant", () => {
    expect(parseModelSpec("opencode-go/deepseek-v4.1-flash")).toEqual({
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
    });

    expect(parseModelSpec("github-copilot/inditex/KAIA/deepseek-v4.1-flash")).toEqual({
      providerID: "github-copilot",
      id: "inditex/KAIA/deepseek-v4.1-flash",
    });

    expect(parseModelSpec("github-copilot/gemini-4-neon#high")).toEqual({
      providerID: "github-copilot",
      id: "gemini-4-neon",
      variant: "high",
    });

    expect(
      formatModelRef({
        providerID: "github-copilot",
        id: "gemini-4-neon",
        variant: "high",
      }),
    ).toBe("github-copilot/gemini-4-neon#high");
  });

  it("rejects malformed model specs", () => {
    expect(() => parseModelSpec("gpt-5")).toThrow(/Invalid model/);
    expect(() => parseModelSpec("/model")).toThrow(/Invalid model/);
    expect(() => parseModelSpec("provider/")).toThrow(/Invalid model/);
    expect(() => parseModelSpec("provider/model#")).toThrow(/empty variant/);
  });

  it("enforces blocklist over allowlist and handles variants", () => {
    const policy = {
      allowedModels: ["github-copilot/*", "opencode-go/deepseek-*"],
      blockedModels: ["github-copilot/gpt-4*", "*/claude-3-*"],
    };

    expect(isModelAllowed("github-copilot/gemini-4-neon#high", policy)).toBe(true);
    expect(isModelAllowed("opencode-go/deepseek-v4.1-flash", policy)).toBe(true);
    expect(isModelAllowed("github-copilot/gpt-4o", policy)).toBe(false);
    expect(isModelAllowed("anthropic/claude-3-sonnet", policy)).toBe(false);
    expect(isModelAllowed("openai/o3", policy)).toBe(false);
    expect(() => assertModelAllowed("github-copilot/gpt-4o", policy)).toThrow(/not permitted/);
  });
});

describe("headless permission policy", () => {
  it("allows narrowing permission mode but prevents escalation", () => {
    expect(resolveEffectivePermissionMode("auto", "safe")).toBe("safe");
    expect(resolveEffectivePermissionMode("safe", "readonly")).toBe("readonly");
    expect(resolveEffectivePermissionMode("readonly", undefined)).toBe("readonly");
    expect(() => resolveEffectivePermissionMode("readonly", "safe")).toThrow(/exceeds server/);
  });

  it("builds deterministic rulesets blocking interactive questions and secrets", () => {
    const safeRules = buildSessionPermissions("safe");
    expect(safeRules).toContainEqual({ action: "question", resource: "*", effect: "deny" });
    expect(safeRules).toContainEqual({ action: "read", resource: "*.env", effect: "deny" });
    expect(safeRules).toContainEqual({
      action: "read",
      resource: "*.env.example",
      effect: "allow",
    });

    const roRules = buildSessionPermissions("readonly");
    expect(roRules).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
    expect(roRules).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
  });

  it("evaluates runtime permission requests safely without hanging", () => {
    expect(
      evaluateRuntimePermission({ action: "read", resources: ["/repo/.env"] }, "auto").decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission({ action: "shell", resources: ["rm -rf /"] }, "auto").decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission({ action: "question", resources: ["*"] }, "auto").decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission({ action: "edit", resources: ["/repo/a.ts"] }, "readonly").decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission({ action: "skill", resources: ["foo@sha256:123"] }, "safe")
        .decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission({ action: "read", resources: ["/repo/src/app.ts"] }, "auto")
        .decision,
    ).toBe("once");

    // Allows OpenCode's own temp directory in safe mode while still denying arbitrary external dirs
    expect(
      evaluateRuntimePermission(
        { action: "external_directory", resources: ["/tmp/opencode/mvn.log"] },
        "safe",
      ).decision,
    ).toBe("once");

    expect(
      evaluateRuntimePermission(
        { action: "external_directory", resources: ["/etc/passwd"] },
        "safe",
      ).decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission(
        { action: "external_directory", resources: ["/tmp/opencode/../etc/passwd"] },
        "safe",
      ).decision,
    ).toBe("reject");

    expect(
      evaluateRuntimePermission(
        { action: "external_directory", resources: ["/tmp/opencode/mvn.log"] },
        "readonly",
      ).decision,
    ).toBe("reject");
  });

  it("infers readonly mode from persisted SessionInfo.permissions across server restarts", () => {
    const roRules = buildSessionPermissions("readonly");
    const safeRules = buildSessionPermissions("safe");
    expect(inferSessionPermissionMode(roRules, "auto")).toBe("readonly");
    expect(inferSessionPermissionMode(safeRules, "auto")).toBe("auto");
    expect(inferSessionPermissionMode(undefined, "safe")).toBe("safe");
  });
});
