import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";

export const OPENCODE_PANEL_URI = "ui://opencode-bridge/panel.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const PANEL_PLACEHOLDER_MARKER = "<!-- opencode-bridge:placeholder -->";
/** Hard cap for the panel HTML so a corrupt/hostile file cannot exhaust memory. */
export const PANEL_MAX_BYTES = 5 * 1024 * 1024;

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

export async function loadPanelHtml(): Promise<string> {
  const overridePath = resolvePanelOverride(process.env["OPENCODE_BRIDGE_PANEL_HTML"]);
  const candidates: Array<string | URL> = [
    ...(overridePath !== undefined ? [overridePath] : []),
    new URL("./panel.html", import.meta.url),
  ];

  for (const candidate of candidates) {
    const html = await readSafePanelHtml(candidate);
    if (html !== undefined) {
      return html;
    }
  }

  return FALLBACK_HTML;
}

export function registerPanelResource(server: McpServer): void {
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
      const html = await loadPanelHtml();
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
