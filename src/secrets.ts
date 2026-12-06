/**
 * Unified secret registry and redaction used by config, discovery, logger,
 * formatters, timeline and the headless permission waiter.
 *
 * The redactor deliberately combines two layers:
 *  1. Explicitly registered secrets (including short, JSON-escaped and
 *     URL-encoded variants).
 *  2. Well-known credential shapes found in provider errors and diffs.
 */

const REDACTED = "[REDACTED]";
const MIN_EXPLICIT_SECRET_LENGTH = 3;

function isUsableSecret(secret: string): boolean {
  return secret.length >= MIN_EXPLICIT_SECRET_LENGTH && secret.trim().length > 0;
}

function jsonEscape(value: string): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized.length >= 2 ? serialized.slice(1, -1) : value;
  } catch {
    return value;
  }
}

function encodedVariants(value: string): string[] {
  const variants = new Set<string>();
  try {
    const encoded = encodeURIComponent(value);
    if (encoded !== value) variants.add(encoded);
  } catch {
    // Lone surrogates cannot be percent-encoded; the raw variant still applies.
  }
  try {
    const formEncoded = new URLSearchParams({ value }).toString().slice("value=".length);
    if (formEncoded !== value && formEncoded !== encodeURIComponent(value)) {
      variants.add(formEncoded);
    }
  } catch {
    // Best-effort only.
  }
  return [...variants];
}

function explicitSecretVariants(secrets: readonly (string | undefined)[]): string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== "string" || !isUsableSecret(secret)) continue;
    unique.add(secret);
    const escaped = jsonEscape(secret);
    if (escaped.length >= MIN_EXPLICIT_SECRET_LENGTH) unique.add(escaped);
    for (const variant of encodedVariants(secret)) {
      if (variant.length >= MIN_EXPLICIT_SECRET_LENGTH) unique.add(variant);
    }
  }
  // Replace longer secrets first so a shorter overlapping secret cannot leave
  // a partially visible prefix behind.
  return [...unique].sort((a, b) => b.length - a.length);
}

const SENSITIVE_KEY_VALUE_PATTERN =
  /("?(?:password|passwd|authorization|access_token|refresh_token|client_secret|private_key|secret|api_key|api-key|apikey|x-api-key|set-cookie|cookie|token)"?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^",\s;}]+)/gi;

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/g,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/g,
];

/**
 * Persistent set of secrets known to the bridge. Registration is idempotent
 * and preserves insertion order in {@link list}.
 */
export class SecretRegistry {
  private readonly secrets: string[] = [];
  private readonly seen = new Set<string>();

  register(secret: string | undefined | null): this {
    if (typeof secret !== "string" || !isUsableSecret(secret)) return this;
    if (this.seen.has(secret)) return this;
    this.seen.add(secret);
    this.secrets.push(secret);
    return this;
  }

  registerMany(secrets: readonly (string | undefined | null)[] | undefined | null): this {
    if (!secrets) return this;
    for (const secret of secrets) this.register(secret);
    return this;
  }

  list(): readonly string[] {
    return [...this.secrets];
  }

  redact(input: string): string {
    return redactSecrets(input, this.secrets);
  }
}

/**
 * Redacts explicitly registered secrets, URL userinfo, authentication headers
 * and common provider token shapes without corrupting ordinary paths, code or
 * `ses_...` session identifiers.
 */
export function redactSecrets(
  input: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  if (typeof input !== "string" || input.length === 0) return input;

  let result = input;

  for (const secret of explicitSecretVariants(secrets)) {
    result = result.split(secret).join(REDACTED);
  }

  // http(s)://user:password@host -> http(s)://[REDACTED]@host
  result = result.replace(/\b(https?:\/\/)[^\s/?#@]+@/gi, `$1${REDACTED}@`);

  // Authorization: Basic|Bearer <token>
  result = result.replace(
    /(\bAuthorization\s*:\s*(?:Basic|Bearer)\s+)[^\s'",}]+/gi,
    `$1${REDACTED}`,
  );

  // Header-style API keys and cookies. set-cookie is handled first because it
  // contains the word "cookie".
  result = result.replace(/(\bset-cookie\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`);
  result = result.replace(/(\bcookie\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`);
  result = result.replace(/(\bx-api-key\s*[:=]\s*)[^\s,;"'}]+/gi, `$1${REDACTED}`);

  // JSON / code key-value pairs such as "password":"...", token=...
  result = result.replace(
    SENSITIVE_KEY_VALUE_PATTERN,
    (_match: string, prefix: string, value: string) => {
      const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
      return `${prefix}${quote}${REDACTED}${quote}`;
    },
  );

  for (const pattern of SECRET_TOKEN_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }

  return result;
}

const DEFAULT_REDACT_OBJECT_MAX_DEPTH = 32;
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Recursively redacts all string leaves of a plain JSON-compatible value
 * BEFORE `JSON.stringify`, preventing line-oriented header regexes (such as
 * `cookie:` / `set-cookie:`) from corrupting serialized JSON output.
 */
export function redactObjectStrings<T>(
  value: T,
  secrets: readonly (string | undefined)[] = [],
  maxDepth = DEFAULT_REDACT_OBJECT_MAX_DEPTH,
): T {
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") {
      return redactSecrets(node, secrets);
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (depth >= maxDepth) {
      return "[REDACTED_DEPTH_LIMIT]";
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      out[key] = walk(item, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as T;
}
