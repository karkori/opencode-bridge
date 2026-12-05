import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import type { OpenCodeClient } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPORT_MAX_PAGED_MESSAGES, exportSessionMarkdown } from "../../src/opencode/export.js";
import {
  MCP_APP_MIME_TYPE,
  OPENCODE_PANEL_URI,
  PANEL_MAX_BYTES,
  PANEL_PLACEHOLDER_MARKER,
  loadPanelHtml,
  registerPanelResource,
} from "../../src/ui-resource.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "oc-bridge-export-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface FakeSessionInfo {
  readonly id: string;
  readonly title: string;
  readonly location: { readonly directory: string };
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string };
  readonly agent?: string;
}

interface MessageListInput {
  readonly sessionID: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
  readonly cursor?: string;
}

interface FakeClientParts {
  readonly experimental?: {
    readonly session?: {
      readonly export?: (input: { readonly sessionID: string }) => Promise<unknown>;
    };
  };
  readonly session?: {
    readonly get?: (input: { readonly sessionID: string }) => Promise<unknown>;
  };
  readonly message?: {
    readonly list?: (input: MessageListInput) => Promise<unknown>;
  };
}

function asClient(parts: FakeClientParts): OpenCodeClient {
  return parts as unknown as OpenCodeClient;
}

function sessionInfo(directory: string, overrides: Partial<FakeSessionInfo> = {}): FakeSessionInfo {
  return {
    id: "ses_parent1234",
    title: "Exportable Session",
    location: { directory },
    ...overrides,
  };
}

function userMessage(index: number, text = `Message ${index}`): Record<string, unknown> {
  return {
    id: `msg_${index}`,
    sessionID: "ses_parent1234",
    type: "user",
    time: { created: index },
    text,
  };
}

function experimentalClient(info: FakeSessionInfo, messages: readonly unknown[]): FakeClientParts {
  return {
    experimental: {
      session: {
        export: () => Promise.resolve({ info, messages }),
      },
    },
  };
}

function paginatedMessages(
  all: readonly unknown[],
): (input: MessageListInput) => Promise<{ data: readonly unknown[]; cursor: { next?: string } }> {
  return (input) => {
    const offset = input.cursor !== undefined ? Number.parseInt(input.cursor, 10) : 0;
    const limit = input.limit ?? 200;
    const data = all.slice(offset, offset + limit);
    const nextOffset = offset + limit;
    return Promise.resolve({
      data,
      cursor: nextOffset < all.length ? { next: String(nextOffset) } : {},
    });
  };
}

async function tryCreateDirSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

describe("exportSessionMarkdown", () => {
  it("sanitizes daemon-supplied session ids before building the export filename", async () => {
    const workspace = await makeTempDir();
    const client = asClient(
      experimentalClient(
        sessionInfo(workspace, { id: "../../evil:name?*<>.md", title: "Unsafe ID" }),
        [userMessage(1, "Hello safe export")],
      ),
    );

    const exported = await exportSessionMarkdown(client, "ses_parent1234", [], true);
    const savedPath = exported.saved_path;
    expect(savedPath).toBeDefined();
    if (savedPath === undefined) return;

    expect(dirname(savedPath)).toBe(join(workspace, ".opencode", "exports"));
    const fileName = basename(savedPath);
    expect(fileName).toMatch(/^opencode-[A-Za-z0-9_-]+\.md$/);
    expect(fileName).not.toContain("..");
    expect(relative(join(workspace, ".opencode", "exports"), savedPath)).toBe(fileName);
    expect(await readFile(savedPath, "utf8")).toContain("Hello safe export");
  });

  it("falls back to full cursor pagination when experimental export fails at runtime", async () => {
    const workspace = await makeTempDir();
    const all = Array.from({ length: 450 }, (_, index) => userMessage(index + 1));
    const list = vi.fn(paginatedMessages(all));
    const client = asClient({
      experimental: {
        session: {
          export: vi.fn().mockRejectedValue(new Error("experimental export exploded")),
        },
      },
      session: { get: vi.fn().mockResolvedValue(sessionInfo(workspace)) },
      message: { list },
    });

    const exported = await exportSessionMarkdown(client, "ses_parent1234", [], false, {
      maxPreviewChars: 500_000,
    });

    expect(exported.message_count).toBe(450);
    expect(exported.markdown).toContain("Message 450");
    expect(exported.markdown).not.toContain("Transcript pagination was capped");
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls.map((call) => call[0].cursor)).toEqual([undefined, "200", "400"]);
  });

  it("bounds fallback pagination at the safe ceiling and notes the cap", async () => {
    const workspace = await makeTempDir();
    const all = Array.from({ length: EXPORT_MAX_PAGED_MESSAGES + 100 }, (_, index) =>
      userMessage(index + 1),
    );
    const list = vi.fn(paginatedMessages(all));
    const client = asClient({
      experimental: {
        session: {
          export: vi.fn().mockRejectedValue(new Error("runtime failure")),
        },
      },
      session: { get: vi.fn().mockResolvedValue(sessionInfo(workspace)) },
      message: { list },
    });

    const exported = await exportSessionMarkdown(client, "ses_parent1234", [], false, {
      maxPreviewChars: 500_000,
    });

    expect(exported.message_count).toBe(EXPORT_MAX_PAGED_MESSAGES);
    expect(exported.markdown).toContain(
      `Transcript pagination was capped at ${EXPORT_MAX_PAGED_MESSAGES} messages`,
    );
    expect(exported.markdown).toContain(`Message ${EXPORT_MAX_PAGED_MESSAGES}`);
    expect(exported.markdown).not.toContain(`Message ${EXPORT_MAX_PAGED_MESSAGES + 1}`);
    expect(list).toHaveBeenCalledTimes(EXPORT_MAX_PAGED_MESSAGES / 200);
  });

  it("bounds the returned preview while saving the full redacted transcript", async () => {
    const workspace = await makeTempDir();
    const messages = [
      userMessage(1, "Authorization: Bearer topsecret123 plus a marker super-secret-value"),
      ...Array.from({ length: 40 }, (_, index) =>
        userMessage(index + 2, index === 39 ? "Final transcript marker" : "x".repeat(5_000)),
      ),
    ];
    const client = asClient(experimentalClient(sessionInfo(workspace), messages));

    const exported = await exportSessionMarkdown(
      client,
      "ses_parent1234",
      ["super-secret-value", "topsecret123"],
      true,
      { maxPreviewChars: 2_000 },
    );

    expect(exported.markdown.length).toBeLessThanOrEqual(2_000);
    expect(exported.markdown).toContain("preview truncated");
    expect(exported.markdown).not.toContain("topsecret123");
    expect(exported.markdown).not.toContain("super-secret-value");

    const savedPath = exported.saved_path;
    expect(savedPath).toBeDefined();
    if (savedPath === undefined) return;
    const full = await readFile(savedPath, "utf8");
    expect(full.length).toBeGreaterThan(2_000);
    expect(full).toContain("Final transcript marker");
    expect(full).toContain("[REDACTED]");
    expect(full).not.toContain("topsecret123");
    expect(full).not.toContain("super-secret-value");
  });

  it("rejects writes when .opencode/exports is a symlink escaping the workspace", async () => {
    const workspace = await makeTempDir();
    const outside = await makeTempDir();
    await mkdir(join(workspace, ".opencode"), { recursive: true });
    const linked = await tryCreateDirSymlink(outside, join(workspace, ".opencode", "exports"));
    if (!linked) return;

    const client = asClient(experimentalClient(sessionInfo(workspace), [userMessage(1)]));
    await expect(exportSessionMarkdown(client, "ses_parent1234", [], true)).rejects.toThrow(
      /escapes the workspace|resolves outside the workspace/i,
    );
    expect((await readdir(outside)).filter((name) => name.startsWith("opencode-"))).toEqual([]);
  });

  it("rejects writes when .opencode itself is a symlink escaping the workspace", async () => {
    const workspace = await makeTempDir();
    const outside = await makeTempDir();
    const linked = await tryCreateDirSymlink(outside, join(workspace, ".opencode"));
    if (!linked) return;

    const client = asClient(experimentalClient(sessionInfo(workspace), [userMessage(1)]));
    await expect(exportSessionMarkdown(client, "ses_parent1234", [], true)).rejects.toThrow(
      /escapes the workspace|resolves outside the workspace/i,
    );
    expect((await readdir(outside)).filter((name) => name.startsWith("opencode-"))).toEqual([]);
  });
});

interface PanelUiMeta {
  readonly prefersBorder?: boolean;
  readonly csp?: {
    readonly connectDomains?: readonly string[];
    readonly resourceDomains?: readonly string[];
  };
}

interface PanelResourceConfig {
  readonly title?: string;
  readonly mimeType?: string;
  readonly _meta?: { readonly ui?: PanelUiMeta };
}

interface PanelReadResult {
  readonly contents: ReadonlyArray<{
    readonly uri?: string;
    readonly mimeType?: string;
    readonly text?: string;
    readonly _meta?: { readonly ui?: PanelUiMeta };
  }>;
}

describe("loadPanelHtml", () => {
  it("loads an env-provided .html regular file", async () => {
    const dir = await makeTempDir("oc-bridge-panel-");
    const file = join(dir, "custom-panel.html");
    await writeFile(file, "<!doctype html><html><body>custom panel</body></html>", "utf8");
    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", file);

    await expect(loadPanelHtml()).resolves.toContain("custom panel");
  });

  it("ignores empty overrides, invalid extensions, missing files, and oversized files", async () => {
    const dir = await makeTempDir("oc-bridge-panel-");

    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", "   ");
    expect(await loadPanelHtml()).toContain(PANEL_PLACEHOLDER_MARKER);

    const txt = join(dir, "panel.txt");
    await writeFile(txt, "<!doctype html><html>not html extension</html>", "utf8");
    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", txt);
    expect(await loadPanelHtml()).toContain(PANEL_PLACEHOLDER_MARKER);

    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", join(dir, "does-not-exist.html"));
    expect(await loadPanelHtml()).toContain(PANEL_PLACEHOLDER_MARKER);

    const oversized = join(dir, "oversized.html");
    await writeFile(oversized, "", "utf8");
    await truncate(oversized, PANEL_MAX_BYTES + 1);
    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", oversized);
    expect(await loadPanelHtml()).toContain(PANEL_PLACEHOLDER_MARKER);
  });

  it("rejects symlinked overrides instead of following them", async () => {
    const dir = await makeTempDir("oc-bridge-panel-");
    const target = join(dir, "target.html");
    const link = join(dir, "linked.html");
    await writeFile(target, "<!doctype html><html><body>symlink target</body></html>", "utf8");
    try {
      await symlink(target, link, "file");
    } catch {
      return;
    }
    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", link);
    expect(await loadPanelHtml()).toContain(PANEL_PLACEHOLDER_MARKER);
  });
});

describe("registerPanelResource", () => {
  it("declares strict MCP App CSP metadata on both the resource and read contents", async () => {
    const registrations: Array<{
      name: string;
      uri: string;
      config: PanelResourceConfig;
      read: (uri: URL) => Promise<PanelReadResult>;
    }> = [];
    const fakeServer = {
      registerResource: (
        name: string,
        uri: string,
        config: PanelResourceConfig,
        read: (uri: URL) => Promise<PanelReadResult>,
      ) => {
        registrations.push({ name, uri, config, read });
      },
    } as unknown as McpServer;

    vi.stubEnv("OPENCODE_BRIDGE_PANEL_HTML", "");
    registerPanelResource(fakeServer);

    expect(registrations).toHaveLength(1);
    const registration = registrations[0];
    expect(registration).toBeDefined();
    if (registration === undefined) return;

    expect(registration.name).toBe("opencode_panel");
    expect(registration.uri).toBe(OPENCODE_PANEL_URI);
    expect(registration.config.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(registration.config._meta?.ui?.prefersBorder).toBe(false);
    expect(registration.config._meta?.ui?.csp?.connectDomains).toEqual([]);
    expect(registration.config._meta?.ui?.csp?.resourceDomains).toEqual([]);

    const result = await registration.read(new URL(OPENCODE_PANEL_URI));
    const contents = result.contents[0];
    expect(contents?.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(contents?.text).toContain(PANEL_PLACEHOLDER_MARKER);
    expect(contents?._meta?.ui?.csp?.connectDomains).toEqual([]);
    expect(contents?._meta?.ui?.csp?.resourceDomains).toEqual([]);
  });
});
