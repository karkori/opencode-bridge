import type { McpServer } from "@modelcontextprotocol/server";
import { registerAbortTool } from "./abort.js";
import { registerCreateSessionTool } from "./create-session.js";
import { registerForkSessionTool } from "./fork-session.js";
import type { ToolDeps } from "./helpers.js";
import { registerListModelsTool } from "./list-models.js";
import { registerListSessionsTool } from "./list-sessions.js";
import { registerManageSessionTool } from "./manage-session.js";
import { registerPromptTool } from "./prompt.js";
import { registerSessionStatusTool } from "./session-status.js";
import { registerSessionTimelineTool } from "./session-timeline.js";
import { registerSetDefaultsTool } from "./set-defaults.js";
import { registerSummarizeSessionTool } from "./summarize-session.js";

export function registerBridgeTools(server: McpServer, deps: ToolDeps): void {
  registerListModelsTool(server, deps);
  registerListSessionsTool(server, deps);
  registerCreateSessionTool(server, deps);
  registerPromptTool(server, deps);
  registerSessionStatusTool(server, deps);
  registerForkSessionTool(server, deps);
  registerAbortTool(server, deps);
  // App-only tools (hidden from the model via visibility: ["app"])
  registerSetDefaultsTool(server, deps);
  registerSummarizeSessionTool(server, deps);
  registerManageSessionTool(server, deps);
  registerSessionTimelineTool(server, deps);
}
