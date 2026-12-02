// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  createStatusPill,
  disambiguatedWorkspaceLabel,
  el,
  formatCompactTokens,
  formatCostUsd,
  renderDiffPatch,
  shortWorkspaceName,
} from "../../ui/dom";
import {
  applySessionsPayload,
  composeModelString,
  emptySelection,
  getKnownWorkspaces,
  parseModelString,
  selectionFromSpec,
  state,
  syncDraftsFromDefaults,
} from "../../ui/state";
import type { SessionsData } from "../../ui/types";

describe("ui/dom helpers", () => {
  it("creates elements with textContent and status pills with running dot only when running", () => {
    const node = el("div", "card", "<script>alert(1)</script>");
    expect(node.tagName).toBe("DIV");
    expect(node.className).toBe("card");
    expect(node.textContent).toBe("<script>alert(1)</script>");
    expect(node.querySelector("script")).toBeNull();

    const runningPill = createStatusPill("running");
    expect(runningPill.className).toBe("pill pill-running");
    expect(runningPill.querySelector(".status-dot")).not.toBeNull();
    expect(runningPill.textContent).toBe("running");

    const idlePill = createStatusPill("idle");
    expect(idlePill.className).toBe("pill pill-idle");
    expect(idlePill.querySelector(".status-dot")).toBeNull();
  });

  it("formats workspace labels, tokens, and USD cost cleanly", () => {
    expect(shortWorkspaceName("/Users/dev/repos/opencode-bridge/")).toBe("opencode-bridge");
    expect(shortWorkspaceName("/")).toBe("/");

    const all = ["/work/team-a/app", "/work/team-b/app", "/work/other"];
    expect(disambiguatedWorkspaceLabel("/work/team-a/app", all)).toBe("team-a/app");
    expect(disambiguatedWorkspaceLabel("/work/team-b/app", all)).toBe("team-b/app");
    expect(disambiguatedWorkspaceLabel("/work/other", all)).toBe("other");

    expect(formatCompactTokens(950)).toBe("950");
    expect(formatCompactTokens(12_400)).toBe("12k");
    expect(formatCompactTokens(1_500_000)).toBe("1.5M");

    expect(formatCostUsd(0.004)).toBe("<$0.01");
    expect(formatCostUsd(1.234)).toBe("$1.23");
  });

  it("renders diffs with line classes and zero HTML injection", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      "-const oldVal = 1;",
      "+const newVal = '<img src=x onerror=alert(1)>';",
      " unchanged",
    ].join("\n");

    const pre = renderDiffPatch(patch);
    expect(pre.querySelector("img")).toBeNull();
    expect(pre.querySelector(".diff-hunk")?.textContent).toContain("@@ -1,2 +1,2 @@");
    expect(pre.querySelector(".diff-del")?.textContent).toContain("-const oldVal = 1;");
    expect(pre.querySelector(".diff-add")?.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});

describe("ui/state helpers", () => {
  beforeEach(() => {
    state.sessions = [];
    state.knownWorkspaces = [];
    state.activeCount = 0;
    state.nextCursor = null;
    state.newCwd = "";
    state.bridgeDefaults = {};
    state.newSel = emptySelection();
    state.newSelFromCard = false;
    state.newPermissionMode = "safe";
  });

  it("parses and composes multi-slash model specs with #variant", () => {
    const parsed = parseModelString("github-copilot/inditex/KAIA/deepseek-v4.1-flash#high");
    expect(parsed).toEqual({
      provider: "github-copilot",
      model: "github-copilot/inditex/KAIA/deepseek-v4.1-flash",
      variant: "high",
    });

    expect(composeModelString(parsed)).toBe("github-copilot/inditex/KAIA/deepseek-v4.1-flash#high");
    expect(selectionFromSpec("opencode-go/glm-5.3", "plan")).toEqual({
      provider: "opencode-go",
      model: "opencode-go/glm-5.3",
      variant: "",
      agent: "plan",
    });
  });

  it("merges knownWorkspaces across filtered refreshes and syncs drafts from bridgeDefaults", () => {
    const payload1: SessionsData = {
      active_count: 1,
      workspaces: ["/repo/alpha", "/repo/beta"],
      sessions: [
        {
          session_id: "ses_1",
          title: "One",
          cwd: "/repo/alpha",
          status: "running",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    };
    applySessionsPayload(payload1);
    expect(state.activeCount).toBe(1);
    expect(state.knownWorkspaces).toEqual(["/repo/alpha", "/repo/beta"]);
    expect(getKnownWorkspaces().map((w) => w.cwd)).toEqual(["/repo/alpha", "/repo/beta"]);

    // Subsequent filtered refresh should not lose /repo/beta from knownWorkspaces
    applySessionsPayload({
      active_count: 0,
      sessions: [
        {
          session_id: "ses_1",
          title: "One",
          cwd: "/repo/alpha",
          status: "idle",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    });
    expect(state.knownWorkspaces).toContain("/repo/beta");

    state.bridgeDefaults = {
      default_model: "opencode-go/deepseek-v4.1-flash#max",
      default_agent: "build",
      default_permission_mode: "readonly",
    };
    syncDraftsFromDefaults(true);
    expect(state.defaultsDraft.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(state.defaultsDraft.variant).toBe("max");
    expect(state.newSel.agent).toBe("build");
    expect(state.newPermissionMode).toBe("readonly");
  });
});
