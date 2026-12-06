import { OpenCode, type OpenCodeClient } from "@opencode/client";
import type { BridgeConfig } from "../config.js";
import {
  type DiscoveredEndpoint,
  type DiscoveryDeps,
  discoverOpenCodeEndpoint,
} from "../discovery.js";
import type { Logger } from "../logger.js";

/**
 * Endpoint discovery + client lifetime owner.
 *
 * Responsibilities:
 * - Zero-config endpoint discovery through `discoverOpenCodeEndpoint`.
 * - Single-flight client establishment: N concurrent callers that hit a
 *   restarted daemon share one in-flight discovery instead of stampeding it.
 * - Generation-tagged clients so a stale operation can never invalidate or
 *   close a freshly established client created by a newer discovery.
 * - Clean `knownSecrets` bookkeeping for redaction.
 */

export const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
]);

export const MAX_CONNECTION_CAUSE_DEPTH = 4;

/**
 * Message fallback for errors without any structured `code`. It is used only
 * when the cause chain carries no `code` at all, so a 4xx/5xx with an explicit
 * code is never mistaken for a transport failure.
 */
const CONNECTION_MESSAGE_PATTERN =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_|fetch failed|socket hang up|connection refused|connection reset|network is unreachable/i;

function readCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { readonly code?: unknown }).code;
  return typeof code === "string" && code.trim().length > 0 ? code.trim().toUpperCase() : undefined;
}

function readCause(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as { readonly cause?: unknown }).cause;
}

function readAggregateErrors(value: unknown): readonly unknown[] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const errors = (value as { readonly errors?: unknown }).errors;
  return Array.isArray(errors) ? (errors as readonly unknown[]) : undefined;
}

function readMessage(value: unknown): string | undefined {
  if (value instanceof Error) return value.message;
  return typeof value === "string" ? value : undefined;
}

export interface IsConnectionErrorOptions {
  /** Maximum nested `cause` hops to inspect. Defaults to 4. */
  readonly maxCauseDepth?: number;
}

/**
 * Structured connection-error classifier: walks `error.cause` chains (and
 * `AggregateError.errors` on Node 20+ dual-stack connect failures) matching
 * `error.code` / `cause.code` against known transport failures.
 * Falls back to conservative message checks only when no `code` exists.
 */
export function isConnectionError(error: unknown, options: IsConnectionErrorOptions = {}): boolean {
  const maxDepth = Math.max(0, Math.floor(options.maxCauseDepth ?? MAX_CONNECTION_CAUSE_DEPTH));
  const messages: string[] = [];
  let sawCode = false;
  let current: unknown = error;

  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (current === undefined || current === null) break;
    const code = readCode(current);
    if (code !== undefined) {
      sawCode = true;
      if (CONNECTION_ERROR_CODES.has(code)) return true;
    }
    const aggregate = readAggregateErrors(current);
    if (aggregate !== undefined && depth < maxDepth) {
      for (const nested of aggregate) {
        if (isConnectionError(nested, { maxCauseDepth: maxDepth - depth - 1 })) {
          return true;
        }
      }
    }
    const message = readMessage(current);
    if (message !== undefined) messages.push(message);
    current = readCause(current);
  }

  if (sawCode) return false;
  return messages.length > 0 && CONNECTION_MESSAGE_PATTERN.test(messages.join(" "));
}

export type DiscoverEndpointFn = (
  config: BridgeConfig,
  logger: Logger,
  deps?: DiscoveryDeps,
) => Promise<DiscoveredEndpoint>;

export interface DiscoveryManagerOptions {
  readonly config: BridgeConfig;
  readonly logger: Logger;
  /** Pre-built client (tests / embedded usage). Assigned generation 1. */
  readonly client?: OpenCodeClient;
  readonly discoverEndpoint?: DiscoverEndpointFn;
  readonly discoveryDeps?: DiscoveryDeps;
  readonly createClient?: (endpoint: DiscoveredEndpoint) => OpenCodeClient;
  /**
   * Invoked whenever a *discovered* client replaces the current one (not for
   * the injected initial client). Used to invalidate per-client caches.
   */
  readonly onClientEstablished?: (client: OpenCodeClient) => void;
}

interface InFlightDiscovery {
  readonly epoch: number;
  readonly promise: Promise<OpenCodeClient>;
}

function defaultCreateClient(endpoint: DiscoveredEndpoint): OpenCodeClient {
  return OpenCode.make({
    baseUrl: endpoint.url,
    headers: endpoint.headers,
    ...(endpoint.fetch !== undefined ? { fetch: endpoint.fetch } : {}),
  });
}

export class DiscoveryManager {
  readonly #config: BridgeConfig;
  readonly #logger: Logger;
  readonly #discoverEndpoint: DiscoverEndpointFn;
  readonly #discoveryDeps: DiscoveryDeps;
  readonly #createClient: (endpoint: DiscoveredEndpoint) => OpenCodeClient;
  readonly #onClientEstablished: ((client: OpenCodeClient) => void) | undefined;
  readonly #knownSecrets = new Set<string>();
  readonly #clientGenerations = new WeakMap<OpenCodeClient, number>();

  #endpoint: DiscoveredEndpoint | undefined;
  #client: OpenCodeClient | undefined;
  #generation = 0;
  #epoch = 0;
  #activeOperations = 0;
  #inFlight: InFlightDiscovery | undefined;

  constructor(options: DiscoveryManagerOptions) {
    this.#config = options.config;
    this.#logger = options.logger;
    this.#discoverEndpoint = options.discoverEndpoint ?? discoverOpenCodeEndpoint;
    this.#discoveryDeps = options.discoveryDeps ?? {};
    this.#createClient = options.createClient ?? defaultCreateClient;
    this.#onClientEstablished = options.onClientEstablished;

    if (options.config.password) {
      this.#knownSecrets.add(options.config.password);
    }
    if (options.client !== undefined) {
      this.#client = options.client;
      this.#publishGeneration(options.client);
    }
  }

  get client(): OpenCodeClient | undefined {
    return this.#client;
  }

  get endpoint(): DiscoveredEndpoint | undefined {
    return this.#endpoint;
  }

  /** Generation of the currently published client (0 while disconnected). */
  get generation(): number {
    return this.#generation;
  }

  /** Number of operations currently between `beginOperation`/`endOperation`. */
  get activeOperations(): number {
    return this.#activeOperations;
  }

  getActiveSecrets(): readonly (string | undefined)[] {
    return [...this.#knownSecrets];
  }

  /** Generation that established `client`, or `undefined` for foreign clients. */
  generationOf(client: OpenCodeClient): number | undefined {
    return this.#clientGenerations.get(client);
  }

  beginOperation(): void {
    this.#activeOperations += 1;
  }

  endOperation(): void {
    this.#activeOperations = Math.max(0, this.#activeOperations - 1);
  }

  /**
   * Returns the current client, discovering one when needed. Callers that ask
   * for a forced rediscovery while another discovery is already in flight join
   * that discovery instead of starting a competing one.
   */
  async ensureClient(forceRediscover = false): Promise<OpenCodeClient> {
    const pending = this.#inFlight;
    if (pending !== undefined && pending.epoch === this.#epoch) {
      return pending.promise;
    }
    if (!forceRediscover && this.#client !== undefined) {
      return this.#client;
    }

    const discovery = this.#startDiscovery();
    this.#inFlight = discovery;
    try {
      return await discovery.promise;
    } finally {
      if (this.#inFlight === discovery) {
        this.#inFlight = undefined;
      }
    }
  }

  /**
   * Drops the current client when its generation still matches the caller's
   * observation. A stale caller (e.g. an operation that began before a daemon
   * restart) gets `false` and must reuse the newer client instead of tearing
   * it down.
   */
  invalidate(observedGeneration?: number): boolean {
    if (observedGeneration !== undefined && observedGeneration !== this.#generation) {
      return false;
    }
    const wasConnected = this.#client !== undefined;
    this.#client = undefined;
    this.#endpoint = undefined;
    // Only a still-connected client needs to cancel an in-flight discovery.
    // When we are already disconnected, a concurrent caller's rediscovery is
    // the freshest attempt and must be joined, not restarted.
    if (wasConnected) {
      this.#epoch += 1;
    }
    return true;
  }

  /** Explicit teardown. A subsequent `ensureClient` rediscovers from scratch. */
  close(): void {
    this.#client = undefined;
    this.#endpoint = undefined;
    this.#epoch += 1;
  }

  #publishGeneration(client: OpenCodeClient): number {
    this.#generation += 1;
    this.#clientGenerations.set(client, this.#generation);
    return this.#generation;
  }

  #startDiscovery(): InFlightDiscovery {
    const epoch = this.#epoch;
    const promise = (async (): Promise<OpenCodeClient> => {
      const discovered = await this.#discoverEndpoint(
        this.#config,
        this.#logger,
        this.#discoveryDeps,
      );
      if (discovered.secret !== undefined && discovered.secret.length > 0) {
        this.#knownSecrets.add(discovered.secret);
      }
      if (epoch !== this.#epoch) {
        // State was torn down while we were probing. Never publish a client the
        // caller already discarded; retry against the current state instead.
        return await this.ensureClient(true);
      }

      const client = this.#createClient(discovered);
      this.#endpoint = discovered;
      this.#client = client;
      this.#publishGeneration(client);
      this.#onClientEstablished?.(client);
      return client;
    })();

    return { epoch, promise };
  }
}
