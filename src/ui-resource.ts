import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";

export const OPENCODE_PANEL_URI = "ui://opencode-bridge/panel.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const PANEL_PLACEHOLDER_MARKER = "<!-- opencode-bridge:placeholder -->";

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

export async function loadPanelHtml(): Promise<string> {
  const overridePath = process.env["OPENCODE_BRIDGE_PANEL_HTML"];
  const candidates: Array<string | URL> = [
    ...(overridePath && overridePath.trim().length > 0 ? [overridePath.trim()] : []),
    new URL("./panel.html", import.meta.url),
  ];

  for (const candidate of candidates) {
    try {
      const html = await readFile(candidate, "utf8");
      if (html.trim().length > 0) {
        return html;
      }
    } catch {
      // Try next candidate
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
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async (uri) => {
      const html = await loadPanelHtml();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MCP_APP_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );
}
