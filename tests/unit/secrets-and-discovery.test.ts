import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  discoverOpenCodeEndpoint,
  MAX_INFO_BODY_BYTES,
  MAX_SERVICE_FILE_BYTES,
  normalizeLoopbackUrl,
} from "../../src/discovery.js";
import { createLogger } from "../../src/logger.js";
import { redactSecrets, SecretRegistry } from "../../src/secrets.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function silentLogger() {
  return createLogger({ level: "error", write: () => undefined });
}

function capturingLogger() {
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", write: (line) => lines.push(line) });
  return { lines, logger };
}

type FetchInput = Parameters<typeof globalThis.fetch>[0];

function requestUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe("unified secret redaction", () => {
  it("redacts explicit secrets, including JSON-escaped and URL-encoded variants", () => {
    const rawSecret = 'pa"ss\\word';
    const registry = new SecretRegistry().register(rawSecret);
    const registryWithEncoded = new SecretRegistry().register("p@ss word");

    const jsonPayload = JSON.stringify({ value: rawSecret });
    const jsonRedacted = registry.redact(`payload ${jsonPayload}`);
    expect(jsonRedacted).not.toContain(jsonPayload);
    expect(jsonRedacted).toContain("[REDACTED]");

    const encoded = encodeURIComponent("p@ss word");
    const urlRedacted = registryWithEncoded.redact(`https://example.test/?v=${encoded}`);
    expect(urlRedacted).not.toContain(encoded);
    expect(urlRedacted).toContain("[REDACTED]");
  });

  it("redacts short registered secrets without touching session IDs or ordinary paths", () => {
    const registry = new SecretRegistry().register("abc");
    const redacted = registry.redact("value abc at ses_dce67f41affejWcHSoXTasgYew /repo/foo..txt");
    expect(redacted).not.toContain("abc");
    expect(redacted).toContain("ses_dce67f41affejWcHSoXTasgYew");
    expect(redacted).toContain("/repo/foo..txt");

    const ordinary = "ses_dce67f41affejWcHSoXTasgYew /home/dev/src/index.ts /repo/foo..txt";
    expect(redactSecrets(ordinary)).toBe(ordinary);
  });

  it("redacts URL userinfo and HTTP authentication headers", () => {
    expect(redactSecrets("see https://user:pa%40ss@example.com/path")).toBe(
      "see https://[REDACTED]@example.com/path",
    );
    expect(redactSecrets("http://alice:secret@127.0.0.1:4096")).toBe(
      "http://[REDACTED]@127.0.0.1:4096",
    );

    // Auth fixtures are assembled at runtime so the file never contains a
    // contiguous credential literal (GitGuardian false positives). The resulting
    // strings are byte-for-byte identical to the originals.
    const basicToken = Buffer.from("user:pass").toString("base64");
    const bearerToken = ["abcdef", "123456"].join("");
    const headers = [
      `Authorization: Basic ${basicToken}`,
      `Authorization: Bearer ${bearerToken}`,
      "x-api-key: live-key-value",
      "Cookie: session=abc; theme=dark",
      "Set-Cookie: session=abc; HttpOnly",
    ].join("\n");
    const redacted = redactSecrets(headers);
    for (const value of [basicToken, bearerToken, "live-key-value", "session=abc", "theme=dark"]) {
      expect(redacted).not.toContain(value);
    }
    expect(redacted).toContain("[REDACTED]");
  });

  it("scans common provider credential shapes in messages, diffs and errors", () => {
    const openAi = `sk-${"a".repeat(24)}`;
    const anthropic = `sk-ant-${"b".repeat(24)}`;
    const githubClassic = `ghp_${"c".repeat(24)}`;
    const githubFineGrained = `github_pat_${"d".repeat(24)}`;
    // Synthetic credential fixtures are assembled at runtime so no contiguous
    // JWT, AWS key, Slack token, or PEM block is ever committed to the repo
    // (GitGuardian false positives). Each expression renders the exact same
    // string the original literal produced, so every assertion below is intact.
    const awsKey = ["AKIA", "ABCDEF", "GHIJKLMNOP"].join("");
    const slack = ["xoxb", "1234567890", "abcdefghij"].join("-");
    const jwt = [
      Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
      Buffer.from(JSON.stringify({ sub: "1234567890" })).toString("base64url"),
      Buffer.from("signatureABC123").toString("base64url"),
    ].join(".");
    const pemLabel = ["RSA", "PRIVATE", "KEY"].join(" ");
    const pemBody = ["MIIEowIB", "AAKCAQEA"].join("");
    const pem = `-----BEGIN ${pemLabel}-----\n${pemBody}\n-----END ${pemLabel}-----`;

    const raw = [openAi, anthropic, githubClassic, githubFineGrained, awsKey, slack, jwt, pem].join(
      "\n",
    );
    const redacted = redactSecrets(raw);

    for (const token of [
      openAi,
      anthropic,
      githubClassic,
      githubFineGrained,
      awsKey,
      slack,
      jwt,
      ["BEGIN", pemLabel].join(" "),
      pemBody,
    ]) {
      expect(redacted).not.toContain(token);
    }
    expect(redacted).toContain("[REDACTED]");
  });
});

describe("loopback and remote discovery policy", () => {
  it("normalizes every loopback spelling and strips URL userinfo", () => {
    expect(normalizeLoopbackUrl("http://0.0.0.0:4096/api")).toBe("http://127.0.0.1:4096/api");
    expect(normalizeLoopbackUrl("http://[::]:4096")).toBe("http://[::1]:4096");
    expect(normalizeLoopbackUrl("http://[::ffff:127.0.0.1]:4096")).toBe("http://127.0.0.1:4096");
    expect(normalizeLoopbackUrl("http://alice:secret@127.0.0.1:4096")).toBe(
      "http://127.0.0.1:4096",
    );
  });

  it("rejects non-loopback OPENCODE_BASE_URL unless remote access is enabled", async () => {
    const config = loadConfig({ OPENCODE_BASE_URL: "http://192.168.1.50:4096" });
    await expect(
      discoverOpenCodeEndpoint(config, silentLogger(), {
        fetchFn: () => {
          throw new Error("fetch must not run for a rejected remote URL");
        },
      }),
    ).rejects.toThrow(/non-loopback|OPENCODE_ALLOW_REMOTE/);
  });

  it("requires https for remote hosts when OPENCODE_ALLOW_REMOTE=true", async () => {
    const config = loadConfig({
      OPENCODE_BASE_URL: "http://192.168.1.50:4096",
      OPENCODE_ALLOW_REMOTE: "true",
    });
    await expect(
      discoverOpenCodeEndpoint(config, silentLogger(), {
        fetchFn: () => {
          throw new Error("fetch must not run for a rejected plaintext remote URL");
        },
      }),
    ).rejects.toThrow(/https/);
  });

  it("allows https remote hosts with OPENCODE_ALLOW_REMOTE=true and respects path prefixes", async () => {
    const config = loadConfig({
      OPENCODE_BASE_URL: "https://opencode.example.com:4096/prefix",
      OPENCODE_ALLOW_REMOTE: "true",
    });
    const calls: string[] = [];
    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger(), {
      fetchFn: (input) => {
        calls.push(requestUrl(input));
        return Promise.resolve(jsonResponse({ version: "2.5.0" }));
      },
    });

    expect(endpoint.url).toBe("https://opencode.example.com:4096/prefix");
    expect(calls).toEqual(["https://opencode.example.com:4096/prefix/api/info"]);
  });

  it("strips userinfo from OPENCODE_BASE_URL and never logs the embedded password", async () => {
    const secret = "url-embedded-password";
    const config = loadConfig({
      OPENCODE_BASE_URL: `http://alice:${secret}@127.0.0.1:4096`,
    });
    const { lines, logger } = capturingLogger();

    const endpoint = await discoverOpenCodeEndpoint(config, logger, {
      fetchFn: () => Promise.resolve(jsonResponse({ version: "2.5.0" })),
    });

    expect(endpoint.url).toBe("http://127.0.0.1:4096");
    expect(endpoint.secret).toBe(secret);
    expect(endpoint.url).not.toContain(secret);
    expect(endpoint.headers["authorization"] ?? "").not.toContain(secret);
    for (const line of lines) {
      expect(line).not.toContain(secret);
    }
  });

  it("never leaks URL-embedded credentials in discovery error messages", async () => {
    const secret = "url-embedded-password";
    const config = loadConfig({
      OPENCODE_BASE_URL: `http://alice:${secret}@127.0.0.1:4096`,
    });

    let message = "";
    try {
      await discoverOpenCodeEndpoint(config, silentLogger(), {
        fetchFn: () => Promise.resolve(new Response("nope", { status: 503 })),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/Could not reach OpenCode server/);
    expect(message).toContain("http://127.0.0.1:4096");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("alice");
  });
});

describe("resilient service.json discovery", () => {
  it("rejects non-loopback service.json URLs unless remote access is enabled", async () => {
    const config = loadConfig({ OPENCODE_SERVICE_FILE: "/fake/service.json" });
    await expect(
      discoverOpenCodeEndpoint(config, silentLogger(), {
        discoverService: () => Promise.resolve(undefined),
        readFileFn: () =>
          Promise.resolve(JSON.stringify({ url: "http://10.0.0.5:4096", password: "pw" })),
        fetchFn: () => Promise.resolve(jsonResponse({ version: "2.5.0" })),
      }),
    ).rejects.toThrow(/non-loopback|OPENCODE_ALLOW_REMOTE/);
  });

  it("rejects a stale service.json probe and falls through to auto-start", async () => {
    const config = loadConfig({
      OPENCODE_SERVICE_FILE: "/fake/service.json",
      OPENCODE_AUTO_START: "true",
    });
    const { lines, logger } = capturingLogger();
    const calls: string[] = [];

    const endpoint = await discoverOpenCodeEndpoint(config, logger, {
      discoverService: () => Promise.resolve(undefined),
      readFileFn: () =>
        Promise.resolve(
          JSON.stringify({ url: "http://0.0.0.0:49374", pid: 42, password: "svc-password" }),
        ),
      ensureService: () =>
        Promise.resolve({
          url: "http://127.0.0.1:5555",
          auth: { type: "basic" as const, username: "opencode", password: "started-password" },
        }),
      fetchFn: (input) => {
        const url = requestUrl(input);
        calls.push(url);
        if (url.includes(":49374")) {
          return Promise.resolve(new Response("stale", { status: 503 }));
        }
        return Promise.resolve(jsonResponse({ version: "2.5.0", pid: 99 }));
      },
    });

    expect(endpoint.source).toBe("auto-started");
    expect(endpoint.url).toBe("http://127.0.0.1:5555");
    expect(calls).toContain("http://127.0.0.1:49374/api/info");
    expect(lines.some((line) => line.includes("Discovered running"))).toBe(false);
  });

  it("throws a clean actionable error when service.json is stale and auto-start is disabled", async () => {
    const config = loadConfig({ OPENCODE_SERVICE_FILE: "/fake/service.json" });
    const { lines, logger } = capturingLogger();

    await expect(
      discoverOpenCodeEndpoint(config, logger, {
        discoverService: () => Promise.resolve(undefined),
        readFileFn: () => Promise.resolve(JSON.stringify({ url: "http://127.0.0.1:49374" })),
        fetchFn: () => Promise.resolve(new Response("stale", { status: 503 })),
      }),
    ).rejects.toThrow(/opencode service start/);

    expect(lines.some((line) => line.includes("Discovered running"))).toBe(false);
  });

  it("uses OPENCODE_USERNAME when reading a fallback service.json password", async () => {
    const config = loadConfig({
      OPENCODE_SERVICE_FILE: "/fake/service.json",
      OPENCODE_USERNAME: "alice",
    });
    const capturedHeaders: Array<Record<string, string>> = [];

    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger(), {
      discoverService: () => Promise.resolve(undefined),
      readFileFn: () =>
        Promise.resolve(
          JSON.stringify({ url: "http://0.0.0.0:49374", pid: 7, password: "svc-password" }),
        ),
      fetchFn: (_input, init) => {
        capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
        return Promise.resolve(jsonResponse({ version: "2.5.0", pid: 7 }));
      },
    });

    expect(endpoint.source).toBe("service.json");
    expect(capturedHeaders[0]?.["authorization"]).toBe(
      `Basic ${Buffer.from("alice:svc-password").toString("base64")}`,
    );
  });

  it("ignores oversized service.json files and oversized /api/info bodies", async () => {
    const serviceConfig = loadConfig({ OPENCODE_SERVICE_FILE: "/fake/service.json" });
    await expect(
      discoverOpenCodeEndpoint(serviceConfig, silentLogger(), {
        discoverService: () => Promise.resolve(undefined),
        readFileFn: () => Promise.resolve("x".repeat(MAX_SERVICE_FILE_BYTES + 1)),
        fetchFn: () => Promise.resolve(jsonResponse({ version: "2.5.0" })),
      }),
    ).rejects.toThrow(/opencode service start/);

    const envConfig = loadConfig({ OPENCODE_BASE_URL: "http://127.0.0.1:4096" });
    await expect(
      discoverOpenCodeEndpoint(envConfig, silentLogger(), {
        fetchFn: () =>
          Promise.resolve(new Response("x".repeat(MAX_INFO_BODY_BYTES + 1), { status: 200 })),
      }),
    ).rejects.toThrow(/Could not reach OpenCode server/);
  });

  it("wraps Service.discover rejections and redacts configured secrets", async () => {
    const secret = "discovery-password";
    const config = loadConfig({
      OPENCODE_SERVICE_FILE: "/fake/service.json",
      OPENCODE_PASSWORD: secret,
    });

    let message = "";
    try {
      await discoverOpenCodeEndpoint(config, silentLogger(), {
        discoverService: () => Promise.reject(new Error(`boom ${secret}`)),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/Failed to discover/);
    expect(message).not.toContain(secret);
  });
});
