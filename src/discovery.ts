import { readFile } from "node:fs/promises";
import { Service, fallback as defaultServiceFile } from "@opencode/client/service";
import type { BridgeConfig } from "./config.js";
import type { Logger } from "./logger.js";

export interface DiscoveredEndpoint {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly source: "env" | "service.json" | "auto-started";
  readonly version?: string;
  readonly secret?: string;
}

export interface DiscoveryDeps {
  readonly fetchFn?: typeof globalThis.fetch;
  readonly readFileFn?: (path: string) => Promise<string>;
  readonly discoverService?: typeof Service.discover;
  readonly ensureService?: typeof Service.ensure;
}

interface RawServiceRegistration {
  readonly id?: string;
  readonly version?: string;
  readonly url?: string;
  readonly pid?: number;
  readonly password?: string;
}

interface ServerInfoResponse {
  readonly version?: string;
  readonly pid?: number;
}

const PROBE_TIMEOUT_MS = 5_000;

export function normalizeLoopbackUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === "0.0.0.0") {
    parsed.hostname = "127.0.0.1";
  } else if (parsed.hostname === "::" || parsed.hostname === "[::]") {
    parsed.hostname = "[::1]";
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function buildBasicAuthHeaders(
  username: string,
  password: string | undefined,
): Record<string, string> {
  if (!password) return {};
  const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
  return { authorization: `Basic ${encoded}` };
}

async function probeServerInfo(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
): Promise<ServerInfoResponse | undefined> {
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  try {
    const response = await fetchFn(new URL("/api/info", `${url}/`), { headers, signal });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (body === null || typeof body !== "object") return undefined;
    const rec = body as Record<string, unknown>;
    const version = typeof rec["version"] === "string" ? rec["version"] : undefined;
    const pid = typeof rec["pid"] === "number" ? rec["pid"] : undefined;
    return {
      ...(version !== undefined ? { version } : {}),
      ...(pid !== undefined ? { pid } : {}),
    };
  } catch {
    return undefined;
  }
}

async function fallbackReadAndProbeServiceFile(
  serviceFilePath: string,
  fetchFn: typeof globalThis.fetch,
  readFileFn: (path: string) => Promise<string>,
): Promise<DiscoveredEndpoint | undefined> {
  let raw: string;
  try {
    raw = await readFileFn(serviceFilePath);
  } catch {
    return undefined;
  }

  let parsed: RawServiceRegistration;
  try {
    parsed = JSON.parse(raw) as RawServiceRegistration;
  } catch {
    return undefined;
  }

  if (typeof parsed.url !== "string" || parsed.url.length === 0) {
    return undefined;
  }

  const normalizedUrl = normalizeLoopbackUrl(parsed.url);
  const headers = buildBasicAuthHeaders("opencode", parsed.password);
  const info = await probeServerInfo(normalizedUrl, headers, fetchFn);
  if (!info) return undefined;
  if (typeof parsed.pid === "number" && info.pid !== undefined && info.pid !== parsed.pid) {
    return undefined;
  }

  return {
    url: normalizedUrl,
    headers,
    source: "service.json",
    ...(info.version !== undefined ? { version: info.version } : {}),
    ...(parsed.password !== undefined ? { secret: parsed.password } : {}),
  };
}

export async function discoverOpenCodeEndpoint(
  config: BridgeConfig,
  logger: Logger,
  deps: DiscoveryDeps = {},
): Promise<DiscoveredEndpoint> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const readFileFn = deps.readFileFn ?? ((filePath: string) => readFile(filePath, "utf8"));
  const discoverService = deps.discoverService ?? Service.discover;
  const ensureService = deps.ensureService ?? Service.ensure;

  // 1. Explicit environment override
  if (config.baseUrl !== undefined) {
    const normalizedUrl = normalizeLoopbackUrl(config.baseUrl);
    const headers = buildBasicAuthHeaders(config.username, config.password);
    const info = await probeServerInfo(normalizedUrl, headers, fetchFn);
    if (!info) {
      throw new Error(
        `Could not reach OpenCode server at ${normalizedUrl} (configured via OPENCODE_BASE_URL). Verify the server is running and credentials are valid.`,
      );
    }
    logger.info("Connected to OpenCode via OPENCODE_BASE_URL", {
      url: normalizedUrl,
      version: info.version,
    });
    return {
      url: normalizedUrl,
      headers,
      source: "env",
      ...(info.version !== undefined ? { version: info.version } : {}),
      ...(config.password !== undefined ? { secret: config.password } : {}),
    };
  }

  // 2. Official @opencode/client/service discovery (without pinning an exact version)
  const serviceFilePath = config.serviceFile ?? defaultServiceFile();
  const discovered = await discoverService(
    config.serviceFile !== undefined ? { file: config.serviceFile } : {},
  );

  if (discovered !== undefined) {
    const normalizedUrl = normalizeLoopbackUrl(discovered.url);
    const headers =
      Service.headers({
        url: discovered.url,
        ...(discovered.auth !== undefined ? { auth: discovered.auth } : {}),
      }) ?? {};
    const info = await probeServerInfo(normalizedUrl, headers, fetchFn);
    const finalUrl = info !== undefined ? normalizedUrl : discovered.url.replace(/\/+$/, "");
    logger.info("Discovered running OpenCode 2.x background service", {
      url: finalUrl,
      version: info?.version,
    });
    return {
      url: finalUrl,
      headers,
      source: "service.json",
      ...(info?.version !== undefined ? { version: info.version } : {}),
      ...(discovered.auth?.password !== undefined ? { secret: discovered.auth.password } : {}),
    };
  }

  // 2b. Resilient fallback: normalize 0.0.0.0 / [::] before probing service.json
  const fallbackEndpoint = await fallbackReadAndProbeServiceFile(
    serviceFilePath,
    fetchFn,
    readFileFn,
  );
  if (fallbackEndpoint !== undefined) {
    logger.info("Discovered running OpenCode 2.x service via normalized loopback", {
      url: fallbackEndpoint.url,
      version: fallbackEndpoint.version,
    });
    return fallbackEndpoint;
  }

  // 3. Optional auto-start when explicitly enabled
  if (config.autoStart) {
    logger.info("No active OpenCode service found; starting via Service.ensure()");
    const started = await ensureService(
      config.serviceFile !== undefined ? { file: config.serviceFile } : {},
    );
    const normalizedUrl = normalizeLoopbackUrl(started.url);
    const headers = Service.headers(started) ?? {};
    const info = await probeServerInfo(normalizedUrl, headers, fetchFn);
    return {
      url: info !== undefined ? normalizedUrl : started.url.replace(/\/+$/, ""),
      headers,
      source: "auto-started",
      ...(info?.version !== undefined ? { version: info.version } : {}),
      ...(started.auth?.password !== undefined ? { secret: started.auth.password } : {}),
    };
  }

  throw new Error(
    `No running OpenCode 2.x background service was found (checked ${serviceFilePath}). ` +
      `Start OpenCode Desktop or run "opencode service start", set OPENCODE_AUTO_START=true, or configure OPENCODE_BASE_URL.`,
  );
}
