import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";

export const OPENCODE_PANEL_URI = "ui://opencode-bridge/panel.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const PANEL_PLACEHOLDER_MARKER = "<!-- opencode-bridge:placeholder -->";
/** Hard cap for the panel HTML so a corrupt/hostile file cannot exhaust memory. */
export const PANEL_MAX_BYTES = 5 * 1024 * 1024;
/** Hard cap for the sibling integrity manifest. */
export const PANEL_INTEGRITY_MAX_BYTES = 256 * 1024;

const PANEL_INTEGRITY_FILE_NAME = "integrity.json";
const PANEL_HTML_MANIFEST_KEY = "panel.html";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Sibling manifest emitted by the build next to `panel.html`. */
export interface PanelIntegrityManifest {
  readonly schema_version: 1;
  readonly files: Record<string, string>;
}

/** Raised when a bundled panel fails integrity verification. */
export class PanelIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PanelIntegrityError";
  }
}

/** Computes the lowercase SHA-256 hex digest of UTF-8 text or raw bytes. */
export function computeSha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function normalizeSha256Hex(value: string): string | undefined {
  const normalized = value
    .trim()
    .replace(/^sha256:/i, "")
    .replace(/[\s:]/g, "")
    .toLowerCase();
  return SHA256_HEX_PATTERN.test(normalized) ? normalized : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePanelIntegrityManifest(raw: string): PanelIntegrityManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest is not valid JSON.",
    );
  }
  if (!isRecord(value) || value["schema_version"] !== 1 || !isRecord(value["files"])) {
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest is corrupt or uses an unsupported schema version.",
    );
  }

  const files: Record<string, string> = {};
  for (const [name, digest] of Object.entries(value["files"])) {
    if (typeof digest !== "string") {
      throw new PanelIntegrityError(
        "Refusing to serve panel.html: the integrity manifest contains a non-string digest.",
      );
    }
    files[name] = digest;
  }
  return { schema_version: 1, files };
}

async function readPanelIntegrityManifest(
  source: string | URL,
): Promise<PanelIntegrityManifest | undefined> {
  let info;
  try {
    info = await lstat(source);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return undefined;
    }
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest could not be read.",
    );
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > PANEL_INTEGRITY_MAX_BYTES) {
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest is not a safe regular file.",
    );
  }

  let raw: string;
  try {
    raw = await readFile(source, "utf8");
  } catch {
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest could not be read.",
    );
  }
  if (Buffer.byteLength(raw, "utf8") > PANEL_INTEGRITY_MAX_BYTES) {
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest exceeds the size limit.",
    );
  }
  return parsePanelIntegrityManifest(raw);
}

/** Verifies loaded panel HTML against an already parsed integrity manifest. */
export function verifyPanelHtmlIntegrity(html: string, manifest: PanelIntegrityManifest): void {
  const declared = manifest.files[PANEL_HTML_MANIFEST_KEY];
  if (declared === undefined) {
    throw new PanelIntegrityError(
      `Refusing to serve panel.html: integrity manifest is missing required "${PANEL_HTML_MANIFEST_KEY}" digest.`,
    );
  }

  const expected = normalizeSha256Hex(declared);
  if (expected === undefined) {
    throw new PanelIntegrityError(
      "Refusing to serve panel.html: the integrity manifest contains an invalid SHA-256 digest.",
    );
  }
  if (computeSha256Hex(html) !== expected) {
    throw new PanelIntegrityError(
      "Refusing to serve a tampered panel.html: SHA-256 integrity verification failed.",
    );
  }
}

async function assertPanelHtmlIntegrity(source: string | URL, html: string): Promise<void> {
  const manifestSource =
    typeof source === "string"
      ? path.join(path.dirname(source), PANEL_INTEGRITY_FILE_NAME)
      : new URL(`./${PANEL_INTEGRITY_FILE_NAME}`, source);
  const manifest = await readPanelIntegrityManifest(manifestSource);
  if (manifest === undefined) return;
  verifyPanelHtmlIntegrity(html, manifest);
}

function isPanelIntegrityEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env["OPENCODE_VERIFY_PANEL_INTEGRITY"]?.trim().toLowerCase();
  if (raw === undefined || raw.length === 0) return true;
  return !["0", "false", "no", "off"].includes(raw);
}

export interface LoadPanelHtmlOptions {
  /** Explicit integrity override; defaults to OPENCODE_VERIFY_PANEL_INTEGRITY (true when unset). */
  readonly verifyIntegrity?: boolean;
  /** Environment used for the dev override and integrity toggle (defaults to process.env). */
  readonly env?: NodeJS.ProcessEnv;
  /** Packaged panel path override for tests/embedders; integrity still applies. */
  readonly panelPath?: string | URL;
}

const PANEL_UI_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [] as string[],
      resourceDomains: [] as string[],
    },
  },
};

const FALLBACK_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OpenCode Bridge</title>
  </head>
  <body>
    ${PANEL_PLACEHOLDER_MARKER}
    <div id="app">OpenCode Bridge UI bundle not found. Run npm run build.</div>
  </body>
</html>`;

/**
 * Reads a panel HTML file only when it is a regular (non-symlink) file within
 * the size budget. Invalid candidates are ignored so the loader can fall back
 * to the bundled panel or the placeholder document.
 */
async function readSafePanelHtml(source: string | URL): Promise<string | undefined> {
  let info;
  try {
    info = await lstat(source);
  } catch {
    return undefined;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > PANEL_MAX_BYTES) {
    return undefined;
  }

  try {
    const html = await readFile(source, "utf8");
    if (html.trim().length === 0) {
      return undefined;
    }
    // Re-check after decoding to close most of the stat→read TOCTOU window.
    if (Buffer.byteLength(html, "utf8") > PANEL_MAX_BYTES) {
      return undefined;
    }
    return html;
  } catch {
    return undefined;
  }
}

function resolvePanelOverride(rawOverride: string | undefined): string | undefined {
  const trimmed = rawOverride?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  if (path.extname(resolved).toLowerCase() !== ".html") {
    return undefined;
  }
  return resolved;
}

export async function loadPanelHtml(options: LoadPanelHtmlOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const overridePath = resolvePanelOverride(env["OPENCODE_BRIDGE_PANEL_HTML"]);
  const verifyIntegrity = options.verifyIntegrity ?? isPanelIntegrityEnabled(env);
  const candidates: Array<{
    readonly source: string | URL;
    readonly enforceIntegrity: boolean;
  }> = [
    // Developer overrides intentionally bypass the packaged integrity manifest.
    ...(overridePath !== undefined ? [{ source: overridePath, enforceIntegrity: false }] : []),
    {
      source: options.panelPath ?? new URL("./panel.html", import.meta.url),
      enforceIntegrity: true,
    },
  ];

  for (const candidate of candidates) {
    const html = await readSafePanelHtml(candidate.source);
    if (html === undefined) continue;
    if (candidate.enforceIntegrity && verifyIntegrity) {
      await assertPanelHtmlIntegrity(candidate.source, html);
    }
    return html;
  }

  return FALLBACK_HTML;
}

export function registerPanelResource(server: McpServer, options: LoadPanelHtmlOptions = {}): void {
  server.registerResource(
    "opencode_panel",
    OPENCODE_PANEL_URI,
    {
      title: "OpenCode Bridge Panel",
      description:
        "Interactive side-pane and full-page panel for OpenCode 2.x sessions and models.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: PANEL_UI_META,
    },
    async (uri) => {
      const html = await loadPanelHtml(options);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MCP_APP_MIME_TYPE,
            text: html,
            _meta: PANEL_UI_META,
          },
        ],
      };
    },
  );
}
