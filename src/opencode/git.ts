import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const MAX_PARENT_HOPS = 16;

function parseHeadContents(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const refPrefix = "ref: ";
  if (trimmed.startsWith(refPrefix)) {
    const refTarget = trimmed.slice(refPrefix.length).trim();
    const headsPrefix = "refs/heads/";
    if (refTarget.startsWith(headsPrefix)) {
      return refTarget.slice(headsPrefix.length) || undefined;
    }
    return refTarget.split("/").pop() || undefined;
  }
  if (/^[0-9a-f]{7,64}$/i.test(trimmed)) {
    return `detached@${trimmed.slice(0, 7)}`;
  }
  return undefined;
}

/**
 * Resolves the current git branch for a workspace directory directly from `.git/HEAD`
 * as a fast, zero-subprocess fallback when OpenCode's VCS cache has not warmed up.
 */
export async function resolveGitBranchFromFs(startDir: string): Promise<string | undefined> {
  let current = path.resolve(startDir);

  for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
    const dotGitPath = path.join(current, ".git");
    try {
      const st = await stat(dotGitPath);
      if (st.isDirectory()) {
        const headRaw = await readFile(path.join(dotGitPath, "HEAD"), "utf8");
        return parseHeadContents(headRaw);
      }
      if (st.isFile()) {
        const pointer = await readFile(dotGitPath, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(pointer);
        if (match?.[1]) {
          const gitDir = path.resolve(current, match[1].trim());
          const headRaw = await readFile(path.join(gitDir, "HEAD"), "utf8");
          return parseHeadContents(headRaw);
        }
      }
    } catch {
      // Not a git root here; continue walking up
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return undefined;
}
