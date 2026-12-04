import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OpenCodeClient, SessionInfo, SessionMessageInfo } from "@opencode/client";
import { redactSecrets } from "../config.js";
import { formatCompactMessages } from "../formatters.js";
import { assertValidSessionId, formatModelRef } from "../security.js";
import type { ExportSessionResult } from "./types.js";

const EXPORT_MAX_MESSAGE_CHARS = 32_000;

function formatRoleHeading(role: string): string {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "compaction":
      return "Compaction";
    default:
      return role;
  }
}

/**
 * Exports a complete OpenCode session transcript as sanitized Markdown.
 * Prefers `client.experimental.session.export` and falls back to `session.get` + `message.list`.
 */
export async function exportSessionMarkdown(
  client: OpenCodeClient,
  sessionId: string,
  secrets: readonly (string | undefined)[],
  saveToFile = false,
): Promise<ExportSessionResult> {
  const sessionID = assertValidSessionId(sessionId);

  let info: SessionInfo;
  let messages: readonly SessionMessageInfo[];

  const experimentalExport = client.experimental?.session?.export;
  if (typeof experimentalExport === "function") {
    const transfer = await experimentalExport({ sessionID });
    info = transfer.info;
    messages = transfer.messages;
  } else {
    const [sessionInfo, messagesRes] = await Promise.all([
      client.session.get({ sessionID }),
      client.message.list({ sessionID, limit: 200, order: "asc" }),
    ]);
    info = sessionInfo;
    messages = messagesRes.data;
  }

  const title = info.title?.trim() || "(untitled)";
  const modelStr = formatModelRef(info.model);
  const compact = formatCompactMessages(messages, EXPORT_MAX_MESSAGE_CHARS, undefined, {
    secrets,
  });

  const lines: string[] = [
    `# ${title}`,
    "",
    `- **Session ID:** \`${info.id}\``,
    `- **Workspace:** \`${info.location.directory}\``,
    `- **Model:** ${modelStr ? `\`${modelStr}\`` : "(default)"}`,
    ...(info.agent ? [`- **Agent:** \`${info.agent}\``] : []),
    `- **Exported at:** ${new Date().toISOString()}`,
    "",
    "---",
  ];

  if (compact.length === 0) {
    lines.push("", "_No messages in this session._");
  } else {
    for (const msg of compact) {
      lines.push("", `## ${formatRoleHeading(msg.role)}`);
      if (msg.created_at) {
        lines.push(`_${msg.created_at}_`);
      }
      if (msg.tools_used && msg.tools_used.length > 0) {
        lines.push(`Tools: \`${msg.tools_used.join("`, `")}\``);
      }
      if (msg.error) {
        lines.push("", `> **Error:** ${msg.error}`);
      }
      if (msg.text) {
        lines.push("", msg.text);
      }
    }
  }

  const markdown = redactSecrets(lines.join("\n"), secrets);
  let savedPath: string | undefined;
  if (saveToFile) {
    const exportsDir = path.join(info.location.directory, ".opencode", "exports");
    await mkdir(exportsDir, { recursive: true });
    savedPath = path.join(exportsDir, `opencode-${info.id}.md`);
    await writeFile(savedPath, markdown, "utf8");
  }

  return {
    session_id: info.id,
    title: redactSecrets(title, secrets),
    message_count: compact.length,
    markdown,
    ...(savedPath !== undefined ? { saved_path: savedPath } : {}),
  };
}
