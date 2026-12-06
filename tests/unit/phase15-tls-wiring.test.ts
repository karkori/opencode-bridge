import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenCodeClient } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  type DiscoveredEndpoint,
  type TlsPinVerifier,
  discoverOpenCodeEndpoint,
} from "../../src/discovery.js";
import { createLogger } from "../../src/logger.js";
import { DiscoveryManager } from "../../src/opencode/discovery-manager.js";

const openCodeMake = vi.hoisted(() => vi.fn());

vi.mock("@opencode/client", () => ({
  OpenCode: { make: openCodeMake },
}));

const silentLogger = createLogger({ level: "error", write: () => undefined });
const PIN = "a".repeat(64);
const tempDirs: string[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("Phase 15 discovery TLS wiring", () => {
  it("attaches a pinned fetch for an https endpoint and probes /api/info through it", async () => {
    const config = loadConfig({
      OPENCODE_BASE_URL: "https://opencode.example.test:4096",
      OPENCODE_ALLOW_REMOTE: "true",
      OPENCODE_REMOTE_TLS_SHA256: PIN,
    });
    const baseFetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(jsonResponse({ version: "2.5.0" })),
    );
    const verifyTlsPin = vi.fn<TlsPinVerifier>(() => Promise.resolve());

    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger, {
      fetchFn: baseFetch,
      verifyTlsPin,
    });

    expect(endpoint.url).toBe("https://opencode.example.test:4096");
    expect(endpoint.fetch).toBeTypeOf("function");
    expect(endpoint.fetch).not.toBe(baseFetch);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(verifyTlsPin).toHaveBeenNthCalledWith(1, "https://opencode.example.test:4096", PIN, {});
    expect(verifyTlsPin).toHaveBeenNthCalledWith(
      2,
      "https://opencode.example.test:4096/api/info",
      PIN,
      {},
    );
  });

  it("wires the configured CA bundle into the pinned verifier", async () => {
    const dir = await makeTempDir("ocb-phase15-ca-");
    const caPath = path.join(dir, "corp-ca.pem");
    const ca = "-----BEGIN CERTIFICATE-----\nphase15\n-----END CERTIFICATE-----\n";
    await writeFile(caPath, ca, "utf8");

    const config = loadConfig({
      OPENCODE_BASE_URL: "https://opencode.example.test:4096",
      OPENCODE_ALLOW_REMOTE: "true",
      OPENCODE_REMOTE_TLS_SHA256: PIN,
      OPENCODE_REMOTE_CA_FILE: caPath,
    });
    const baseFetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(jsonResponse({ version: "2.5.0" })),
    );
    const verifyTlsPin = vi.fn<TlsPinVerifier>(() => Promise.resolve());

    const endpoint = await discoverOpenCodeEndpoint(config, silentLogger, {
      fetchFn: baseFetch,
      verifyTlsPin,
    });

    expect(endpoint.fetch).toBeTypeOf("function");
    expect(verifyTlsPin).toHaveBeenNthCalledWith(1, "https://opencode.example.test:4096", PIN, {
      ca,
    });
    expect(verifyTlsPin).toHaveBeenNthCalledWith(
      2,
      "https://opencode.example.test:4096/api/info",
      PIN,
      { ca },
    );
  });
});

describe("Phase 15 DiscoveryManager TLS forwarding", () => {
  it("forwards the discovered fetch into a custom client factory", async () => {
    const pinnedFetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(jsonResponse({})));
    const endpoint: DiscoveredEndpoint = {
      url: "https://opencode.example.test:4096",
      headers: { authorization: "Basic phase15" },
      source: "env",
      fetch: pinnedFetch,
    };
    const fakeClient = { marker: "phase15-custom" } as unknown as OpenCodeClient;
    const createClient = vi.fn<(endpoint: DiscoveredEndpoint) => OpenCodeClient>(() => fakeClient);
    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      discoverEndpoint: () => Promise.resolve(endpoint),
      createClient,
    });

    await expect(manager.ensureClient(true)).resolves.toBe(fakeClient);
    expect(createClient).toHaveBeenCalledTimes(1);
    const [forwarded] = createClient.mock.calls[0] ?? [];
    expect(forwarded?.fetch).toBe(pinnedFetch);
  });

  it("passes the discovered fetch to OpenCode.make by default", async () => {
    const pinnedFetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(jsonResponse({})));
    const endpoint: DiscoveredEndpoint = {
      url: "https://opencode.example.test:4096",
      headers: { authorization: "Basic phase15" },
      source: "env",
      fetch: pinnedFetch,
    };
    const fakeClient = { marker: "phase15-default" } as unknown as OpenCodeClient;
    openCodeMake.mockReturnValue(fakeClient);
    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      discoverEndpoint: () => Promise.resolve(endpoint),
    });

    await expect(manager.ensureClient(true)).resolves.toBe(fakeClient);
    expect(openCodeMake).toHaveBeenCalledTimes(1);
    expect(openCodeMake).toHaveBeenCalledWith({
      baseUrl: endpoint.url,
      headers: endpoint.headers,
      fetch: pinnedFetch,
    });
  });
});
