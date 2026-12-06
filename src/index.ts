#!/usr/bin/env node
import "./polyfills.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig, redactSecrets } from "./config.js";
import { runDoctorCommand, runDoctorDiagnostics } from "./doctor.js";
import { LiveStatusStore } from "./live-status.js";
import { createLogger } from "./logger.js";
import { OpenCodeBridgeService } from "./opencode-client.js";
import { PreferencesStore, resolveDefaultDataDir, resolveLegacyDataDir } from "./preferences.js";
import { runHeadlessCommand } from "./run-cli.js";
import { isModelAllowed } from "./security.js";
import { SERVER_NAME, SERVER_VERSION, createBridgeServer } from "./server.js";
import { LocalTelemetryStore } from "./telemetry.js";
import { runWatchCommand } from "./watch.js";

function parseCliDataDir(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length).trim();
      if (value.length === 0 || value.startsWith("-")) {
        throw new Error(
          `Invalid --data-dir value "${value}". Expected a non-empty directory path.`,
        );
      }
      return value;
    }
    if (arg === "--data-dir") {
      const value = argv[i + 1]?.trim();
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new Error(
          "Missing value for --data-dir. Pass --data-dir <path> or --data-dir=<path>.",
        );
      }
      return value;
    }
  }
  return undefined;
}

function main(): void {
  const config = loadConfig(process.env);
  const envDataDir = process.env["OPENCODE_BRIDGE_DATA_DIR"]?.trim();
  const cliDataDir = parseCliDataDir(process.argv.slice(2));
  const hasExplicitDataDir =
    cliDataDir !== undefined || (envDataDir !== undefined && envDataDir.length > 0);
  const dataDir = resolveDefaultDataDir(process.env, cliDataDir);
  const backendRef: { current?: OpenCodeBridgeService } = {};

  const logger = createLogger({
    level: config.logLevel,
    getSecrets: () =>
      backendRef.current?.getActiveSecrets() ?? (config.password ? [config.password] : []),
  });

  const preferences = new PreferencesStore(dataDir, logger, {
    validateModel: (modelSpec) => isModelAllowed(modelSpec, config),
    ...(hasExplicitDataDir ? {} : { legacyDataDir: resolveLegacyDataDir(process.env) }),
  });
  const liveStatus = new LiveStatusStore(dataDir);
  // Local telemetry performs zero I/O while disabled; when enabled it records
  // sanitized tool names and aggregate counters only.
  const telemetry = new LocalTelemetryStore(dataDir, {
    enabled: config.telemetryEnabled === true,
  });
  const activeBackend = new OpenCodeBridgeService(config, logger, preferences, {
    liveStatus,
    telemetry,
  });
  backendRef.current = activeBackend;

  const handle = serveStdio(
    () =>
      createBridgeServer({
        backend: activeBackend,
        logger,
        telemetry,
        runDiagnostics: () => runDoctorDiagnostics({ config, dataDir, env: process.env }),
        verifyPanelIntegrity: config.verifyPanelIntegrity ?? true,
      }),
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
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${reason}; shutting down cleanly`);

    let failed = false;
    try {
      activeBackend.close();
    } catch (error) {
      failed = true;
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Error while closing backend", {
        error: redactSecrets(message, activeBackend.getActiveSecrets()),
      });
    }

    void handle
      .close()
      .catch((error: unknown) => {
        failed = true;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("Error while closing stdio handle", {
          error: redactSecrets(message, activeBackend.getActiveSecrets()),
        });
      })
      .finally(() => {
        const currentExitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
        process.exitCode = Math.max(currentExitCode, failed ? 1 : 0);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    logger.error("Unhandled promise rejection", {
      error: redactSecrets(message, activeBackend.getActiveSecrets()),
    });
  });

  process.on("uncaughtException", (error) => {
    logger.error("Uncaught exception", {
      error: redactSecrets(error.message, activeBackend.getActiveSecrets()),
    });
    process.exitCode = 1;
    shutdown("uncaughtException");
  });
}

const cliArgs = process.argv.slice(2);

function reportCliFailure(label: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const cliLogger = createLogger({ level: "error" });
  cliLogger.error(`Failed to run opencode-bridge ${label}`, {
    error: redactSecrets(message, [process.env["OPENCODE_PASSWORD"]]),
  });
  process.exitCode = 1;
}

if (cliArgs[0] === "doctor") {
  // Native CLI mode: stdout is the human/JSON report, never JSON-RPC.
  try {
    process.exitCode = await runDoctorCommand(cliArgs.slice(1));
  } catch (error) {
    reportCliFailure("doctor", error);
  }
} else if (cliArgs[0] === "run") {
  // Native CLI mode: stdout carries the redacted run summary only.
  try {
    process.exitCode = await runHeadlessCommand(cliArgs.slice(1));
  } catch (error) {
    reportCliFailure("run", error);
  }
} else if (cliArgs[0] === "watch") {
  // Branch BEFORE initializing the MCP server or serveStdio(): in watch mode
  // stdout is the human/structured summary, never JSON-RPC.
  try {
    process.exitCode = await runWatchCommand(cliArgs.slice(1));
  } catch (error) {
    reportCliFailure("watch", error);
  }
} else {
  try {
    main();
  } catch (error) {
    reportCliFailure("serve", error);
  }
}
