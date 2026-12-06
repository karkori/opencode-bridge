import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeJsonFileAtomic, writeTextFileAtomic } from "../../src/fs-atomic.js";

const tempDirs: string[] = [];
const isPosix = process.platform !== "win32";

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oc-bridge-fs-atomic-"));
  tempDirs.push(dir);
  return dir;
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

async function tempSiblings(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("writeTextFileAtomic", () => {
  it("creates parent directories and writes UTF-8 text with POSIX modes", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "nested", "deep", "notes.txt");
    const contents = "héllo — 世界\nline two\n";

    await writeTextFileAtomic(filePath, contents);

    expect(await readFile(filePath, "utf8")).toBe(contents);
    if (isPosix) {
      expect(await modeOf(join(root, "nested"))).toBe(0o700);
      expect(await modeOf(join(root, "nested", "deep"))).toBe(0o700);
      expect(await modeOf(filePath)).toBe(0o600);
    }
  });

  it("overwrites an existing file without leaving temporary siblings behind", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "state.txt");
    await writeFile(filePath, "old contents\n", "utf8");

    await writeTextFileAtomic(filePath, "new contents\n");

    expect(await readFile(filePath, "utf8")).toBe("new contents\n");
    expect(await tempSiblings(root)).toEqual([]);
    expect(await readdir(root)).toEqual(["state.txt"]);
  });

  it("keeps exactly one complete value under concurrent writers", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "concurrent.txt");
    const values = Array.from({ length: 8 }, (_, index) => `writer-${index}\n`);

    await Promise.all(values.map((value) => writeTextFileAtomic(filePath, value)));

    expect(values).toContain(await readFile(filePath, "utf8"));
    expect(await tempSiblings(root)).toEqual([]);
  });

  it("honours custom file and directory modes on POSIX", async () => {
    if (!isPosix) return;

    const root = await makeTempDir();
    const filePath = join(root, "private", "custom.txt");

    await writeTextFileAtomic(filePath, "custom\n", { mode: 0o640, dirMode: 0o750 });

    expect(await modeOf(join(root, "private"))).toBe(0o750);
    expect(await modeOf(filePath)).toBe(0o640);
  });

  it("cleans up its temporary file when the target cannot be replaced", async () => {
    const root = await makeTempDir();
    const targetPath = join(root, "target");
    await mkdir(targetPath, { recursive: true });

    await expect(writeTextFileAtomic(targetPath, "payload\n")).rejects.toBeInstanceOf(Error);

    expect((await stat(targetPath)).isDirectory()).toBe(true);
    expect(await tempSiblings(root)).toEqual([]);
  });
});

describe("writeJsonFileAtomic", () => {
  it("writes pretty JSON with a trailing newline and restrictive POSIX mode", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "settings", "preferences.json");
    const payload = {
      schema_version: 1,
      label: "configuración",
      nested: { enabled: true, retries: 3 },
      values: ["a", "b", "c"],
    };

    await writeJsonFileAtomic(filePath, payload);

    const contents = await readFile(filePath, "utf8");
    expect(contents).toBe(`${JSON.stringify(payload, null, 2)}\n`);
    expect(contents.endsWith("\n")).toBe(true);
    expect(JSON.parse(contents)).toEqual(payload);
    if (isPosix) {
      expect(await modeOf(join(root, "settings"))).toBe(0o700);
      expect(await modeOf(filePath)).toBe(0o600);
    }
  });

  it("replaces an existing JSON document without leaving temporary siblings", async () => {
    const root = await makeTempDir();
    const filePath = join(root, "telemetry.json");
    await writeFile(filePath, '{"schema_version":1,"totals":{"tool_calls":9}}\n', "utf8");

    await writeJsonFileAtomic(filePath, { schema_version: 1, totals: { tool_calls: 0 } });

    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual({
      schema_version: 1,
      totals: { tool_calls: 0 },
    });
    expect(await tempSiblings(root)).toEqual([]);
    expect(await readdir(root)).toEqual(["telemetry.json"]);
  });
});
