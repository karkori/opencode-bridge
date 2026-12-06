import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import {
  findWorkspaceFiles,
  getSessionStats,
  getSessionTodos,
  listPendingInboxAndForms,
  listWorkspaceCommands,
  listWorkspaceSkills,
  markSessionViewed,
  runSessionCommand,
} from "../../src/opencode/workspace-extras.js";

describe("src/opencode/workspace-extras", () => {
  it("lists, deduplicates, sorts, and redacts workspace commands", async () => {
    const client = {
      command: {
        list: vi.fn().mockResolvedValue({
          data: [
            { name: " review ", description: "Review using SECRET_TOK" },
            { name: "compact", description: "Compact context" },
            { name: "review", description: "Duplicate" },
            { name: "   " },
          ],
        }),
      },
    } as unknown as OpenCodeClient;

    const commands = await listWorkspaceCommands(client, "/repo", ["SECRET_TOK"]);
    expect(commands).toEqual([
      { name: "compact", description: "Compact context" },
      { name: "review", description: "Review using [REDACTED]" },
    ]);

    await expect(listWorkspaceCommands(client, "   ")).rejects.toThrow("non-empty directory");

    const noApi = { command: {} } as unknown as OpenCodeClient;
    expect(await listWorkspaceCommands(noApi, "/repo")).toEqual([]);
  });

  it("lists, deduplicates, sorts, and redacts workspace skills", async () => {
    const client = {
      skill: {
        list: vi.fn().mockResolvedValue({
          data: [
            { id: "zeta", name: "Zeta Skill", description: "Uses SECRET_KEY" },
            { id: "alpha", name: "", description: "   " },
            { id: "zeta", name: "Duplicate" },
          ],
        }),
      },
    } as unknown as OpenCodeClient;

    const skills = await listWorkspaceSkills(client, "/repo", ["SECRET_KEY"]);
    expect(skills).toEqual([
      { id: "alpha", name: "alpha" },
      { id: "zeta", name: "Zeta Skill", description: "Uses [REDACTED]" },
    ]);

    await expect(listWorkspaceSkills(client, "")).rejects.toThrow("non-empty directory");
    expect(await listWorkspaceSkills({ skill: {} } as unknown as OpenCodeClient, "/repo")).toEqual(
      [],
    );
  });

  it("finds workspace files with clamped limits, dedup, and redaction", async () => {
    const find = vi.fn().mockResolvedValue({
      data: [
        { path: "src/app.ts", type: "file" },
        { path: "src/app.ts", type: "file" },
        { path: "src/SECRET_DIR", type: "directory" },
        { path: "   ", type: "file" },
      ],
    });
    const client = { file: { find } } as unknown as OpenCodeClient;

    expect(await findWorkspaceFiles(client, { cwd: "/repo", query: "   " })).toEqual([]);
    await expect(findWorkspaceFiles(client, { cwd: " ", query: "app" })).rejects.toThrow(
      "non-empty directory",
    );

    const matches = await findWorkspaceFiles(client, { cwd: "/repo", query: "src", limit: 999 }, [
      "SECRET_DIR",
    ]);
    expect(find).toHaveBeenCalledWith({
      location: { directory: "/repo" },
      query: "src",
      type: "file",
      limit: 50,
    });
    expect(matches).toEqual([
      { path: "src/app.ts", type: "file" },
      { path: "src/[REDACTED]", type: "directory" },
    ]);

    expect(
      await findWorkspaceFiles({ file: {} } as unknown as OpenCodeClient, {
        cwd: "/repo",
        query: "a",
      }),
    ).toEqual([]);
  });

  it("enqueues slash commands and normalizes string/array arguments", async () => {
    const command = vi.fn().mockResolvedValue(undefined);
    const client = { session: { command } } as unknown as OpenCodeClient;

    const res = await runSessionCommand(client, {
      sessionID: "ses_cmd1",
      command: "///compact",
      arguments: ["--keep", "5"],
    });
    expect(res).toEqual({ session_id: "ses_cmd1", command: "compact", queued: true });
    expect(command).toHaveBeenCalledWith({
      sessionID: "ses_cmd1",
      name: "compact",
      text: "--keep 5",
    });

    await runSessionCommand(client, {
      sessionID: "ses_cmd1",
      command: "review",
      arguments: "HEAD~1",
    });
    expect(command).toHaveBeenLastCalledWith({
      sessionID: "ses_cmd1",
      name: "review",
      text: "HEAD~1",
    });

    await expect(
      runSessionCommand(client, { sessionID: "ses_cmd1", command: " / " }),
    ).rejects.toThrow("non-empty slash-command");

    await expect(
      runSessionCommand({ session: {} } as unknown as OpenCodeClient, {
        sessionID: "ses_cmd1",
        command: "compact",
      }),
    ).rejects.toThrow("does not expose session.command");
  });

  it("reads session todos from function, object.list, or missing endpoint", async () => {
    const fnClient = {
      session: {
        todo: vi
          .fn()
          .mockResolvedValue([
            { id: "t1", content: "Fix SECRET_BUG", status: "in_progress", priority: "high" },
            { title: "Fallback title" },
            { empty: true },
          ]),
      },
    } as unknown as OpenCodeClient;

    expect(await getSessionTodos(fnClient, "ses_todo1", ["SECRET_BUG"])).toEqual([
      { id: "t1", content: "Fix [REDACTED]", status: "in_progress", priority: "high" },
      { content: "Fallback title", status: "pending" },
    ]);

    const listClient = {
      session: {
        todo: {
          list: vi.fn().mockResolvedValue({ data: [{ text: "From list" }] }),
        },
      },
    } as unknown as OpenCodeClient;
    expect(await getSessionTodos(listClient, "ses_todo1")).toEqual([
      { content: "From list", status: "pending" },
    ]);

    expect(
      await getSessionTodos({ session: {} } as unknown as OpenCodeClient, "ses_todo1"),
    ).toEqual([]);
    expect(
      await getSessionTodos({ session: { todo: {} } } as unknown as OpenCodeClient, "ses_todo1"),
    ).toEqual([]);
  });

  it("marks sessions viewed across viewed, markViewed, view, and error fallbacks", async () => {
    expect(
      await markSessionViewed(
        { session: { viewed: vi.fn().mockResolvedValue(undefined) } } as unknown as OpenCodeClient,
        "ses_view1",
      ),
    ).toBe(true);

    expect(
      await markSessionViewed(
        {
          session: { markViewed: vi.fn().mockResolvedValue(undefined) },
        } as unknown as OpenCodeClient,
        "ses_view1",
      ),
    ).toBe(true);

    const view = vi.fn().mockResolvedValue(undefined);
    expect(
      await markSessionViewed({ session: { view } } as unknown as OpenCodeClient, "ses_view1"),
    ).toBe(true);
    expect(view).toHaveBeenCalledWith(expect.objectContaining({ sessionID: "ses_view1" }));

    expect(
      await markSessionViewed(
        {
          session: { viewed: vi.fn().mockRejectedValue(new Error("boom")) },
        } as unknown as OpenCodeClient,
        "ses_view1",
      ),
    ).toBe(false);

    expect(await markSessionViewed({ session: {} } as unknown as OpenCodeClient, "ses_view1")).toBe(
      false,
    );
  });

  it("combines session stats with experimental or legacy workspace stats", async () => {
    const expClient = {
      session: {
        get: vi.fn().mockResolvedValue({
          cost: 0.42,
          tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 20, write: 5 } },
        }),
      },
      experimental: {
        session: {
          stats: vi.fn().mockResolvedValue({
            sessions: 5,
            subagents: 2,
            prompts: 12,
            steps: 30,
            cost: 1.5,
            tokens: { input: 500, output: 200, reasoning: 0, cache: { read: 100, write: 0 } },
            activeDays: 3,
            streak: 2,
          }),
        },
      },
    } as unknown as OpenCodeClient;

    const snap = await getSessionStats(expClient, "ses_stat1");
    expect(snap).toEqual({
      session_id: "ses_stat1",
      cost_usd: 0.42,
      tokens: { input: 100, output: 50, reasoning: 10, cache_read: 20, cache_write: 5, total: 185 },
      workspace: {
        sessions: 5,
        subagents: 2,
        prompts: 12,
        steps: 30,
        cost_usd: 1.5,
        total_tokens: 800,
        active_days: 3,
        streak_days: 2,
      },
    });

    const legacyClient = {
      session: {
        get: vi.fn().mockRejectedValue(new Error("missing")),
        stats: vi.fn().mockResolvedValue({ sessions: 1, cost: 0.1 }),
      },
    } as unknown as OpenCodeClient;
    const legacySnap = await getSessionStats(legacyClient, "ses_stat2");
    expect(legacySnap.workspace?.sessions).toBe(1);
    expect(legacySnap.cost_usd).toBeUndefined();
  });

  it("lists and redacts pending inbox items and interactive forms", async () => {
    const client = {
      session: {
        inbox: {
          list: vi.fn().mockResolvedValue([
            {
              id: "inb_1",
              type: "user",
              delivery: "steer",
              time: { created: 1_700_000_000_000 },
              payload: { text: "Use token SECRET_INB" },
            },
            { id: "   ", type: "user", delivery: "queue" },
          ]),
        },
        form: {
          list: vi.fn().mockResolvedValue([
            {
              id: "frm_1",
              title: "Approve SECRET_FORM",
              fields: [{ name: "ok" }, { name: "why" }],
            },
            { id: "frm_2" },
          ]),
        },
      },
    } as unknown as OpenCodeClient;

    const result = await listPendingInboxAndForms(client, "ses_inb1", [
      "SECRET_INB",
      "SECRET_FORM",
    ]);
    expect(result.inboxCount).toBe(1);
    expect(result.inboxItems[0]).toMatchObject({
      id: "inb_1",
      type: "user",
      delivery: "steer",
      text: "Use token [REDACTED]",
    });
    expect(result.formsCount).toBe(2);
    expect(result.forms[0]).toEqual({
      id: "frm_1",
      title: "Approve [REDACTED]",
      field_count: 2,
    });
    expect(result.forms[1]).toEqual({
      id: "frm_2",
      title: "(untitled form)",
      field_count: 0,
    });
  });
});
