import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import {
  PreferencesStore,
  resolveDefaultDataDir,
  resolveLegacyDataDir,
} from "../../src/preferences.js";
import { isModelAllowed } from "../../src/security.js";

const fsState = vi.hoisted(() => ({
  readFileError: undefined as NodeJS.ErrnoException | undefined,
  renameErrors: [] as NodeJS.ErrnoException[],
  renameCalls: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fsState.readFileError !== undefined) throw fsState.readFileError;
      return actual.readFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      fsState.renameCalls += 1;
      const nextError = fsState.renameErrors.shift();
      if (nextError !== undefined) throw nextError;
      return actual.rename(...args);
    },
  };
});

const silentLogger = createLogger({ level: "error", write: () => undefined });
const tempDirs: string[] = [];

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated filesystem lock`), { code });
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oc-bridge-prefs-"));
  tempDirs.push(dir);
  return dir;
}

async function readPersisted(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, "preferences.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

afterEach(async () => {
  fsState.readFileError = undefined;
  fsState.renameErrors = [];
  fsState.renameCalls = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveDefaultDataDir", () => {
  it("resolves explicit env/CLI overrides, expands ~, and resolves relative paths", () => {
    const home = homedir();
    expect(
      resolveDefaultDataDir({ OPENCODE_BRIDGE_DATA_DIR: "/custom/env" }, "/custom/cli", "linux"),
    ).toBe(resolve("/custom/env"));
    expect(resolveDefaultDataDir({}, "/custom/cli", "linux")).toBe(resolve("/custom/cli"));
    expect(
      resolveDefaultDataDir({ OPENCODE_BRIDGE_DATA_DIR: "/custom/env" }, undefined, "linux"),
    ).toBe(resolve("/custom/env"));

    expect(
      resolveDefaultDataDir({ OPENCODE_BRIDGE_DATA_DIR: "~/bridge-data" }, undefined, "linux"),
    ).toBe(join(home, "bridge-data"));
    expect(resolveDefaultDataDir({}, "~/cli-data", "linux")).toBe(join(home, "cli-data"));
    expect(resolveDefaultDataDir({}, "relative/prefs", "linux")).toBe(resolve("relative/prefs"));
  });

  it("uses OS-native defaults for Windows, macOS, and Linux", () => {
    const home = homedir();
    const localAppData = join(home, "AppData", "Local");
    const roamingAppData = join(home, "AppData", "Roaming");

    expect(resolveDefaultDataDir({ LOCALAPPDATA: localAppData }, undefined, "win32")).toBe(
      join(localAppData, "opencode-bridge"),
    );
    expect(resolveDefaultDataDir({ APPDATA: roamingAppData }, undefined, "win32")).toBe(
      join(roamingAppData, "opencode-bridge"),
    );
    expect(resolveDefaultDataDir({}, undefined, "win32")).toBe(
      join(home, "AppData", "Local", "opencode-bridge"),
    );

    expect(resolveDefaultDataDir({}, undefined, "darwin")).toBe(
      join(home, "Library", "Application Support", "opencode-bridge"),
    );
    expect(resolveDefaultDataDir({ XDG_STATE_HOME: "/xdg/state" }, undefined, "darwin")).toBe(
      join(home, "Library", "Application Support", "opencode-bridge"),
    );

    expect(resolveDefaultDataDir({ XDG_STATE_HOME: "/xdg/state" }, undefined, "linux")).toBe(
      join(resolve("/xdg/state"), "opencode-bridge"),
    );
    expect(resolveDefaultDataDir({}, undefined, "linux")).toBe(
      join(home, ".local", "state", "opencode-bridge"),
    );
  });

  it("resolves the legacy state directory used for non-destructive migration", () => {
    expect(resolveLegacyDataDir({ XDG_STATE_HOME: "/xdg/state" })).toBe(
      join(resolve("/xdg/state"), "opencode-bridge"),
    );
    expect(resolveLegacyDataDir({})).toBe(join(homedir(), ".local", "state", "opencode-bridge"));
  });
});

describe("PreferencesStore", () => {
  it("persists and reloads pinned model, effort variant, agent, and permission mode", async () => {
    const dir = await makeTempDir();

    const cfg = loadConfig({
      OPENCODE_ALLOWED_MODELS: "github-copilot/*",
      OPENCODE_PERMISSION_MODE: "safe",
    });

    const store1 = new PreferencesStore(dir, silentLogger);
    expect(await store1.load()).toEqual({});

    const updated = await store1.update(
      {
        default_model: "github-copilot/gemini-4-neon#high",
        default_agent: "build",
        default_permission_mode: "readonly",
      },
      cfg,
    );

    expect(updated.default_model).toBe("github-copilot/gemini-4-neon#high");
    expect(updated.default_agent).toBe("build");
    expect(updated.default_permission_mode).toBe("readonly");

    // Reload from disk in a fresh store instance
    const store2 = new PreferencesStore(dir, silentLogger);
    const reloaded = await store2.load();
    expect(reloaded.default_model).toBe("github-copilot/gemini-4-neon#high");
    expect(reloaded.default_agent).toBe("build");
    expect(reloaded.default_permission_mode).toBe("readonly");

    // Clear with null
    const cleared = await store2.update(
      { default_model: null, default_agent: null, default_permission_mode: null },
      cfg,
    );
    expect(cleared.default_model).toBeUndefined();
    expect(cleared.default_agent).toBeUndefined();
    expect(cleared.default_permission_mode).toBeUndefined();
  });

  it("rejects blocked models and permission escalation", async () => {
    const dir = await makeTempDir();

    const cfg = loadConfig({
      OPENCODE_BLOCKED_MODELS: "github-copilot/gpt-4*",
      OPENCODE_PERMISSION_MODE: "readonly",
    });

    const store = new PreferencesStore(dir, silentLogger);
    await expect(store.update({ default_model: "github-copilot/gpt-4o" }, cfg)).rejects.toThrow(
      /not permitted/,
    );

    await expect(store.update({ default_permission_mode: "safe" }, cfg)).rejects.toThrow(
      /exceeds server/,
    );
  });

  it("reloads external changes when mtimeMs changes and serializes concurrent updates", async () => {
    const dir = await makeTempDir();
    const cfg = loadConfig({ OPENCODE_PERMISSION_MODE: "safe" });

    const store1 = new PreferencesStore(dir, silentLogger);
    const store2 = new PreferencesStore(dir, silentLogger);

    await store1.update({ default_model: "github-copilot/gemini-4-neon" }, cfg);
    expect((await store1.load()).default_model).toBe("github-copilot/gemini-4-neon");

    // External writer updates the same file; store1 should detect mtime change and reload
    await new Promise((r) => setTimeout(r, 15));
    await store2.update({ default_model: "opencode-go/deepseek-v4.1-flash" }, cfg);
    expect((await store1.load()).default_model).toBe("opencode-go/deepseek-v4.1-flash");

    // Concurrent updates should serialize cleanly without ENOENT/rename races
    await Promise.all([
      store1.update({ default_agent: "build" }, cfg),
      store1.update({ default_permission_mode: "readonly" }, cfg),
    ]);
    const finalPrefs = await store1.load();
    expect(finalPrefs.default_agent).toBe("build");
    expect(finalPrefs.default_permission_mode).toBe("readonly");

    // Persist custom prompt_presets
    const withPresets = await store1.update(
      {
        prompt_presets: [
          {
            id: "p1",
            label: "Lint check",
            prompt: "Run npm run lint",
            permission_mode: "safe",
          },
        ],
      },
      cfg,
    );
    expect(withPresets.prompt_presets).toHaveLength(1);
    expect((await store2.load()).prompt_presets?.[0]?.label).toBe("Lint check");
  });

  it("writes schema_version: 1 and still reads legacy files without it", async () => {
    const dir = await makeTempDir();
    const cfg = loadConfig({ OPENCODE_PERMISSION_MODE: "safe" });
    const store = new PreferencesStore(dir, silentLogger);

    await store.update({ default_agent: "build" }, cfg);
    const persisted = await readPersisted(dir);
    expect(persisted["schema_version"]).toBe(1);
    expect(persisted["default_agent"]).toBe("build");

    // Legacy file shape (no schema_version) remains readable.
    await writeFile(
      join(dir, "preferences.json"),
      `${JSON.stringify({ default_model: "opencode-go/deepseek-v4.1-flash" })}\n`,
      "utf8",
    );
    const reloaded = await new PreferencesStore(dir, silentLogger).load();
    expect(reloaded.default_model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  it("migrates legacy ~/.local/state preferences when the OS-native file is absent", async () => {
    const primaryDir = await makeTempDir();
    const legacyDir = await makeTempDir();
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, "preferences.json"),
      `${JSON.stringify({
        default_model: "github-copilot/gemini-4-neon",
        default_agent: "legacy-agent",
      })}\n`,
      "utf8",
    );

    const migrated = await new PreferencesStore(primaryDir, silentLogger, {
      legacyDataDir: legacyDir,
      renameRetryDelaysMs: [0, 0, 0, 0],
    }).load();

    expect(migrated.default_model).toBe("github-copilot/gemini-4-neon");
    expect(migrated.default_agent).toBe("legacy-agent");
    const primaryRaw = await readPersisted(primaryDir);
    expect(primaryRaw["schema_version"]).toBe(1);
    expect(primaryRaw["default_agent"]).toBe("legacy-agent");

    // Non-destructive: the legacy file is still present after migration.
    const legacyRaw = await readFile(join(legacyDir, "preferences.json"), "utf8");
    expect(legacyRaw).toContain("legacy-agent");
  });

  it("prefers an existing primary file over legacy defaults", async () => {
    const primaryDir = await makeTempDir();
    const legacyDir = await makeTempDir();
    await writeFile(
      join(primaryDir, "preferences.json"),
      `${JSON.stringify({ default_agent: "primary-agent" })}\n`,
      "utf8",
    );
    await writeFile(
      join(legacyDir, "preferences.json"),
      `${JSON.stringify({ default_agent: "legacy-agent" })}\n`,
      "utf8",
    );

    const loaded = await new PreferencesStore(primaryDir, silentLogger, {
      legacyDataDir: legacyDir,
    }).load();
    expect(loaded.default_agent).toBe("primary-agent");
  });

  it("retries transient EPERM/EBUSY rename failures with backoff", async () => {
    const dir = await makeTempDir();
    const cfg = loadConfig({ OPENCODE_PERMISSION_MODE: "safe" });
    const store = new PreferencesStore(dir, silentLogger, {
      renameRetryDelaysMs: [0, 0, 0, 0],
    });

    fsState.renameErrors = [errnoError("EPERM"), errnoError("EBUSY")];
    const updated = await store.update({ default_agent: "build" }, cfg);

    expect(updated.default_agent).toBe("build");
    expect(fsState.renameCalls).toBe(3);
    expect((await readPersisted(dir))["schema_version"]).toBe(1);
    const leftovers = (await readdir(dir)).filter((name) => name.includes(".tmp."));
    expect(leftovers).toEqual([]);
  });

  it("cleans up the temp file when rename keeps failing", async () => {
    const dir = await makeTempDir();
    const cfg = loadConfig({ OPENCODE_PERMISSION_MODE: "safe" });
    const store = new PreferencesStore(dir, silentLogger, {
      renameRetryDelaysMs: [0, 0, 0, 0],
    });

    fsState.renameErrors = [
      errnoError("EPERM"),
      errnoError("EPERM"),
      errnoError("EPERM"),
      errnoError("EPERM"),
      errnoError("EPERM"),
    ];

    await expect(store.update({ default_agent: "build" }, cfg)).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(fsState.renameCalls).toBe(5);
    const leftovers = (await readdir(dir)).filter((name) => name.includes(".tmp."));
    expect(leftovers).toEqual([]);
    await expect(readFile(join(dir, "preferences.json"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("revalidates a persisted default_model against the current model policy", async () => {
    const dir = await makeTempDir();
    const cfg = loadConfig({ OPENCODE_BLOCKED_MODELS: "github-copilot/gpt-4*" });
    await writeFile(
      join(dir, "preferences.json"),
      `${JSON.stringify({
        default_model: "github-copilot/gpt-4o",
        default_agent: "build",
      })}\n`,
      "utf8",
    );

    const store = new PreferencesStore(dir, silentLogger, {
      validateModel: (modelSpec) => isModelAllowed(modelSpec, cfg),
    });
    const loaded = await store.load();
    expect(loaded.default_model).toBeUndefined();
    expect(loaded.default_agent).toBe("build");

    // Revalidation is non-destructive: the persisted file is not rewritten on read.
    const raw = await readFile(join(dir, "preferences.json"), "utf8");
    expect(raw).toContain("github-copilot/gpt-4o");

    // An allowed model is preserved.
    await writeFile(
      join(dir, "preferences.json"),
      `${JSON.stringify({ default_model: "opencode-go/deepseek-v4.1-flash" })}\n`,
      "utf8",
    );
    const allowedStore = new PreferencesStore(dir, silentLogger, {
      validateModel: (modelSpec) => isModelAllowed(modelSpec, cfg),
    });
    expect((await allowedStore.load()).default_model).toBe("opencode-go/deepseek-v4.1-flash");
  });
});

describe("PreferencesStore transient filesystem errors", () => {
  it.each(["EBUSY", "EACCES", "EPERM", "EMFILE"] as const)(
    "propagates %s instead of wiping persisted defaults",
    async (code) => {
      const dir = await makeTempDir();
      const cfg = loadConfig({ OPENCODE_PERMISSION_MODE: "safe" });

      const seed = new PreferencesStore(dir, silentLogger);
      await seed.update(
        { default_model: "opencode-go/deepseek-v4.1-flash", default_agent: "build" },
        cfg,
      );

      fsState.readFileError = errnoError(code);

      const locked = new PreferencesStore(dir, silentLogger);
      await expect(locked.load()).rejects.toMatchObject({ code });
      await expect(
        locked.update({ default_permission_mode: "readonly" }, cfg),
      ).rejects.toMatchObject({ code });

      // Once the lock clears, the original defaults must still be intact.
      fsState.readFileError = undefined;
      const reloaded = await new PreferencesStore(dir, silentLogger).load();
      expect(reloaded.default_model).toBe("opencode-go/deepseek-v4.1-flash");
      expect(reloaded.default_agent).toBe("build");
      expect(reloaded.default_permission_mode).toBeUndefined();
    },
  );
});
