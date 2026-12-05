import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger.js";
import { generateSessionSummary } from "../../src/opencode/handoff.js";
import { fetchChildSessionActivity, listActiveBackgroundJobs } from "../../src/opencode/jobs.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });
const SECRET = "sk-handoff-secret-12345";

function sessionInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ses_handoff1234",
    projectID: "proj_1",
    title: "Release prep",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    outcome: "succeeded" as const,
    location: { directory: "/workspace/app" },
    ...overrides,
  };
}

function childSession(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return sessionInfo({
    id,
    parentID: "ses_parent1234",
    title: `Child ${id}`,
    model: undefined,
    agent: "runner",
    ...overrides,
  });
}

function userMessage(id: string, text: string, created = 1_000): Record<string, unknown> {
  return { id, type: "user", text, time: { created } };
}

function assistantMessage(
  id: string,
  text: string,
  created = 2_000,
  completed?: number,
): Record<string, unknown> {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    time: { created, ...(completed !== undefined ? { completed } : {}) },
    content: text.length > 0 ? [{ type: "text", text }] : [],
  };
}

function handoffDeps(overrides: { maxDiffChars?: number; maxMessageChars?: number } = {}) {
  return {
    config: {
      maxDiffChars: overrides.maxDiffChars ?? 4_000,
      maxMessageChars: overrides.maxMessageChars ?? 2_000,
    },
    logger: silentLogger,
    getSecrets: () => [SECRET],
  };
}

describe("generateSessionSummary", () => {
  it("uses session.generate with the focus prompt, redacts secrets, and includes a redacted diff", async () => {
    const generate = vi.fn().mockResolvedValue({
      text: `# Handoff\n\nKeep ${SECRET} out of the brief.`,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
    });
    const prompt = vi.fn();
    const compact = vi.fn();
    const interrupt = vi.fn();

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockResolvedValue([
          {
            file: "src/app.ts",
            patch: `+const token = "${SECRET}";`,
            additions: 1,
            deletions: 0,
            status: "modified",
          },
        ]),
        generate,
        prompt,
        compact,
        interrupt,
      },
      message: { list: vi.fn() },
    } as unknown as OpenCodeClient;

    const result = await generateSessionSummary(
      fakeClient,
      { session_id: "ses_handoff1234", focus: "release blockers" },
      handoffDeps(),
    );

    expect(generate).toHaveBeenCalledTimes(1);
    const generateArgs = generate.mock.calls[0]?.[0] as
      { readonly sessionID: string; readonly prompt: string } | undefined;
    expect(generateArgs?.sessionID).toBe("ses_handoff1234");
    expect(generateArgs?.prompt).toContain("Special focus requested by the user: release blockers");
    expect(result.session_id).toBe("ses_handoff1234");
    expect(result.title).toBe("Release prep");
    expect(result.cwd).toBe("/workspace/app");
    expect(result.model).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(result.agent).toBe("build");
    expect(result.generated_by_model).toBe(true);
    expect(result.summary).toContain("[REDACTED]");
    expect(result.summary).not.toContain(SECRET);
    expect(result.diff?.files_changed).toBe(1);
    expect(result.diff?.files[0]?.patch).toContain("[REDACTED]");
    expect(result.diff?.files[0]?.patch).not.toContain(SECRET);
    // Handoff must never mutate the OpenCode session or compact its history.
    expect(prompt).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("falls back to a compact transcript when session.generate is unavailable", async () => {
    const warn = vi.fn();
    const prompt = vi.fn();
    const compact = vi.fn();
    const interrupt = vi.fn();
    const messages = [
      assistantMessage("msg_a", `Fixed the release script. Token: ${SECRET}`, 2_000, 2_500),
      userMessage("msg_u", `Please fix the release script with ${SECRET}`, 1_000),
    ];

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockResolvedValue([]),
        prompt,
        compact,
        interrupt,
      },
      message: { list: vi.fn().mockResolvedValue({ data: messages, cursor: {} }) },
    } as unknown as OpenCodeClient;

    const result = await generateSessionSummary(
      fakeClient,
      { session_id: "ses_handoff1234" },
      {
        ...handoffDeps(),
        logger: { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() },
      },
    );

    expect(result.generated_by_model).toBe(false);
    expect(result.summary).toContain("- [user] Please fix the release script with [REDACTED]");
    expect(result.summary).toContain("- [assistant] Fixed the release script. Token: [REDACTED]");
    expect(result.summary).not.toContain(SECRET);
    expect(result.diff).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "session.generate failed; falling back to compact message excerpt",
      expect.objectContaining({ session_id: "ses_handoff1234" }),
    );
    expect(prompt).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("falls back when session.generate throws at runtime and redacts the logged error", async () => {
    const warn = vi.fn();
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockResolvedValue([]),
        generate: vi.fn().mockRejectedValue(new Error(`provider rejected ${SECRET}`)),
      },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [userMessage("msg_u", "Only a user turn", 1_000)],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    const result = await generateSessionSummary(
      fakeClient,
      { session_id: "ses_handoff1234" },
      {
        ...handoffDeps(),
        logger: { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() },
      },
    );

    expect(result.generated_by_model).toBe(false);
    expect(result.summary).toContain("- [user] Only a user turn");
    expect(warn).toHaveBeenCalledTimes(1);
    const warnArgs = warn.mock.calls[0] as [string, Record<string, unknown>] | undefined;
    expect(warnArgs?.[0]).toBe("session.generate failed; falling back to compact message excerpt");
    expect(warnArgs?.[1]).toMatchObject({ session_id: "ses_handoff1234" });
    expect(String(warnArgs?.[1]?.["error"])).toContain("[REDACTED]");
    expect(String(warnArgs?.[1]?.["error"])).not.toContain(SECRET);
  });

  it("bounds and redacts the fallback summary", async () => {
    const longText = `line ${SECRET} ${"x".repeat(400)}`;
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockRejectedValue(new Error("diff unavailable")),
        generate: vi.fn().mockRejectedValue(new Error("not supported")),
      },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            assistantMessage("msg_a", longText, 2_000, 2_500),
            userMessage("msg_u", longText, 1_000),
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    const maxMessageChars = 60;
    const result = await generateSessionSummary(
      fakeClient,
      { session_id: "ses_handoff1234" },
      handoffDeps({ maxMessageChars }),
    );

    expect(result.summary.length).toBeLessThanOrEqual(maxMessageChars);
    expect(result.summary.endsWith("…[truncated]")).toBe(true);
    expect(result.summary).not.toContain(SECRET);
    expect(result.diff).toBeUndefined();
  });
});

describe("listActiveBackgroundJobs", () => {
  const secret = "sk-job-secret-98765";

  it("lists running jobs plus discovered children with elapsed time, labels, and live activity", async () => {
    const now = Date.now();
    const jobStarted = now - 4_200;
    const jobList = vi.fn().mockResolvedValue([
      {
        kind: "subagent",
        id: "job_1",
        sessionID: "ses_parent1234",
        status: "running",
        agent: "runner",
        description: `Build with ${secret}`,
        childSessionID: "ses_childACT1",
        time: { created: jobStarted, started: jobStarted },
      },
      {
        kind: "shell",
        id: "job_2",
        sessionID: "ses_parent1234",
        status: "running",
        command: `npm test --token=${secret}\necho second line`,
        time: { created: jobStarted, started: jobStarted },
      },
      {
        kind: "shell",
        id: "job_3",
        sessionID: "ses_parent1234",
        status: "completed",
        command: "echo done",
        time: { created: jobStarted, started: jobStarted },
      },
    ]);
    const sessionList = vi.fn().mockResolvedValue({
      data: [
        childSession("ses_childACT1"),
        childSession("ses_childBUSY9", {
          title: "Busy child",
          time: { created: now - 9_000, updated: now, busy: now - 3_000, idle: now - 9_000 },
        }),
        childSession("ses_childIDLE1", { title: "Idle child" }),
      ],
      cursor: {},
    });
    const messageList = vi.fn().mockImplementation((input: { sessionID: string }) => {
      if (input.sessionID === "ses_childACT1") {
        return Promise.resolve({
          data: [
            {
              id: "msg_child_1",
              type: "assistant",
              agent: "runner",
              model: { providerID: "p", id: "m" },
              time: { created: now - 1_000 },
              content: [
                {
                  type: "tool",
                  id: "tool_1",
                  name: "shell",
                  time: { created: now - 900 },
                  state: {
                    status: "running",
                    input: { command: `deploy ${secret}` },
                    metadata: {},
                  },
                },
              ],
            },
          ],
          cursor: {},
        });
      }
      return Promise.resolve({
        data: [assistantMessage("msg_child_2", `Working on ${secret}`, now - 2_000, now - 1_500)],
        cursor: {},
      });
    });

    const fakeClient = {
      session: { list: sessionList, active: vi.fn() },
      message: { list: messageList },
      experimental: { job: { list: jobList } },
    } as unknown as OpenCodeClient;

    const jobs = await listActiveBackgroundJobs(
      fakeClient,
      "ses_parent1234",
      [secret],
      { ses_childBUSY9: "running" },
      true,
    );

    expect(jobs).toHaveLength(3);
    expect(sessionList).toHaveBeenCalledWith({
      parentID: "ses_parent1234",
      limit: 20,
      archived: false,
    });

    const subagent = jobs.find((job) => job.id === "job_1");
    expect(subagent).toMatchObject({
      kind: "subagent",
      status: "running",
      label: "runner: Build with [REDACTED]",
      child_session_id: "ses_childACT1",
    });
    expect(String(subagent?.current_activity)).toContain("shell(running)");
    expect(String(subagent?.current_activity)).toContain("[REDACTED]");
    expect(String(subagent?.current_activity)).not.toContain(secret);
    expect(subagent?.elapsed_seconds).toBeGreaterThanOrEqual(4);

    const shell = jobs.find((job) => job.id === "job_2");
    expect(shell).toMatchObject({
      kind: "shell",
      label: "npm test --token=[REDACTED]",
    });
    expect(typeof shell?.elapsed_seconds).toBe("number");
    expect(jobs.some((job) => job.id === "job_3")).toBe(false);

    const busyChild = jobs.find((job) => job.id === "ses_childBUSY9");
    expect(busyChild).toMatchObject({
      kind: "subagent",
      status: "running",
      label: "Busy child",
      child_session_id: "ses_childBUSY9",
      current_activity: "Working on [REDACTED]",
    });
    expect(busyChild?.elapsed_seconds).toBeGreaterThanOrEqual(2);
    expect(jobs.some((job) => job.id === "ses_childIDLE1")).toBe(false);
    // The child from job.list is deduplicated against session.list discovery.
    expect(jobs.filter((job) => job.id === "job_1")).toHaveLength(1);
  });

  it("survives job.list, session.list, and session.active failures", async () => {
    const fakeClient = {
      session: {
        list: vi.fn().mockRejectedValue(new Error("session.list down")),
        active: vi.fn().mockRejectedValue(new Error("session.active down")),
      },
      message: { list: vi.fn() },
      experimental: {
        job: { list: vi.fn().mockRejectedValue(new Error("job.list down")) },
      },
    } as unknown as OpenCodeClient;

    await expect(listActiveBackgroundJobs(fakeClient, "ses_parent1234", [secret])).resolves.toEqual(
      [],
    );
  });

  it("still discovers running children when experimental.job is unavailable", async () => {
    const fakeClient = {
      session: {
        list: vi.fn().mockResolvedValue({
          data: [childSession("ses_childBUSY9", { title: "Discovered child" })],
          cursor: {},
        }),
        active: vi.fn().mockResolvedValue({}),
      },
      message: { list: vi.fn() },
    } as unknown as OpenCodeClient;

    const jobs = await listActiveBackgroundJobs(fakeClient, "ses_parent1234", [secret], {
      ses_childBUSY9: "running",
    });

    expect(jobs).toEqual([
      expect.objectContaining({
        id: "ses_childBUSY9",
        kind: "subagent",
        status: "running",
        label: "Discovered child",
        child_session_id: "ses_childBUSY9",
      }),
    ]);
    expect(fakeClient.session.active).not.toHaveBeenCalled();
  });

  it("keeps the job when a per-child activity lookup fails", async () => {
    const fakeClient = {
      session: {
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        active: vi.fn().mockResolvedValue({}),
      },
      message: { list: vi.fn().mockRejectedValue(new Error("message.list down")) },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([
            {
              kind: "subagent",
              id: "job_1",
              sessionID: "ses_parent1234",
              status: "running",
              agent: "runner",
              description: "Build with tests",
              childSessionID: "ses_childACT1",
              time: { created: Date.now() - 1_000 },
            },
          ]),
        },
      },
    } as unknown as OpenCodeClient;

    const jobs = await listActiveBackgroundJobs(fakeClient, "ses_parent1234", [secret], {}, true);

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: "job_1",
      label: "runner: Build with tests",
    });
    expect(jobs[0]?.current_activity).toBeUndefined();
  });

  it("redacts secrets from child activity text and returns non-assistant silence", async () => {
    const activityClient = {
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              id: "msg_child_text",
              type: "assistant",
              agent: "runner",
              model: { providerID: "p", id: "m" },
              time: { created: 1_000, completed: 1_200 },
              content: [{ type: "text", text: `Streaming ${secret} output` }],
            },
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    const activity = await fetchChildSessionActivity(activityClient, "ses_childACT1", [secret]);
    expect(activity).toBe("Streaming [REDACTED] output");

    const emptyClient = {
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
    } as unknown as OpenCodeClient;
    await expect(
      fetchChildSessionActivity(emptyClient, "ses_childACT1", [secret]),
    ).resolves.toBeUndefined();
  });
});
