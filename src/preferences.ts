import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type BridgeConfig, PERMISSION_MODES, type PermissionMode } from "./config.js";
import type { Logger } from "./logger.js";
import {
  assertModelAllowed,
  formatModelRef,
  parseModelSpec,
  resolveEffectivePermissionMode,
} from "./security.js";

export interface PromptPreset {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly permission_mode?: "safe" | "readonly";
}

export interface BridgeDefaults {
  readonly default_model?: string;
  readonly default_agent?: string;
  readonly default_permission_mode?: "safe" | "readonly";
  readonly prompt_presets?: readonly PromptPreset[];
  readonly updated_at?: string;
}

export interface UpdateBridgeDefaultsInput {
  readonly default_model?: string | null;
  readonly default_agent?: string | null;
  readonly default_permission_mode?: "safe" | "readonly" | null;
  readonly prompt_presets?: readonly PromptPreset[] | null;
}

const promptPresetSchema = z.object({
  id: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(2000),
  permission_mode: z.enum(["safe", "readonly"]).optional(),
});

const persistedDefaultsSchema = z.object({
  default_model: z.string().min(1).optional(),
  default_agent: z.string().min(1).optional(),
  default_permission_mode: z.enum(["safe", "readonly"]).optional(),
  prompt_presets: z.array(promptPresetSchema).max(12).optional(),
  updated_at: z.string().optional(),
});

function isErrnoCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { readonly code?: unknown }).code === code;
}

export function resolveDefaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  cliDataDir?: string,
): string {
  // Explicit env override takes precedence over --data-dir=${PLUGIN_DATA} so IDE and CLI can share one file
  const fromEnv = env["OPENCODE_BRIDGE_DATA_DIR"]?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  if (cliDataDir && cliDataDir.trim().length > 0) {
    return cliDataDir.trim();
  }
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  if (xdgState && xdgState.length > 0) {
    return join(xdgState, "opencode-bridge");
  }
  return join(homedir(), ".local", "state", "opencode-bridge");
}

export class PreferencesStore {
  private readonly filePath: string;
  private cached: BridgeDefaults | undefined;
  private cachedMtimeMs: number | undefined;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly logger: Logger,
  ) {
    this.filePath = join(dataDir, "preferences.json");
  }

  getPath(): string {
    return this.filePath;
  }

  async load(): Promise<BridgeDefaults> {
    let mtimeMs: number;
    try {
      const info = await stat(this.filePath);
      mtimeMs = info.mtimeMs;
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        this.cached = {};
        this.cachedMtimeMs = undefined;
        return this.cached;
      }
      // EACCES/EBUSY/EPERM/EMFILE must propagate so callers never overwrite real
      // persisted defaults with an empty base during a transient file lock.
      throw error;
    }

    if (this.cached !== undefined && this.cachedMtimeMs === mtimeMs) {
      return this.cached;
    }

    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        this.cached = {};
        this.cachedMtimeMs = undefined;
        return this.cached;
      }
      throw error;
    }

    try {
      const parsed = persistedDefaultsSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        this.logger.warn("Ignoring malformed preferences.json; using empty defaults");
        this.cached = {};
        this.cachedMtimeMs = mtimeMs;
        return this.cached;
      }
      const data = parsed.data;
      this.cached = {
        ...(data.default_model !== undefined ? { default_model: data.default_model } : {}),
        ...(data.default_agent !== undefined ? { default_agent: data.default_agent } : {}),
        ...(data.default_permission_mode !== undefined
          ? { default_permission_mode: data.default_permission_mode }
          : {}),
        ...(data.prompt_presets !== undefined
          ? {
              prompt_presets: data.prompt_presets.map((p) => ({
                id: p.id,
                label: p.label,
                prompt: p.prompt,
                ...(p.permission_mode !== undefined ? { permission_mode: p.permission_mode } : {}),
              })),
            }
          : {}),
        ...(data.updated_at !== undefined ? { updated_at: data.updated_at } : {}),
      };
      this.cachedMtimeMs = mtimeMs;
      return this.cached;
    } catch {
      this.logger.warn("Ignoring malformed preferences.json; using empty defaults");
      this.cached = {};
      this.cachedMtimeMs = undefined;
      return this.cached;
    }
  }

  async update(
    patch: UpdateBridgeDefaultsInput,
    config: Pick<BridgeConfig, "allowedModels" | "blockedModels" | "permissionMode">,
  ): Promise<BridgeDefaults> {
    const result = this.writeQueue.then(() => this.performUpdate(patch, config));
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async performUpdate(
    patch: UpdateBridgeDefaultsInput,
    config: Pick<BridgeConfig, "allowedModels" | "blockedModels" | "permissionMode">,
  ): Promise<BridgeDefaults> {
    const current = await this.load();

    let nextModel = current.default_model;
    if (patch.default_model === null) {
      nextModel = undefined;
    } else if (patch.default_model !== undefined) {
      const trimmed = patch.default_model.trim();
      if (trimmed.length === 0) {
        nextModel = undefined;
      } else {
        const parsed = parseModelSpec(trimmed);
        const normalized = formatModelRef(parsed) ?? trimmed;
        assertModelAllowed(normalized, config);
        nextModel = normalized;
      }
    }

    let nextAgent = current.default_agent;
    if (patch.default_agent === null) {
      nextAgent = undefined;
    } else if (patch.default_agent !== undefined) {
      const trimmed = patch.default_agent.trim();
      nextAgent = trimmed.length > 0 ? trimmed : undefined;
    }

    let nextPermMode = current.default_permission_mode;
    if (patch.default_permission_mode === null) {
      nextPermMode = undefined;
    } else if (patch.default_permission_mode !== undefined) {
      resolveEffectivePermissionMode(config.permissionMode, patch.default_permission_mode);
      nextPermMode = patch.default_permission_mode;
    }

    let nextPresets = current.prompt_presets;
    if (patch.prompt_presets === null) {
      nextPresets = undefined;
    } else if (patch.prompt_presets !== undefined) {
      const validated = z.array(promptPresetSchema).max(12).parse(patch.prompt_presets);
      nextPresets =
        validated.length > 0
          ? validated.map((p) => ({
              id: p.id,
              label: p.label,
              prompt: p.prompt,
              ...(p.permission_mode !== undefined ? { permission_mode: p.permission_mode } : {}),
            }))
          : undefined;
    }

    const updated: BridgeDefaults = {
      ...(nextModel !== undefined ? { default_model: nextModel } : {}),
      ...(nextAgent !== undefined ? { default_agent: nextAgent } : {}),
      ...(nextPermMode !== undefined ? { default_permission_mode: nextPermMode } : {}),
      ...(nextPresets !== undefined ? { prompt_presets: nextPresets } : {}),
      updated_at: new Date().toISOString(),
    };

    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    await writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmpPath, this.filePath);

    const fileInfo = await stat(this.filePath).catch(() => undefined);
    this.cached = updated;
    this.cachedMtimeMs = fileInfo?.mtimeMs;
    this.logger.info("Updated persistent OpenCode bridge defaults", {
      default_model: updated.default_model ?? "(opencode native)",
      default_agent: updated.default_agent ?? "(opencode native)",
      default_permission_mode: updated.default_permission_mode ?? config.permissionMode,
    });
    return updated;
  }

  /**
   * Resolves effective permission mode respecting server ceiling even if
   * preferences.json was previously saved under a looser server mode.
   */
  resolveDefaultPermissionMode(
    serverMode: PermissionMode,
    defaults: BridgeDefaults,
  ): "safe" | "readonly" | undefined {
    const saved = defaults.default_permission_mode;
    if (saved === undefined) return undefined;
    if (!PERMISSION_MODES.includes(serverMode)) return undefined;
    if (serverMode === "readonly" && saved === "safe") {
      return "readonly";
    }
    return saved;
  }
}
