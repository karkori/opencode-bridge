import { McpServer } from "@modelcontextprotocol/server";
import type { DoctorReport } from "./doctor.js";
import type { Logger } from "./logger.js";
import type { BridgeBackend } from "./opencode-client.js";
import type { LocalTelemetryStore } from "./telemetry.js";
import { registerBridgeTools } from "./tools/index.js";
import { registerPanelResource } from "./ui-resource.js";

declare const __BRIDGE_VERSION__: string | undefined;

export const SERVER_NAME = "opencode-bridge";
export const SERVER_VERSION = typeof __BRIDGE_VERSION__ === "string" ? __BRIDGE_VERSION__ : "1.0.0";

export interface CreateBridgeServerOptions {
  readonly backend: BridgeBackend;
  readonly logger: Logger;
  /** Opt-in local telemetry; omitted/disabled keeps tool calls inert. */
  readonly telemetry?: LocalTelemetryStore;
  /** Injected Doctor runner used by the app-only `health` session action. */
  readonly runDiagnostics?: () => Promise<DoctorReport>;
  /** Verifies the bundled panel.html against dist/integrity.json (default: env). */
  readonly verifyPanelIntegrity?: boolean;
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

  registerPanelResource(
    server,
    options.verifyPanelIntegrity !== undefined
      ? { verifyIntegrity: options.verifyPanelIntegrity }
      : {},
  );
  registerBridgeTools(server, {
    backend: options.backend,
    logger: options.logger,
    ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
    ...(options.runDiagnostics !== undefined ? { runDiagnostics: options.runDiagnostics } : {}),
  });

  return server;
}
