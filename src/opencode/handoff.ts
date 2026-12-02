import type { OpenCodeClient } from "@opencode/client";
import { type BridgeConfig, redactSecrets } from "../config.js";
import {
  formatCompactDiff,
  formatCompactMessages,
  renderDiffMarkdown,
  truncateText,
} from "../formatters.js";
import type { Logger } from "../logger.js";
import { assertValidSessionId, formatModelRef } from "../security.js";
import type { SummarizeSessionParams, SummarizeSessionResult } from "./types.js";
import { formatSafeError } from "./waiter.js";

export function buildHandoffPrompt(focus?: string): string {
  return [
    "You are producing a concise, high-signal engineering handoff brief of this OpenCode session for an external orchestrator agent (Google Antigravity).",
    "Do NOT invoke any tools. Base your brief strictly on this session's actual conversation and work.",
    focus ? `Special focus requested by the user: ${focus}` : "",
    "Structure the brief with these exact Markdown sections (keep it dense, factual, and under ~700 words):",
    "1. **Goal & Current Status** (what was asked and what is completed vs still pending)",
    "2. **Key Decisions & Findings** (architecture, root causes, constraints, trade-offs)",
    "3. **Files Inspected or Modified** (exact relative paths and what changed/matters)",
    "4. **Open Questions / Risks / Blockers** (if any)",
    "5. **Recommended Next Steps** (actionable steps for the orchestrator)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

export function formatHandoffMarkdown(result: SummarizeSessionResult): string {
  const sections = [
    `## OpenCode Session Handoff (${result.session_id})`,
    `- Title: ${result.title}`,
    `- Workspace: ${result.cwd}`,
    `- Model: ${result.model ?? "(default)"} | Agent: ${result.agent ?? "(default)"}`,
    `- Summary source: ${result.generated_by_model ? "OpenCode AI handoff (non-mutating)" : "Compact transcript fallback"}`,
    "",
    result.summary,
  ];

  if (result.diff && result.diff.files_changed > 0) {
    sections.push("", renderDiffMarkdown(result.diff));
  }

  return sections.join("\n");
}

/**
 * Produces a custom, non-mutating handoff brief of an OpenCode session for
 * Antigravity orchestration using OpenCode's out-of-band `session.generate` API.
 */
export async function generateSessionSummary(
  client: OpenCodeClient,
  params: SummarizeSessionParams,
  deps: {
    readonly config: Pick<BridgeConfig, "maxDiffChars" | "maxMessageChars">;
    readonly logger: Logger;
    readonly getSecrets: () => readonly (string | undefined)[];
  },
): Promise<SummarizeSessionResult> {
  const sessionID = assertValidSessionId(params.session_id);
  const focus = params.focus?.trim();
  const handoffPrompt = buildHandoffPrompt(focus);

  const [sessionInfo, diffRaw] = await Promise.all([
    client.session.get({ sessionID }),
    client.session.diff({ sessionID }).catch(() => []),
  ]);

  const secrets = deps.getSecrets();
  const diffSummary = formatCompactDiff(diffRaw, deps.config.maxDiffChars, secrets);
  const modelStr = formatModelRef(sessionInfo.model);

  let summaryText = "";
  let generatedByModel = false;

  try {
    const generated = await client.session.generate({
      sessionID,
      prompt: handoffPrompt,
    });
    if (generated.text.trim().length > 0) {
      summaryText = truncateText(
        redactSecrets(generated.text.trim(), secrets),
        deps.config.maxMessageChars,
      ).text;
      generatedByModel = true;
    }
  } catch (error) {
    deps.logger.warn("session.generate failed; falling back to compact message excerpt", {
      session_id: sessionID,
      error: formatSafeError(error, secrets),
    });
  }

  if (!generatedByModel) {
    const messagesRes = await client.message.list({
      sessionID,
      limit: 20,
      order: "desc",
    });
    const chronological = [...messagesRes.data].reverse();
    const compact = formatCompactMessages(chronological, 1_500, 12, { secrets });
    const fallbackLines = compact.map((m) => {
      const tools =
        m.tools_used && m.tools_used.length > 0 ? ` [tools: ${m.tools_used.join(", ")}]` : "";
      return `- [${m.role}${tools}] ${m.text}`;
    });
    summaryText = truncateText(
      fallbackLines.length > 0
        ? fallbackLines.join("\n")
        : "(This OpenCode session has no messages yet.)",
      deps.config.maxMessageChars,
    ).text;
  }

  return {
    session_id: sessionInfo.id,
    title: sessionInfo.title?.trim() || "(untitled)",
    cwd: sessionInfo.location.directory,
    ...(modelStr !== undefined ? { model: modelStr } : {}),
    ...(sessionInfo.agent !== undefined ? { agent: sessionInfo.agent } : {}),
    summary: summaryText,
    generated_by_model: generatedByModel,
    ...(diffSummary.files_changed > 0 ? { diff: diffSummary } : {}),
  };
}
