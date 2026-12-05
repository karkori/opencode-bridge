import { readFile, stat } from "node:fs/promises";
import { Service, fallback as defaultServiceFile } from "@opencode/client/service";
import type { BridgeConfig } from "./config.js";
import type { Logger } from "./logger.js";
import { redactSecrets } from "./secrets.js";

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
export const MAX_SERVICE_FILE_BYTES = 1024 * 1024;
export const MAX_INFO_BODY_BYTES = 256 * 1024;

/** Policy violation that must never be softened into a stale-registration fallback. */
class RemotePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemotePolicyError";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

function decodeUrlComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare === "0.0.0.0" || bare === "::" || bare === "::1") {
    return true;
  }
  if (bare === "::ffff:127.0.0.1" || bare === "::ffff:7f00:1") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(bare);
}

export function normalizeLoopbackUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  // URL-embedded credentials must never survive into logs, errors or headers.
  parsed.username = "";
  parsed.password = "";

  const bare = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (bare === "0.0.0.0") {
    parsed.hostname = "127.0.0.1";
  } else if (bare === "::") {
    parsed.hostname = "[::1]";
  } else if (bare === "::ffff:127.0.0.1" || bare === "::ffff:7f00:1") {
    parsed.hostname = "127.0.0.1";
  }
  return parsed.toString().replace(/\/+$/, "");
}

function assertUrlAllowed(url: URL, allowRemote: boolean, context: string): void {
  if (isLoopbackHostname(url.hostname)) return;
  const shown = `${url.protocol}//${url.host}`;
  if (!allowRemote) {
    throw new RemotePolicyError(
      `${context} points to non-loopback host "${shown}". ` +
        `OpenCode is normally local-only; set OPENCODE_ALLOW_REMOTE=true only when you intentionally expose it over the network.`,
    );
  }
  if (url.protocol !== "https:") {
    throw new RemotePolicyError(
      `${context} points to remote host "${shown}" over plaintext HTTP. ` +
        `OPENCODE_ALLOW_REMOTE=true requires https:// for non-loopback hosts.`,
    );
  }
}

interface PreparedUrl {
  readonly url: URL;
  readonly username?: string;
  readonly password?: string;
}

function prepareUrl(rawUrl: string, context: string, allowRemote: boolean): PreparedUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${context} must be a valid http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${context} must use http:// or https://.`);
  }

  const username = parsed.username.length > 0 ? decodeUrlComponent(parsed.username) : undefined;
  const password = parsed.password.length > 0 ? decodeUrlComponent(parsed.password) : undefined;

  // Strip userinfo before the URL ever reaches a log line or error message.
  parsed.username = "";
  parsed.password = "";

  const normalized = new URL(normalizeLoopbackUrl(parsed.toString()));
  assertUrlAllowed(normalized, allowRemote, context);
  return {
    url: normalized,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

function withoutTrailingSlash(url: URL): string {
  return url.toString().replace(/\/+$/, "");
}

export function buildBasicAuthHeaders(
  username: string,
  password: string | undefined,
): Record<string, string> {
  if (!password) return {};
  const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
  return { authorization: `Basic ${encoded}` };
}

function buildInfoUrl(baseUrl: string): URL {
  const parsed = new URL(baseUrl);
  parsed.search = "";
  parsed.hash = "";
  // Preserve any path prefix (e.g. https://host/prefix/api/info).
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/api/info`;
  return parsed;
}

async function readResponseTextCapped(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  }

  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") > maxBytes ? undefined : text;
  }

  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!chunk.value) continue;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } catch {
    return undefined;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Stream already cancelled/released.
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function probeServerInfo(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
): Promise<ServerInfoResponse | undefined> {
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  try {
    const response = await fetchFn(buildInfoUrl(url), { headers, signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await readResponseTextCapped(response, MAX_INFO_BODY_BYTES);
    if (text === undefined) return undefined;
    const body: unknown = JSON.parse(text);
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
  config: BridgeConfig,
  fetchFn: typeof globalThis.fetch,
  readFileFn: (path: string) => Promise<string>,
): Promise<DiscoveredEndpoint | undefined> {
  let raw: string;
  try {
    raw = await readFileFn(serviceFilePath);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_SERVICE_FILE_BYTES) return undefined;

  let parsed: RawServiceRegistration;
  try {
    parsed = JSON.parse(raw) as RawServiceRegistration;
  } catch {
    return undefined;
  }

  if (typeof parsed.url !== "string" || parsed.url.length === 0) {
    return undefined;
  }

  let prepared: PreparedUrl;
  try {
    prepared = prepareUrl(parsed.url, "OpenCode service.json url", config.allowRemote);
  } catch (error) {
    if (error instanceof RemotePolicyError) throw error;
    return undefined;
  }

  const url = withoutTrailingSlash(prepared.url);
  const username = prepared.username ?? config.username;
  const password = prepared.password ?? parsed.password;
  const headers = buildBasicAuthHeaders(username, password);
  const info = await probeServerInfo(url, headers, fetchFn);
  if (!info) return undefined;
  if (typeof parsed.pid === "number" && info.pid !== undefined && info.pid !== parsed.pid) {
    return undefined;
  }

  return {
    url,
    headers,
    source: "service.json",
    ...(info.version !== undefined ? { version: info.version } : {}),
    ...(password !== undefined && password.length > 0 ? { secret: password } : {}),
  };
}

export async function discoverOpenCodeEndpoint(
  config: BridgeConfig,
  logger: Logger,
  deps: DiscoveryDeps = {},
): Promise<DiscoveredEndpoint> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const readFileFn =
    deps.readFileFn ??
    (async (filePath: string) => {
      const info = await stat(filePath);
      if (info.size > MAX_SERVICE_FILE_BYTES) {
        throw new Error("service.json exceeds the maximum allowed size");
      }
      return readFile(filePath, "utf8");
    });
  const discoverService = deps.discoverService ?? Service.discover;
  const ensureService = deps.ensureService ?? Service.ensure;

  // 1. Explicit environment override
  if (config.baseUrl !== undefined) {
    const prepared = prepareUrl(config.baseUrl, "OPENCODE_BASE_URL", config.allowRemote);
    const url = withoutTrailingSlash(prepared.url);
    const username = prepared.username ?? config.username;
    const password = config.password ?? prepared.password;
    const headers = buildBasicAuthHeaders(username, password);
    const info = await probeServerInfo(url, headers, fetchFn);
    if (!info) {
      throw new Error(
        `Could not reach OpenCode server at ${url} (configured via OPENCODE_BASE_URL). Verify the server is running and credentials are valid.`,
      );
    }
    logger.info("Connected to OpenCode via OPENCODE_BASE_URL", {
      url,
      version: info.version,
    });
    return {
      url,
      headers,
      source: "env",
      ...(info.version !== undefined ? { version: info.version } : {}),
      ...(password !== undefined && password.length > 0 ? { secret: password } : {}),
    };
  }

  // 2. Official @opencode/client/service discovery (without pinning an exact version)
  const serviceFilePath = config.serviceFile ?? defaultServiceFile();
  let discovered: Awaited<ReturnType<typeof Service.discover>>;
  try {
    discovered = await discoverService(
      config.serviceFile !== undefined ? { file: config.serviceFile } : {},
    );
  } catch (error) {
    throw new Error(
      `Failed to discover the local OpenCode 2.x service: ${redactSecrets(errorMessage(error), [config.password])}`,
    );
  }

  let registrationWasPresent = false;
  if (discovered !== undefined) {
    registrationWasPresent = true;
    const prepared = prepareUrl(discovered.url, "OpenCode service.json url", config.allowRemote);
    const url = withoutTrailingSlash(prepared.url);
    const username = discovered.auth?.username ?? prepared.username ?? config.username;
    const password = discovered.auth?.password ?? prepared.password;
    const headers = buildBasicAuthHeaders(username, password);
    const info = await probeServerInfo(url, headers, fetchFn);
    if (info !== undefined) {
      logger.info("Discovered running OpenCode 2.x background service", {
        url,
        version: info.version,
      });
      return {
        url,
        headers,
        source: "service.json",
        ...(info.version !== undefined ? { version: info.version } : {}),
        ...(password !== undefined && password.length > 0 ? { secret: password } : {}),
      };
    }
    // A crashed daemon leaves service.json behind. Never report it as running;
    // fall through to auto-start or a clean actionable error instead.
    logger.warn("Ignoring stale OpenCode service registration; /api/info probe failed", { url });
  }

  // 2b. Resilient fallback: normalize 0.0.0.0 / [::] before probing service.json
  if (!registrationWasPresent) {
    const fallbackEndpoint = await fallbackReadAndProbeServiceFile(
      serviceFilePath,
      config,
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
  }

  // 3. Optional auto-start when explicitly enabled
  if (config.autoStart) {
    logger.info("No active OpenCode service found; starting via Service.ensure()");
    let started: Awaited<ReturnType<typeof Service.ensure>>;
    try {
      started = await ensureService(
        config.serviceFile !== undefined ? { file: config.serviceFile } : {},
      );
    } catch (error) {
      throw new Error(
        `Failed to start the OpenCode 2.x background service: ${redactSecrets(errorMessage(error), [
          config.password,
          discovered?.auth?.password,
        ])}`,
      );
    }
    const prepared = prepareUrl(
      started.url,
      "Auto-started OpenCode service url",
      config.allowRemote,
    );
    const url = withoutTrailingSlash(prepared.url);
    const username = started.auth?.username ?? prepared.username ?? config.username;
    const password = started.auth?.password ?? prepared.password;
    const headers = buildBasicAuthHeaders(username, password);
    const info = await probeServerInfo(url, headers, fetchFn);
    return {
      url,
      headers,
      source: "auto-started",
      ...(info?.version !== undefined ? { version: info.version } : {}),
      ...(password !== undefined && password.length > 0 ? { secret: password } : {}),
    };
  }

  throw new Error(
    `No running OpenCode 2.x background service was found (checked ${serviceFilePath}). ` +
      `Start OpenCode Desktop or run "opencode service start", set OPENCODE_AUTO_START=true, or configure OPENCODE_BASE_URL.`,
  );
}
