import { readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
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
  /** Pin/CA-verifying transport reused by downstream OpenCode clients. */
  readonly fetch?: typeof globalThis.fetch;
}

/** Optional TLS verification inputs for pin checks against private/corporate CAs. */
export interface TlsPinVerifyOptions {
  /** Trusted PEM bundle used to build the verification chain. */
  readonly ca?: string;
  /** TLS handshake timeout in milliseconds. */
  readonly timeoutMs?: number;
}

/** Injectable TLS pin verifier used by deterministic discovery tests. */
export type TlsPinVerifier = (
  url: string,
  expectedSha256: string,
  options?: TlsPinVerifyOptions,
) => Promise<void>;

export interface DiscoveryDeps {
  readonly fetchFn?: typeof globalThis.fetch;
  readonly readFileFn?: (path: string) => Promise<string>;
  readonly discoverService?: typeof Service.discover;
  readonly ensureService?: typeof Service.ensure;
  /** Overrides the built-in node:tls certificate pin verification. */
  readonly verifyTlsPin?: TlsPinVerifier;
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

const DEFAULT_TLS_PIN_TIMEOUT_MS = 10_000;
const SHA256_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const PEM_CERTIFICATE_BEGIN = "-----BEGIN CERTIFICATE-----";
const TLS_PIN_CACHE_TTL_MS = 60_000;

/**
 * Reads a PEM bundle referenced by OPENCODE_REMOTE_CA_FILE and rejects files
 * that cannot contain a certificate. The bundle itself is never logged, and
 * read errors are passed through the shared secret redactor.
 */
export async function loadCaPemFile(caFilePath: string): Promise<string> {
  const targetPath = caFilePath.trim();
  if (targetPath.length === 0) {
    throw new Error("OPENCODE_REMOTE_CA_FILE must point to a PEM certificate file.");
  }
  let pem: string;
  try {
    pem = await readFile(targetPath, "utf8");
  } catch (error) {
    throw new Error(
      `Failed to read the OpenCode remote CA file at ${targetPath}: ${redactSecrets(errorMessage(error), [])}`,
    );
  }
  if (!pem.includes(PEM_CERTIFICATE_BEGIN)) {
    throw new Error(
      `The OpenCode remote CA file at ${targetPath} does not contain a PEM certificate (${PEM_CERTIFICATE_BEGIN}).`,
    );
  }
  return pem;
}

function normalizeSha256Fingerprint(value: string): string | undefined {
  const normalized = value.replace(/[\s:]/g, "").toLowerCase();
  return SHA256_FINGERPRINT_PATTERN.test(normalized) ? normalized : undefined;
}

function formatTlsTarget(hostname: string, port: number): string {
  return hostname.includes(":") ? `[${hostname}]:${port}` : `${hostname}:${port}`;
}

/**
 * Connects to an HTTPS endpoint and verifies the peer certificate's SHA-256
 * fingerprint (`fingerprint256`) against the configured pin. When `ca` is
 * supplied, the handshake trusts that PEM bundle (private/corporate roots and
 * self-signed test servers). The socket is always destroyed, and errors never
 * include URL userinfo or credentials.
 */
export async function verifyTlsCertificatePin(
  url: string,
  expectedSha256: string,
  options: TlsPinVerifyOptions = {},
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("TLS certificate pin verification requires a valid https:// URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("TLS certificate pin verification is only supported for https:// URLs.");
  }

  const expected = normalizeSha256Fingerprint(expectedSha256);
  if (expected === undefined) {
    throw new Error(
      "Invalid TLS certificate pin: expected a SHA-256 fingerprint with 64 hexadecimal characters.",
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (hostname.length === 0) {
    throw new Error("TLS certificate pin verification requires a hostname.");
  }
  const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("TLS certificate pin verification requires a valid port.");
  }
  const timeout =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_TLS_PIN_TIMEOUT_MS;
  const target = formatTlsTarget(hostname, port);

  let socket: TLSSocket | undefined;
  try {
    await new Promise<void>((resolvePin, rejectPin) => {
      let settled = false;
      const activeSocket = tlsConnect({
        host: hostname,
        port,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        rejectUnauthorized: true,
        ...(options.ca !== undefined ? { ca: options.ca } : {}),
      });
      socket = activeSocket;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error !== undefined) {
          rejectPin(error);
        } else {
          resolvePin();
        }
      };
      const timer = setTimeout(() => {
        finish(new Error(`timed out after ${timeout}ms`));
      }, timeout);
      timer.unref();

      activeSocket.on("error", (error: Error) => {
        finish(error);
      });
      activeSocket.once("close", () => {
        finish(new Error("connection closed before the TLS handshake completed"));
      });
      activeSocket.once("secureConnect", () => {
        try {
          const certificate = activeSocket.getPeerCertificate(false);
          const actual = normalizeSha256Fingerprint(certificate.fingerprint256 ?? "");
          if (actual === undefined) {
            finish(new Error("server did not present a SHA-256 certificate fingerprint"));
            return;
          }
          if (actual !== expected) {
            finish(new Error("certificate fingerprint mismatch"));
            return;
          }
          finish();
        } catch (error) {
          finish(
            error instanceof Error ? error : new Error("could not read the peer TLS certificate"),
          );
        }
      });
    });
  } catch (error) {
    throw new Error(
      `TLS certificate pin verification failed for ${target}: ${redactSecrets(errorMessage(error), [])}`,
    );
  } finally {
    socket?.destroy();
  }
}

export interface PinnedTlsFetchOptions {
  /** Expected SHA-256 certificate fingerprint. Without it requests pass through unverified. */
  readonly expectedSha256?: string;
  /** Trusted PEM bundle used while verifying the pin (private/corporate CA). */
  readonly ca?: string;
  /** Transport used after verification succeeds. Defaults to `globalThis.fetch`. */
  readonly baseFetch?: typeof globalThis.fetch;
  /** Injectable pin verifier for tests. Defaults to `verifyTlsCertificatePin`. */
  readonly verifyPin?: typeof verifyTlsCertificatePin;
}

function extractFetchUrl(input: Parameters<typeof globalThis.fetch>[0]): URL | undefined {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    return new URL(input.url);
  } catch {
    return undefined;
  }
}

/**
 * Wraps a fetch implementation so every https:// request verifies the
 * configured certificate pin (optionally against a private/corporate CA)
 * before delegating. Successful `host:port` verifications are cached for 60s
 * so polling loops do not open a new TLS socket on every request.
 */
export function createPinnedTlsFetch(options: PinnedTlsFetchOptions = {}): typeof globalThis.fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const verifyPin = options.verifyPin ?? verifyTlsCertificatePin;
  const expectedSha256 = options.expectedSha256;
  const verifyOptions: TlsPinVerifyOptions = {
    ...(options.ca !== undefined ? { ca: options.ca } : {}),
  };
  const verifiedTargets = new Map<string, number>();

  return async (input, init) => {
    if (expectedSha256 !== undefined) {
      const parsed = extractFetchUrl(input);
      if (parsed !== undefined && parsed.protocol === "https:") {
        const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
        const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 443;
        const target = formatTlsTarget(hostname, port);
        const now = Date.now();
        const expiresAt = verifiedTargets.get(target);
        if (expiresAt === undefined || expiresAt <= now) {
          await verifyPin(parsed.toString(), expectedSha256, verifyOptions);
          verifiedTargets.set(target, now + TLS_PIN_CACHE_TTL_MS);
        }
      }
    }
    return baseFetch(input, init);
  };
}

/**
 * Builds the pin-verifying fetch used for an HTTPS probe when a remote TLS pin
 * or private CA bundle is configured. The same instance is attached to the
 * discovered endpoint so downstream clients reuse the verified transport.
 */
async function buildPinnedFetch(
  url: string,
  config: BridgeConfig,
  fetchFn: typeof globalThis.fetch,
  verifyTlsPin: TlsPinVerifier,
): Promise<typeof globalThis.fetch | undefined> {
  if (config.remoteTlsSha256 === undefined && config.remoteCaFile === undefined) {
    return undefined;
  }
  if (new URL(url).protocol !== "https:") return undefined;
  const ca =
    config.remoteCaFile !== undefined ? await loadCaPemFile(config.remoteCaFile) : undefined;
  return createPinnedTlsFetch({
    ...(config.remoteTlsSha256 !== undefined ? { expectedSha256: config.remoteTlsSha256 } : {}),
    ...(ca !== undefined ? { ca } : {}),
    baseFetch: fetchFn,
    verifyPin: verifyTlsPin,
  });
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

/**
 * Enforces the configured certificate pin for remote HTTPS endpoints before
 * any Authorization header is built or sent. Loopback endpoints are exempt
 * because OPENCODE_REMOTE_TLS_SHA256 targets remote daemons.
 */
async function enforceTlsPin(
  url: string,
  config: BridgeConfig,
  verifyTlsPin: TlsPinVerifier,
): Promise<void> {
  const expected = config.remoteTlsSha256;
  if (expected === undefined) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" || isLoopbackHostname(parsed.hostname)) return;
  const ca =
    config.remoteCaFile !== undefined ? await loadCaPemFile(config.remoteCaFile) : undefined;
  await verifyTlsPin(url, expected, ca !== undefined ? { ca } : {});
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
    const response = await fetchFn(buildInfoUrl(url), { headers, signal, redirect: "error" });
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
  verifyTlsPin: TlsPinVerifier,
): Promise<DiscoveredEndpoint | undefined> {
  let raw: string;
  try {
    raw = await readFileFn(serviceFilePath);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_SERVICE_FILE_BYTES) return undefined;

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
    return undefined;
  }
  const parsed = rawParsed as RawServiceRegistration;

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
  const pinnedFetch = await buildPinnedFetch(url, config, fetchFn, verifyTlsPin);
  await enforceTlsPin(url, config, verifyTlsPin);
  const username = prepared.username ?? config.username;
  const servicePassword =
    typeof parsed.password === "string" && parsed.password.length > 0 ? parsed.password : undefined;
  const password = prepared.password ?? servicePassword;
  const headers = buildBasicAuthHeaders(username, password);
  const info = await probeServerInfo(url, headers, pinnedFetch ?? fetchFn);
  if (!info) return undefined;
  if (typeof parsed.pid === "number" && info.pid !== undefined && info.pid !== parsed.pid) {
    return undefined;
  }

  return {
    url,
    headers,
    source: "service.json",
    ...(pinnedFetch !== undefined ? { fetch: pinnedFetch } : {}),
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
  const verifyTlsPin = deps.verifyTlsPin ?? verifyTlsCertificatePin;

  // 1. Explicit environment override(s) with optional multi-daemon failover
  const envCandidates: Array<{ readonly url: string; readonly context: string }> = [
    ...(config.baseUrl !== undefined
      ? [{ url: config.baseUrl, context: "OPENCODE_BASE_URL" }]
      : []),
    ...(config.remoteDaemons ?? []).map((url) => ({ url, context: "OPENCODE_REMOTE_URLS" })),
  ];
  if (envCandidates.length > 0) {
    const attempted: Array<{ readonly url: string; readonly reason: string }> = [];
    const seen = new Set<string>();

    for (const candidate of envCandidates) {
      const prepared = prepareUrl(candidate.url, candidate.context, config.allowRemote);
      const url = withoutTrailingSlash(prepared.url);
      if (seen.has(url)) continue;
      seen.add(url);

      const username = prepared.username ?? config.username;
      const password = config.password ?? prepared.password;
      try {
        const pinnedFetch = await buildPinnedFetch(url, config, fetchFn, verifyTlsPin);
        // Verify the pin BEFORE Authorization headers exist or reach the wire.
        await enforceTlsPin(url, config, verifyTlsPin);
        const headers = buildBasicAuthHeaders(username, password);
        const info = await probeServerInfo(url, headers, pinnedFetch ?? fetchFn);
        if (!info) {
          attempted.push({ url, reason: "no /api/info response" });
          logger.warn("OpenCode endpoint candidate did not answer /api/info", { url });
          continue;
        }
        logger.info("Connected to OpenCode via OPENCODE_BASE_URL", {
          url,
          version: info.version,
        });
        return {
          url,
          headers,
          source: "env",
          ...(pinnedFetch !== undefined ? { fetch: pinnedFetch } : {}),
          ...(info.version !== undefined ? { version: info.version } : {}),
          ...(password !== undefined && password.length > 0 ? { secret: password } : {}),
        };
      } catch (error) {
        const reason = redactSecrets(errorMessage(error), [config.password, password]);
        attempted.push({ url, reason });
        logger.warn("OpenCode endpoint candidate failed; trying the next configured URL", {
          url,
          error: reason,
        });
      }
    }

    if (seen.size === 1) {
      const failed = attempted[0];
      const failedUrl = failed?.url ?? envCandidates[0]?.url ?? "the configured URL";
      const failedReason = failed !== undefined ? `: ${failed.reason}` : "";
      throw new Error(
        `Could not reach OpenCode server at ${failedUrl} (configured via ${envCandidates[0]?.context ?? "OPENCODE_BASE_URL"})${failedReason}. Verify the server is running and credentials are valid.`,
      );
    }
    const details =
      attempted.length > 0
        ? attempted.map((entry) => `${entry.url} (${entry.reason})`).join("; ")
        : "no eligible candidate URL was found";
    throw new Error(
      `Could not reach any configured OpenCode server. Tried: ${details}. Verify the servers are running and credentials are valid.`,
    );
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
    const pinnedFetch = await buildPinnedFetch(url, config, fetchFn, verifyTlsPin);
    await enforceTlsPin(url, config, verifyTlsPin);
    const username = discovered.auth?.username ?? prepared.username ?? config.username;
    const password = discovered.auth?.password ?? prepared.password;
    const headers = buildBasicAuthHeaders(username, password);
    const info = await probeServerInfo(url, headers, pinnedFetch ?? fetchFn);
    if (info !== undefined) {
      logger.info("Discovered running OpenCode 2.x background service", {
        url,
        version: info.version,
      });
      return {
        url,
        headers,
        source: "service.json",
        ...(pinnedFetch !== undefined ? { fetch: pinnedFetch } : {}),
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
      verifyTlsPin,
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
    const pinnedFetch = await buildPinnedFetch(url, config, fetchFn, verifyTlsPin);
    await enforceTlsPin(url, config, verifyTlsPin);
    const username = started.auth?.username ?? prepared.username ?? config.username;
    const password = started.auth?.password ?? prepared.password;
    const headers = buildBasicAuthHeaders(username, password);
    const info = await probeServerInfo(url, headers, pinnedFetch ?? fetchFn);
    return {
      url,
      headers,
      source: "auto-started",
      ...(pinnedFetch !== undefined ? { fetch: pinnedFetch } : {}),
      ...(info?.version !== undefined ? { version: info.version } : {}),
      ...(password !== undefined && password.length > 0 ? { secret: password } : {}),
    };
  }

  throw new Error(
    `No running OpenCode 2.x background service was found (checked ${serviceFilePath}). ` +
      `Start OpenCode Desktop or run "opencode service start", set OPENCODE_AUTO_START=true, or configure OPENCODE_BASE_URL.`,
  );
}
