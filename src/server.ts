import { McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "./logger.js";
import type { BridgeBackend } from "./opencode-client.js";
import { registerBridgeTools } from "./tools/index.js";
import { registerPanelResource } from "./ui-resource.js";

declare const __BRIDGE_VERSION__: string | undefined;

export const SERVER_NAME = "opencode-bridge";
export const SERVER_VERSION = typeof __BRIDGE_VERSION__ === "string" ? __BRIDGE_VERSION__ : "0.6.0";

export interface CreateBridgeServerOptions {
  readonly backend: BridgeBackend;
  readonly logger: Logger;
}

export function createBridgeServer(options: CreateBridgeServerOptions): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions:
        "Bridge to a local OpenCode 2.x daemon. Always pass an explicit session_id (ses_...) to opencode_prompt and reuse the same session_id across multi-turn tasks.",
    },
  );

  registerPanelResource(server);
  registerBridgeTools(server, {
    backend: options.backend,
    logger: options.logger,
  });

  return server;
}
