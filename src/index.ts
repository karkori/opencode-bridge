#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig, redactSecrets } from "./config.js";
import { createLogger } from "./logger.js";
import { OpenCodeBridgeService } from "./opencode-client.js";
import { SERVER_NAME, SERVER_VERSION, createBridgeServer } from "./server.js";

function main(): void {
  const config = loadConfig(process.env);
  const backendRef: { current?: OpenCodeBridgeService } = {};

  const logger = createLogger({
    level: config.logLevel,
    getSecrets: () =>
      backendRef.current?.getActiveSecrets() ?? (config.password ? [config.password] : []),
  });

  const activeBackend = new OpenCodeBridgeService(config, logger);
  backendRef.current = activeBackend;

  const handle = serveStdio(
    () => createBridgeServer({ backend: activeBackend, logger }),
    {
      onerror: (error) => {
        logger.error("MCP stdio transport error", {
          error: redactSecrets(error.message, activeBackend.getActiveSecrets()),
        });
      },
    },
  );

  logger.info("MCP server started on stdio", {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    permission_mode: config.permissionMode,
    prompt_timeout_ms: config.promptTimeoutMs,
  });

  let shuttingDown = false;
  const shutdown = (signalName: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signalName}; shutting down cleanly`);
    activeBackend.close();
    void handle
      .close()
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        logger.warn("Error while closing stdio handle", { error: msg });
      })
      .finally(() => {
        process.exit(0);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    logger.error("Unhandled promise rejection", {
      error: redactSecrets(msg, activeBackend.getActiveSecrets()),
    });
  });

  process.on("uncaughtException", (error) => {
    logger.error("Uncaught exception", {
      error: redactSecrets(error.message, activeBackend.getActiveSecrets()),
    });
    activeBackend.close();
    process.exit(1);
  });
}

main();
