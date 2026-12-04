import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { buildTimelineItems, fetchSessionTimeline } from "../../src/opencode/timeline.js";

describe("timeline mapping", () => {
  it("preserves reasoning, tool status/duration/output, shell output, compaction summary, and redacts secrets", () => {
    const secret = "sk-super-secret-token-999";
    const messages = [
      {
        id: "msg_u1",
        type: "user",
        text: `Check token ${secret}`,
        time: { created: 1_700_000_000_000 },
      },
      {
        id: "msg_sys",
        type: "system",
        text: "system prompt",
        time: { created: 1_700_000_000_100 },
      },
      {
        id: "msg_a1",
        type: "assistant",
        agent: "build",
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" },
        finish: "tool-calls",
        cost: 0.0042,
        tokens: { input: 100, output: 50, reasoning: 20, cache: { read: 10, write: 0 } },
        time: { created: 1_700_000_001_000, completed: 1_700_000_004_500 },
        content: [
          {
            type: "reasoning",
            text: `Thinking about ${secret}`,
            time: { created: 1_700_000_001_000, completed: 1_700_000_002_200 },
          },
          {
            type: "reasoning",
            text: "   ",
            time: { created: 1_700_000_002_200, completed: 1_700_000_002_300 },
          },
          {
            type: "tool",
            id: "tool_1",
            name: "read",
            time: { created: 1_700_000_002_300, completed: 1_700_000_002_800 },
            state: {
              status: "completed",
              input: { path: "src/app.ts" },
              content: [
                { type: "text", text: `const k = "${secret}";` },
                { type: "file", uri: "file:///tmp/out.txt", mime: "text/plain", name: "out.txt" },
              ],
            },
          },
          {
            type: "tool",
            id: "tool_2",
            name: "bash",
            time: { created: 1_700_000_002_900, completed: 1_700_000_003_400 },
            state: {
              status: "error",
              input: { command: `curl -H "${secret}" http://localhost` },
              error: { type: "exec", message: `Failed with ${secret}` },
            },
          },
          {
            type: "text",
            text: `Done using ${secret}.`,
          },
        ],
      },
      {
        id: "msg_sh1",
        type: "shell",
        shellID: "sh_1",
        command: `echo ${secret}`,
        status: "exited",
        exit: 0,
        output: { output: `out: ${secret}`, cursor: 1, size: 20, truncated: false },
        time: { created: 1_700_000_005_000, completed: 1_700_000_005_200 },
      },
      {
        id: "msg_cmp1",
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: `Compacted ${secret}`,
        time: { created: 1_700_000_006_000 },
      },
    ] as unknown as SessionMessageInfo[];

    const items = buildTimelineItems(messages, [secret]);
    expect(items).toHaveLength(4);

    const user = items[0]!;
    expect(user.kind).toBe("user");
    if (user.kind === "user") {
      expect(user.text).toBe("Check token [REDACTED]");
      expect(user.truncated).toBe(false);
    }

    const assistant = items[1]!;
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.in_progress).toBe(false);
      expect(assistant.model).toBe("opencode-go/deepseek-v4.1-flash#high");
      expect(assistant.cost_usd).toBe(0.0042);
      expect(assistant.tokens).toEqual({ input: 100, output: 50, reasoning: 20, total: 180 });
      expect(assistant.reasoning).toEqual([
        { text: "Thinking about [REDACTED]", truncated: false, duration_ms: 1200 },
      ]);
      expect(assistant.tools).toHaveLength(2);
      expect(assistant.tools[0]).toMatchObject({
        id: "tool_1",
        name: "read",
        status: "completed",
        summary: "src/app.ts",
        output_preview: 'const k = "[REDACTED]";\n[file: out.txt]',
        output_truncated: false,
        duration_ms: 500,
      });
      expect(assistant.tools[1]).toMatchObject({
        id: "tool_2",
        name: "bash",
        status: "error",
        summary: 'curl -H "[REDACTED]" http://localhost',
        error: "Failed with [REDACTED]",
        duration_ms: 500,
      });
      expect(assistant.text).toBe("Done using [REDACTED].");
    }

    const shell = items[2]!;
    expect(shell.kind).toBe("shell");
    if (shell.kind === "shell") {
      expect(shell.command).toBe("echo [REDACTED]");
      expect(shell.exit).toBe(0);
      expect(shell.output_preview).toBe("out: [REDACTED]");
      expect(shell.output_truncated).toBe(false);
    }

    const compaction = items[3]!;
    expect(compaction.kind).toBe("compaction");
    if (compaction.kind === "compaction") {
      expect(compaction.status).toBe("completed");
      expect(compaction.summary).toBe("Compacted [REDACTED]");
    }
  });

  it("enforces caps and marks truncated flags", () => {
    const long = "x".repeat(500);
    const messages = [
      {
        id: "msg_u",
        type: "user",
        text: long,
        time: { created: 1_700_000_000_000 },
      },
      {
        id: "msg_a",
        type: "assistant",
        agent: "build",
        model: { providerID: "p", id: "m" },
        time: { created: 1_700_000_001_000, completed: 1_700_000_002_000 },
        content: [
          { type: "reasoning", text: long },
          {
            type: "tool",
            id: "t1",
            name: "bash",
            time: { created: 1_700_000_001_100 },
            state: {
              status: "completed",
              input: { command: "ls" },
              content: [{ type: "text", text: long }],
            },
          },
          { type: "text", text: long },
        ],
      },
    ] as unknown as SessionMessageInfo[];

    const items = buildTimelineItems(messages, [], {
      userChars: 40,
      assistantChars: 40,
      reasoningChars: 40,
      toolOutputChars: 40,
      shellOutputChars: 40,
    });
    expect(items[0]?.kind === "user" && items[0].truncated).toBe(true);
    const a = items[1]!;
    if (a.kind === "assistant") {
      expect(a.text_truncated).toBe(true);
      expect(a.reasoning[0]?.truncated).toBe(true);
      expect(a.tools[0]?.output_truncated).toBe(true);
    }
  });

  it("fetchSessionTimeline reverses desc order and sets pagination cursor", async () => {
    const listMock = vi.fn().mockResolvedValue({
      data: [
        {
          id: "msg_2",
          type: "assistant",
          agent: "build",
          model: { providerID: "p", id: "m" },
          time: { created: 2 },
          content: [{ type: "text", text: "second" }],
        },
        { id: "msg_1", type: "user", text: "first", time: { created: 1 } },
      ],
      cursor: { next: "cur_older" },
    });
    const fakeClient = { message: { list: listMock } } as unknown as OpenCodeClient;

    const result = await fetchSessionTimeline(fakeClient, {
      sessionID: "ses_abc123",
      limit: 40,
    });

    expect(listMock).toHaveBeenCalledWith({
      sessionID: "ses_abc123",
      limit: 40,
      order: "desc",
    });
    expect(result.items.map((i) => i.id)).toEqual(["msg_1", "msg_2"]);
    expect(result.has_more).toBe(true);
    expect(result.next_cursor).toBe("cur_older");
  });
});
