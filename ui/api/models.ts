import { extractError, requestRender, state, syncDraftsFromDefaults } from "../state";
import type { ModelsData, PromptPreset } from "../types";
import { app } from "./client";

export async function loadModels(silent = false): Promise<void> {
  if (!silent) {
    state.loading = true;
    state.error = null;
    requestRender();
  }
  try {
    const args: Record<string, unknown> = { include_agents: true };
    if (state.newCwd.trim()) args["cwd"] = state.newCwd.trim();
    const res = await app.callServerTool({ name: "opencode_list_models", arguments: args });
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
    state.daemonConnected = false;
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (!silent) state.loading = false;
    requestRender();
  }
}

export async function saveBridgeDefaults(patch: {
  default_model?: string | null;
  default_agent?: string | null;
  default_permission_mode?: "safe" | "readonly" | null;
  prompt_presets?: PromptPreset[] | null;
}): Promise<void> {
  state.savingDefaults = true;
  state.error = null;
  requestRender();
  try {
    const res = await app.callServerTool({
      name: "opencode_set_defaults",
      arguments: patch,
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      state.bridgeDefaults = res.structuredContent;
      state.newSelFromCard = false;
      syncDraftsFromDefaults(true);
      state.notice = state.bridgeDefaults.default_model
        ? `Saved default for Antigravity & New Session: ${state.bridgeDefaults.default_model}`
        : "Cleared pinned default model (using OpenCode native default).";
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.savingDefaults = false;
    requestRender();
  }
}
