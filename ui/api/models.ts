import { extractError, requestRender, state, syncDraftsFromDefaults } from "../state";
import type { ModelsData, PromptPreset, SessionTemplate } from "../types";
import { app } from "./client";

let modelsRequestGeneration = 0;
let modelsLoadingGeneration: number | null = null;

export interface LoadModelsOptions {
  readonly silent?: boolean;
  readonly cwd?: string;
}

export async function loadModels(
  silentOrOptions: boolean | string | LoadModelsOptions = false,
): Promise<void> {
  let silent = false;
  let cwdOverride: string | undefined;
  if (typeof silentOrOptions === "boolean") {
    silent = silentOrOptions;
  } else if (typeof silentOrOptions === "string") {
    cwdOverride = silentOrOptions;
  } else {
    silent = silentOrOptions.silent ?? false;
    cwdOverride = silentOrOptions.cwd;
  }
  const targetCwd = (cwdOverride ?? state.newCwd).trim();

  const requestGeneration = ++modelsRequestGeneration;
  if (!silent) {
    state.loading = true;
    modelsLoadingGeneration = requestGeneration;
    state.error = null;
    requestRender();
  } else if (modelsLoadingGeneration !== null) {
    // A silent reload supersedes an older foreground load; it owns clearing
    // the loading flag when that older response is discarded.
    modelsLoadingGeneration = requestGeneration;
  }
  try {
    const args: Record<string, unknown> = { include_agents: true };
    if (targetCwd) args["cwd"] = targetCwd;
    const res = await app.callServerTool({ name: "opencode_list_models", arguments: args });
    if (requestGeneration !== modelsRequestGeneration) return;
    const err = extractError(res);
    if (err) {
      state.daemonConnected = false;
      if (!silent) state.error = err;
    } else if (res.structuredContent) {
      state.daemonConnected = true;
      const data = res.structuredContent as unknown as ModelsData;
      state.modelsData = data;
      state.bridgeDefaults = data.bridge_defaults ?? {};
      syncDraftsFromDefaults();
      if (!state.newCwd && data.cwd) {
        state.newCwd = data.cwd;
      }
    }
  } catch (error) {
    if (requestGeneration !== modelsRequestGeneration) return;
    state.daemonConnected = false;
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (requestGeneration === modelsRequestGeneration) {
      if (!silent) state.loading = false;
      if (modelsLoadingGeneration === requestGeneration) {
        state.loading = false;
        modelsLoadingGeneration = null;
      }
      requestRender();
    }
  }
}

export interface BridgeDefaultsPatch {
  default_model?: string | null;
  default_agent?: string | null;
  default_permission_mode?: "safe" | "readonly" | null;
  prompt_presets?: PromptPreset[] | null;
  /** Phase 11: reusable + New templates persisted in preferences.json. */
  session_templates?: SessionTemplate[] | null;
}

// Rapid UI toggles (model, agent, permission) must reach the daemon in the
// order they were made; a rejected save must not poison later saves.
let defaultsSaveQueue: Promise<void> = Promise.resolve();
let pendingDefaultsSaves = 0;

export function saveBridgeDefaults(patch: BridgeDefaultsPatch): Promise<void> {
  pendingDefaultsSaves += 1;
  state.savingDefaults = true;
  requestRender();

  const run = defaultsSaveQueue.then(() => performSaveBridgeDefaults(patch));
  defaultsSaveQueue = run.then(
    () => undefined,
    () => undefined,
  );

  return run.finally(() => {
    pendingDefaultsSaves -= 1;
    if (pendingDefaultsSaves === 0) {
      state.savingDefaults = false;
      requestRender();
    }
  });
}

async function performSaveBridgeDefaults(patch: BridgeDefaultsPatch): Promise<void> {
  state.error = null;
  try {
    const args: Record<string, unknown> = { ...patch };
    const res = await app.callServerTool({
      name: "opencode_set_defaults",
      arguments: args,
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      state.bridgeDefaults = res.structuredContent;
      state.newSelFromCard = false;
      syncDraftsFromDefaults(true);
      if (patch.session_templates !== undefined) {
        const count = state.bridgeDefaults.session_templates?.length ?? 0;
        state.notice =
          count > 0
            ? `Saved ${count} session template${count === 1 ? "" : "s"}.`
            : "Cleared saved session templates.";
      } else if (patch.prompt_presets !== undefined) {
        const count = state.bridgeDefaults.prompt_presets?.length ?? 0;
        state.notice =
          count > 0
            ? `Saved ${count} prompt preset${count === 1 ? "" : "s"}.`
            : "Cleared saved prompt presets.";
      } else {
        state.notice = state.bridgeDefaults.default_model
          ? `Saved default for Antigravity & New Session: ${state.bridgeDefaults.default_model}`
          : "Cleared pinned default model (using OpenCode native default).";
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
}
