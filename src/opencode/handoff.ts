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

/** Stays comfortably below the 60s MCP App iframe call timeout. */
export const DEFAULT_HANDOFF_TIMEOUT_MS = 50_000;

export interface GenerateSessionSummaryOptions {
  /** Caller cancellation (e.g. client disconnect or a newer handoff request). */
  readonly signal?: AbortSignal;
  /**
   * Hard budget for the out-of-band model call. Defaults to 50s; pass 0 (or a
   * negative value) to disable the timeout and rely only on `signal`.
   */
  readonly timeoutMs?: number;
}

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

function combineAbortSignals(signals: readonly AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  const abortFrom = (signal: AbortSignal): void => {
    controller.abort(signal.reason);
  };
  for (const signal of signals) {
    if (signal.aborted) {
      abortFrom(signal);
      break;
    }
    signal.addEventListener("abort", () => abortFrom(signal), { once: true });
  }
  return controller.signal;
}

function buildHandoffSignal(options: GenerateSessionSummaryOptions): AbortSignal | undefined {
  const external = options.signal;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return external;
  }

  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  if (external === undefined) return timeoutSignal;
  if (external.aborted) return external;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([external, timeoutSignal]);
  }
  return combineAbortSignals([external, timeoutSignal]);
}

function reasonMessage(reason: unknown): string | undefined {
  if (typeof reason === "string" && reason.length > 0) return reason;
  if (reason !== null && typeof reason === "object" && "message" in reason) {
    const message = (reason as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return undefined;
}

function reasonName(reason: unknown): string | undefined {
  if (reason !== null && typeof reason === "object" && "name" in reason) {
    const name = (reason as { readonly name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  return undefined;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reasonMessage(reason) ?? "The session handoff was aborted.");
  error.name = reasonName(reason) === "TimeoutError" ? "TimeoutError" : "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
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
  options: GenerateSessionSummaryOptions = {},
): Promise<SummarizeSessionResult> {
  const sessionID = assertValidSessionId(params.session_id);
  const focus = params.focus?.trim();
  const handoffPrompt = buildHandoffPrompt(focus);
  const signal = buildHandoffSignal(options);
  const requestOptions = signal !== undefined ? { signal } : undefined;

  const [sessionInfo, diffRaw] = await Promise.all([
    client.session.get({ sessionID }, requestOptions),
    client.session.diff({ sessionID }, requestOptions).catch(() => []),
  ]);
  throwIfAborted(signal);

  const secrets = deps.getSecrets();
  const diffSummary = formatCompactDiff(diffRaw, deps.config.maxDiffChars, secrets);
  const modelStr = formatModelRef(sessionInfo.model);

  let summaryText = "";
  let generatedByModel = false;

  try {
    throwIfAborted(signal);
    const generated = await client.session.generate(
      {
        sessionID,
        prompt: handoffPrompt,
      },
      requestOptions,
    );
    if (generated.text.trim().length > 0) {
      summaryText = truncateText(
        redactSecrets(generated.text.trim(), secrets),
        deps.config.maxMessageChars,
      ).text;
      generatedByModel = true;
    }
  } catch (error) {
    // A timeout/abort must stop the handoff cleanly instead of falling back to
    // another SDK call (and burning tokens) past the caller's budget.
    throwIfAborted(signal);
    deps.logger.warn("session.generate failed; falling back to compact message excerpt", {
      session_id: sessionID,
      error: formatSafeError(error, secrets),
    });
  }

  if (!generatedByModel) {
    throwIfAborted(signal);
    const messagesRes = await client.message.list(
      {
        sessionID,
        limit: 20,
        order: "desc",
      },
      requestOptions,
    );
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
