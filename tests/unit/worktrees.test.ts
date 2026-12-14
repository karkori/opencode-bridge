import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenCodeClient } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorktree,
  getVcsSnapshot,
  listWorktrees,
  moveSessionToDirectory,
  removeWorktree,
} from "../../src/opencode/worktrees.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("src/opencode/worktrees", () => {
  it("resolves project via location.get and lists worktrees with fallback names", async () => {
    const repo = makeTempDir("ocb-wt-list-");
    const wtA = path.join(repo, "wt-alpha");
    const client = {
      location: {
        get: vi.fn().mockResolvedValue({ project: { id: "prj_1" } }),
      },
      worktree: {
        list: vi.fn().mockResolvedValue([
          { directory: wtA, strategy: "git" },
          { directory: path.join(repo, "wt-beta"), name: "Beta SECRET_X", branch: "feat/beta" },
        ]),
      },
    } as unknown as OpenCodeClient;

    const list = await listWorktrees(client, repo, ["SECRET_X"]);
    expect(list).toEqual([
      { directory: wtA, name: "wt-alpha", strategy: "git" },
      {
        directory: path.join(repo, "wt-beta"),
        name: "wt-beta",
      },
    ]);
  });

  it("falls back to project.list when location.get fails", async () => {
    const repo = makeTempDir("ocb-wt-projlist-");
    const client = {
      location: {
        get: vi.fn().mockRejectedValue(new Error("no location.get")),
      },
      project: {
        list: vi.fn().mockResolvedValue([{ id: "prj_fallback", canonical: repo }]),
      },
      worktree: {
        list: vi.fn().mockResolvedValue([]),
      },
    } as unknown as OpenCodeClient;

    expect(await listWorktrees(client, repo)).toEqual([]);
    expect(client.worktree.list).toHaveBeenCalledWith({ projectID: "prj_fallback" });
  });

  it("creates a worktree, runs safe start_command, and blocks readonly/unsafe inputs", async () => {
    const root = makeTempDir("ocb-wt-create-");
    const repo = path.join(root, "repo");
    const createdWt = path.join(root, "wt-feat");
    mkdirSync(repo);
    mkdirSync(createdWt);

    const shellCreate = vi.fn().mockResolvedValue({ id: "sh_1" });
    const client = {
      location: { get: vi.fn().mockResolvedValue({ project: { id: "prj_create" } }) },
      worktree: {
        create: vi.fn().mockResolvedValue({
          directory: createdWt,
          name: "feat-1",
          strategy: "git",
        }),
      },
      shell: { create: shellCreate },
    } as unknown as OpenCodeClient;

    // Readonly blocked
    await expect(createWorktree(client, { cwd: repo, permissionMode: "readonly" })).rejects.toThrow(
      "readonly",
    );

    // Invalid git branch blocked
    await expect(
      createWorktree(client, { cwd: repo, branch: "--upload-pack=evil", permissionMode: "safe" }),
    ).rejects.toThrow(/branch/i);

    // Unsafe start_command blocked before creating worktree
    await expect(
      createWorktree(client, {
        cwd: repo,
        branch: "feat/test",
        startCommand: "rm -rf /",
        permissionMode: "safe",
      }),
    ).rejects.toThrow(/start_command rejected/i);
    expect(client.worktree.create).not.toHaveBeenCalled();

    // Happy path with allowedRoots + safe start_command (auto mode allows non-destructive shell)
    const res = await createWorktree(client, {
      cwd: repo,
      branch: "feat/test",
      startCommand: "npm test",
      allowedRoots: [root],
      permissionMode: "auto",
    });
    expect(res).toMatchObject({
      directory: createdWt,
      start_command: { started: true },
    });
    expect(shellCreate).toHaveBeenCalledOnce();
  });

  it("guards removeWorktree against readonly, primary cwd, non-members, and allowedRoots", async () => {
    const root = makeTempDir("ocb-wt-rm-");
    const repo = path.join(root, "repo");
    const wt = path.join(root, "wt-1");
    const rogue = path.join(root, "rogue");
    mkdirSync(repo);
    mkdirSync(wt);
    mkdirSync(rogue);

    const remove = vi.fn().mockResolvedValue(undefined);
    const client = {
      location: { get: vi.fn().mockResolvedValue({ project: { id: "prj_rm" } }) },
      worktree: {
        list: vi.fn().mockResolvedValue([{ directory: wt, name: "wt-1" }]),
        remove,
      },
    } as unknown as OpenCodeClient;

    await expect(
      removeWorktree(client, { cwd: repo, directory: wt, permissionMode: "readonly" }),
    ).rejects.toThrow("readonly");

    await expect(
      removeWorktree(client, { cwd: repo, directory: repo, permissionMode: "safe" }),
    ).rejects.toThrow(/primary workspace/i);

    await expect(
      removeWorktree(client, { cwd: repo, directory: rogue, permissionMode: "safe" }),
    ).rejects.toThrow(/registered worktree/i);

    await removeWorktree(client, {
      cwd: repo,
      directory: wt,
      force: true,
      allowedRoots: [root],
      permissionMode: "safe",
    });
    expect(remove).toHaveBeenCalledWith({
      projectID: "prj_rm",
      directory: wt,
      force: true,
    });
  });

  it("moves a session to a new directory and reads workspace VCS snapshot", async () => {
    const dir = makeTempDir("ocb-wt-vcs-");
    const move = vi.fn().mockResolvedValue(undefined);
    const client = {
      session: { move },
      vcs: {
        get: vi.fn().mockResolvedValue({
          data: { branch: { current: "main" } },
        }),
        status: vi.fn().mockResolvedValue({
          data: { dirty: true, ahead: 2, behind: 1 },
        }),
        branch: {
          list: vi.fn().mockResolvedValue({ data: ["main", "feat/x"] }),
        },
      },
    } as unknown as OpenCodeClient;

    const moved = await moveSessionToDirectory(client, {
      sessionID: "ses_move1",
      directory: dir,
    });
    expect(moved).toEqual({ session_id: "ses_move1", directory: dir });
    expect(move).toHaveBeenCalledWith({
      sessionID: "ses_move1",
      directory: dir,
    });

    const vcs = await getVcsSnapshot(client, dir);
    expect(vcs).toMatchObject({
      branch: "main",
      branches: ["main", "feat/x"],
    });
  });
});
