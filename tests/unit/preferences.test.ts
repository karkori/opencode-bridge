import { mkdtemp, rm } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { PreferencesStore, resolveDefaultDataDir } from "../../src/preferences.js";

const fsState = vi.hoisted(() => ({
  readFileError: undefined as NodeJS.ErrnoException | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fsState.readFileError !== undefined) throw fsState.readFileError;
      return actual.readFile(...args);
    },
  };
});

const silentLogger = createLogger({ level: "error", write: () => undefined });
const tempDirs: string[] = [];

afterEach(async () => {
  fsState.readFileError = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("PreferencesStore", () => {
  it("resolves data dir from env override, CLI arg, or XDG fallback", () => {
    expect(resolveDefaultDataDir({ OPENCODE_BRIDGE_DATA_DIR: "/custom/env" }, "/custom/cli")).toBe(
      "/custom/env",
    );
    expect(resolveDefaultDataDir({}, "/custom/cli")).toBe("/custom/cli");
    expect(resolveDefaultDataDir({ OPENCODE_BRIDGE_DATA_DIR: "/custom/env" })).toBe("/custom/env");
    expect(resolveDefaultDataDir({ XDG_STATE_HOME: "/xdg/state" })).toBe(
      join("/xdg/state", "opencode-bridge"),
    );
  });

  it("persists and reloads pinned model, effort variant, agent, and permission mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-bridge-prefs-"));
    tempDirs.push(dir);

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
    const dir = await mkdtemp(join(tmpdir(), "oc-bridge-prefs-"));
    tempDirs.push(dir);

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
    const dir = await mkdtemp(join(tmpdir(), "oc-bridge-prefs-"));
    tempDirs.push(dir);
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
});

describe("PreferencesStore transient filesystem errors", () => {
  it.each(["EBUSY", "EACCES", "EPERM", "EMFILE"] as const)(
    "propagates %s instead of wiping persisted defaults",
    async (code) => {
      const dir = await mkdtemp(join(tmpdir(), "oc-bridge-prefs-"));
      tempDirs.push(dir);
      const cfg = loadConfig({ OPENCODE_PERMISSION_MODE: "safe" });

      const seed = new PreferencesStore(dir, silentLogger);
      await seed.update(
        { default_model: "opencode-go/deepseek-v4.1-flash", default_agent: "build" },
        cfg,
      );

      fsState.readFileError = Object.assign(new Error(`${code}: transient lock`), { code });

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
