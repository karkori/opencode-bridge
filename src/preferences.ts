import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

export interface SessionTemplate {
  readonly id: string;
  readonly name: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permission_mode?: "safe" | "readonly";
}

export interface BridgeDefaults {
  readonly default_model?: string;
  readonly default_agent?: string;
  readonly default_permission_mode?: "safe" | "readonly";
  readonly prompt_presets?: readonly PromptPreset[];
  readonly session_templates?: readonly SessionTemplate[];
  readonly updated_at?: string;
}

export interface UpdateBridgeDefaultsInput {
  readonly default_model?: string | null;
  readonly default_agent?: string | null;
  readonly default_permission_mode?: "safe" | "readonly" | null;
  readonly prompt_presets?: readonly PromptPreset[] | null;
  readonly session_templates?: readonly SessionTemplate[] | null;
}

export interface PreferencesStoreOptions {
  /** Drops a persisted `default_model` when the current policy no longer allows it. */
  readonly validateModel?: (modelSpec: string) => boolean;
  /** Legacy data directory to read (and non-destructively migrate) when the primary file is absent. */
  readonly legacyDataDir?: string;
  /** Test/ops override for the Windows-safe rename retry backoff. */
  readonly renameRetryDelaysMs?: readonly number[];
}

export const PREFERENCES_SCHEMA_VERSION = 1;
export const MAX_SESSION_TEMPLATES = 20;
const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;

const promptPresetSchema = z.object({
  id: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(2000),
  permission_mode: z.enum(["safe", "readonly"]).optional(),
});

const sessionTemplateSchema = z.object({
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(80),
  cwd: z.string().trim().min(1).max(1024).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  agent: z.string().trim().min(1).max(80).optional(),
  permission_mode: z.enum(["safe", "readonly"]).optional(),
});

const sessionTemplatesSchema = z.array(sessionTemplateSchema).max(MAX_SESSION_TEMPLATES);

const persistedDefaultsSchema = z.object({
  schema_version: z.number().int().min(1).optional(),
  default_model: z.string().min(1).optional(),
  default_agent: z.string().min(1).optional(),
  default_permission_mode: z.enum(["safe", "readonly"]).optional(),
  prompt_presets: z.array(promptPresetSchema).max(12).optional(),
  session_templates: sessionTemplatesSchema.optional(),
  updated_at: z.string().optional(),
});

function isErrnoCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { readonly code?: unknown }).code === code;
}

function isRetryableRenameError(error: unknown): boolean {
  return isErrnoCode(error, "EPERM") || isErrnoCode(error, "EBUSY") || isErrnoCode(error, "EACCES");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, Math.max(0, ms)));
}

/** Expands a leading `~` and resolves relative paths against the current working directory. */
function expandHomePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") {
    return homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

function toSessionTemplate(template: z.infer<typeof sessionTemplateSchema>): SessionTemplate {
  return {
    id: template.id,
    name: template.name,
    ...(template.cwd !== undefined ? { cwd: template.cwd } : {}),
    ...(template.model !== undefined ? { model: template.model } : {}),
    ...(template.agent !== undefined ? { agent: template.agent } : {}),
    ...(template.permission_mode !== undefined
      ? { permission_mode: template.permission_mode }
      : {}),
  };
}

function toBridgeDefaults(data: z.infer<typeof persistedDefaultsSchema>): BridgeDefaults {
  return {
    ...(data.default_model !== undefined ? { default_model: data.default_model } : {}),
    ...(data.default_agent !== undefined ? { default_agent: data.default_agent } : {}),
    ...(data.default_permission_mode !== undefined
      ? { default_permission_mode: data.default_permission_mode }
      : {}),
    ...(data.prompt_presets !== undefined
      ? {
          prompt_presets: data.prompt_presets.map((preset) => ({
            id: preset.id,
            label: preset.label,
            prompt: preset.prompt,
            ...(preset.permission_mode !== undefined
              ? { permission_mode: preset.permission_mode }
              : {}),
          })),
        }
      : {}),
    ...(data.session_templates !== undefined
      ? { session_templates: data.session_templates.map(toSessionTemplate) }
      : {}),
    ...(data.updated_at !== undefined ? { updated_at: data.updated_at } : {}),
  };
}

/**
 * Resolves the persistent data directory following OS-native conventions:
 * - Windows: `%LOCALAPPDATA%\opencode-bridge` (then `%APPDATA%`).
 * - macOS: `~/Library/Application Support/opencode-bridge`.
 * - Linux/other: `$XDG_STATE_HOME/opencode-bridge`, then `~/.local/state/opencode-bridge`.
 *
 * Explicit `OPENCODE_BRIDGE_DATA_DIR` / `--data-dir` values take precedence, support a
 * leading `~`, and are resolved to absolute paths.
 */
export function resolveDefaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  cliDataDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  // Explicit env override takes precedence over --data-dir=${PLUGIN_DATA} so IDE and CLI can share one file
  const fromEnv = env["OPENCODE_BRIDGE_DATA_DIR"]?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return expandHomePath(fromEnv);
  }
  if (cliDataDir && cliDataDir.trim().length > 0) {
    return expandHomePath(cliDataDir);
  }

  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"]?.trim();
    if (localAppData && localAppData.length > 0) {
      return join(localAppData, "opencode-bridge");
    }
    const appData = env["APPDATA"]?.trim();
    if (appData && appData.length > 0) {
      return join(appData, "opencode-bridge");
    }
    return join(homedir(), "AppData", "Local", "opencode-bridge");
  }

  const xdgState = env["XDG_STATE_HOME"]?.trim();
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "opencode-bridge");
  }
  if (xdgState && xdgState.length > 0) {
    return join(expandHomePath(xdgState), "opencode-bridge");
  }
  return join(homedir(), ".local", "state", "opencode-bridge");
}

/**
 * Legacy pre-v0.5 state directory, used for transparent read-only fallback and
 * best-effort migration into the new OS-native location.
 */
export function resolveLegacyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  if (xdgState && xdgState.length > 0) {
    return join(expandHomePath(xdgState), "opencode-bridge");
  }
  return join(homedir(), ".local", "state", "opencode-bridge");
}

export class PreferencesStore {
  private readonly filePath: string;
  private readonly legacyFilePath: string | undefined;
  private readonly validateModel: ((modelSpec: string) => boolean) | undefined;
  private readonly renameRetryDelaysMs: readonly number[];
  private cached: BridgeDefaults | undefined;
  private cachedMtimeMs: number | undefined;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly logger: Logger,
    options: PreferencesStoreOptions = {},
  ) {
    this.filePath = join(dataDir, "preferences.json");
    this.validateModel = options.validateModel;
    this.renameRetryDelaysMs =
      options.renameRetryDelaysMs !== undefined
        ? options.renameRetryDelaysMs.map((ms) => Math.max(0, Math.floor(ms)))
        : [...DEFAULT_RENAME_RETRY_DELAYS_MS];

    const legacyDataDir = options.legacyDataDir?.trim();
    if (legacyDataDir !== undefined && legacyDataDir.length > 0) {
      const legacyDir = expandHomePath(legacyDataDir);
      this.legacyFilePath =
        resolve(legacyDir) === resolve(dataDir) ? undefined : join(legacyDir, "preferences.json");
    } else {
      this.legacyFilePath = undefined;
    }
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
        return this.loadLegacyOrDefaults();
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
        return this.loadLegacyOrDefaults();
      }
      throw error;
    }

    const parsed = this.parsePersisted(raw);
    if (parsed === undefined) {
      this.cached = {};
      this.cachedMtimeMs = mtimeMs;
      return this.cached;
    }
    this.cached = parsed;
    this.cachedMtimeMs = mtimeMs;
    return parsed;
  }

  private async loadLegacyOrDefaults(): Promise<BridgeDefaults> {
    if (this.legacyFilePath === undefined) {
      this.cached = {};
      this.cachedMtimeMs = undefined;
      return this.cached;
    }

    let raw: string;
    try {
      raw = await readFile(this.legacyFilePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        this.cached = {};
        this.cachedMtimeMs = undefined;
        return this.cached;
      }
      // Transient legacy locks must propagate, not silently reset defaults.
      throw error;
    }

    const parsed = this.parsePersisted(raw);
    if (parsed === undefined) {
      this.cached = {};
      this.cachedMtimeMs = undefined;
      return this.cached;
    }

    try {
      await this.writeAtomically(this.serialize(parsed));
      const migratedInfo = await stat(this.filePath).catch(() => undefined);
      this.cached = parsed;
      this.cachedMtimeMs = migratedInfo?.mtimeMs;
      this.logger.info("Migrated legacy OpenCode bridge defaults", {
        from: this.legacyFilePath,
        to: this.filePath,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        "Could not migrate legacy preferences.json; continuing with read-only legacy defaults",
        { error: message },
      );
      this.cached = parsed;
      this.cachedMtimeMs = undefined;
    }
    return this.cached;
  }

  private parsePersisted(raw: string): BridgeDefaults | undefined {
    let data: z.infer<typeof persistedDefaultsSchema>;
    try {
      const parsed = persistedDefaultsSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        this.logger.warn("Ignoring malformed preferences.json; using empty defaults");
        return undefined;
      }
      data = parsed.data;
    } catch {
      this.logger.warn("Ignoring malformed preferences.json; using empty defaults");
      return undefined;
    }
    return this.revalidatePersistedSessionTemplates(
      this.revalidatePersistedModel(toBridgeDefaults(data)),
    );
  }

  private revalidatePersistedModel(defaults: BridgeDefaults): BridgeDefaults {
    const model = defaults.default_model;
    if (model === undefined || this.validateModel === undefined) {
      return defaults;
    }
    let allowed = false;
    try {
      allowed = this.validateModel(model);
    } catch {
      allowed = false;
    }
    if (allowed) {
      return defaults;
    }
    this.logger.warn("Ignoring persisted default_model rejected by the current model policy", {
      default_model: model,
    });
    const { default_model: _ignoredModel, ...rest } = defaults;
    return rest;
  }

  private revalidatePersistedSessionTemplates(defaults: BridgeDefaults): BridgeDefaults {
    const templates = defaults.session_templates;
    const validateModel = this.validateModel;
    if (templates === undefined || validateModel === undefined) {
      return defaults;
    }

    let changed = false;
    const sanitized = templates.map((template): SessionTemplate => {
      const model = template.model;
      if (model === undefined) return template;

      let normalized = model;
      let allowed = false;
      try {
        normalized = formatModelRef(parseModelSpec(model)) ?? model;
        allowed = validateModel(normalized);
      } catch {
        allowed = false;
      }

      if (allowed) {
        if (normalized === model) return template;
        changed = true;
        return { ...template, model: normalized };
      }

      changed = true;
      this.logger.warn(
        "Ignoring persisted session template model rejected by the current model policy",
        { template_id: template.id, model },
      );
      const { model: _ignoredTemplateModel, ...rest } = template;
      return rest;
    });

    return changed ? { ...defaults, session_templates: sanitized } : defaults;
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

    let nextTemplates = current.session_templates;
    if (patch.session_templates === null) {
      nextTemplates = undefined;
    } else if (patch.session_templates !== undefined) {
      const validated = sessionTemplatesSchema.parse(patch.session_templates);
      const sanitized = validated.map((template): SessionTemplate => {
        const normalizedTemplate = toSessionTemplate(template);
        const model = normalizedTemplate.model;
        if (model === undefined) return normalizedTemplate;
        const normalizedModel = formatModelRef(parseModelSpec(model)) ?? model;
        assertModelAllowed(normalizedModel, config);
        return { ...normalizedTemplate, model: normalizedModel };
      });
      nextTemplates = sanitized.length > 0 ? sanitized : undefined;
    }

    let nextPresets = current.prompt_presets;
    if (patch.prompt_presets === null) {
      nextPresets = undefined;
    } else if (patch.prompt_presets !== undefined) {
      const validated = z.array(promptPresetSchema).max(12).parse(patch.prompt_presets);
      nextPresets =
        validated.length > 0
          ? validated.map((preset) => ({
              id: preset.id,
              label: preset.label,
              prompt: preset.prompt,
              ...(preset.permission_mode !== undefined
                ? { permission_mode: preset.permission_mode }
                : {}),
            }))
          : undefined;
    }

    const updated: BridgeDefaults = {
      ...(nextModel !== undefined ? { default_model: nextModel } : {}),
      ...(nextAgent !== undefined ? { default_agent: nextAgent } : {}),
      ...(nextPermMode !== undefined ? { default_permission_mode: nextPermMode } : {}),
      ...(nextPresets !== undefined ? { prompt_presets: nextPresets } : {}),
      ...(nextTemplates !== undefined ? { session_templates: nextTemplates } : {}),
      updated_at: new Date().toISOString(),
    };

    await this.writeAtomically(this.serialize(updated));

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

  private serialize(defaults: BridgeDefaults): string {
    return `${JSON.stringify({ schema_version: PREFERENCES_SCHEMA_VERSION, ...defaults }, null, 2)}\n`;
  }

  /**
   * Writes through a per-process temp file, fsyncs it, then renames with
   * Windows AV/indexer-safe retries. The temp file is always removed on failure.
   */
  private async writeAtomically(contents: string): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    let handle: FileHandle | undefined;
    try {
      handle = await open(tmpPath, "w", 0o600);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.renameWithRetry(tmpPath);
    } catch (error) {
      if (handle !== undefined) {
        await handle.close().catch(() => undefined);
      }
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }

  private async renameWithRetry(tmpPath: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmpPath, this.filePath);
        return;
      } catch (error) {
        if (!isRetryableRenameError(error) || attempt >= this.renameRetryDelaysMs.length) {
          throw error;
        }
        await delay(this.renameRetryDelaysMs[attempt] ?? 0);
      }
    }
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
