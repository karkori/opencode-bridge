import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const pluginSrcDir = resolve(rootDir, "plugin");
const pluginOutDir = resolve(rootDir, "dist", "plugin");
const serverOutFile = resolve(pluginOutDir, "dist", "server.mjs");
const panelOutFile = resolve(pluginOutDir, "dist", "panel.html");
const hookOutFile = resolve(pluginOutDir, "dist", "pre-invocation-hook.mjs");
const integrityOutFile = resolve(pluginOutDir, "dist", "integrity.json");

const MIN_PANEL_JS_CHARS = 100;
const MAX_SERVER_BUNDLE_BYTES = 8 * 1024 * 1024;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function readManifestVersion(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label} at ${filePath}: ${errorMessage(error)}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${label} at ${filePath}: ${errorMessage(error)}`);
  }

  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`${label} at ${filePath} must contain a JSON object`);
  }
  const version = parsed.version;
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new Error(`${label} at ${filePath} is missing a non-empty "version" field`);
  }
  return version.trim();
}

async function resolveVersion() {
  const [packageVersion, pluginVersion] = await Promise.all([
    readManifestVersion(resolve(rootDir, "package.json"), "package.json"),
    readManifestVersion(resolve(pluginSrcDir, "plugin.json"), "plugin/plugin.json"),
  ]);

  if (packageVersion !== pluginVersion) {
    throw new Error(
      `Version mismatch: package.json is ${packageVersion} but plugin/plugin.json is ${pluginVersion}. ` +
        "Keep both manifests in sync before building.",
    );
  }
  return packageVersion;
}

async function buildPanelHtml(version) {
  const [css, uiBundle] = await Promise.all([
    readFile(resolve(rootDir, "ui", "panel.css"), "utf8"),
    build({
      entryPoints: [resolve(rootDir, "ui", "panel.ts")],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: "es2022",
      minify: true,
      legalComments: "none",
      define: { __BRIDGE_VERSION__: JSON.stringify(version) },
    }),
  ]);

  const jsCode = uiBundle.outputFiles[0]?.text ?? "";
  if (!jsCode || jsCode.trim().length < MIN_PANEL_JS_CHARS) {
    throw new Error(
      `UI bundle is empty or too small (${jsCode.trim().length} chars; expected at least ${MIN_PANEL_JS_CHARS}). ` +
        "Refusing to package a broken panel.html.",
    );
  }

  // Prevent accidental closing tags inside inline script/style blocks
  const safeCss = css.replace(/<\/style/gi, "<\\/style");
  const safeJs = jsCode.replace(/<\/script/gi, "<\\/script");

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OpenCode Bridge</title>
    <style>${safeCss}</style>
  </head>
  <body>
    <div id="app"></div>
    <script>${safeJs}</script>
  </body>
</html>
`;

  await writeFile(panelOutFile, html, "utf8");
  return html.length;
}

async function sha256File(filePath) {
  const contents = await readFile(filePath);
  return createHash("sha256").update(contents).digest("hex");
}

/**
 * Writes the sibling `integrity.json` manifest consumed by src/ui-resource.ts at
 * runtime. Digests are computed over the exact bytes written to disk.
 */
async function writeIntegrityManifest() {
  const [panel, server, hook] = await Promise.all([
    sha256File(panelOutFile),
    sha256File(serverOutFile),
    sha256File(hookOutFile),
  ]);
  const manifest = {
    schema_version: 1,
    files: {
      "panel.html": panel,
      "server.mjs": server,
      "pre-invocation-hook.mjs": hook,
    },
  };
  await writeFile(integrityOutFile, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

async function main() {
  const version = await resolveVersion();

  await rm(pluginOutDir, { recursive: true, force: true });
  await mkdir(dirname(serverOutFile), { recursive: true });

  await Promise.all([
    build({
      entryPoints: [resolve(rootDir, "src", "index.ts")],
      outfile: serverOutFile,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      sourcemap: false,
      minify: false,
      legalComments: "none",
      define: { __BRIDGE_VERSION__: JSON.stringify(version) },
      banner: {
        // Allow bundled CJS dependencies (if any) to resolve Node built-ins cleanly under ESM
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    }),
    build({
      entryPoints: [resolve(rootDir, "src", "hooks", "pre-invocation.ts")],
      outfile: hookOutFile,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      sourcemap: false,
      minify: true,
      legalComments: "none",
      define: { __BRIDGE_VERSION__: JSON.stringify(version) },
    }),
    buildPanelHtml(version),
  ]);

  await cp(pluginSrcDir, pluginOutDir, { recursive: true });

  const [serverInfo, panelInfo, hookInfo] = await Promise.all([
    stat(serverOutFile),
    stat(panelOutFile),
    stat(hookOutFile),
  ]);
  if (serverInfo.size > MAX_SERVER_BUNDLE_BYTES) {
    console.warn(
      `[build-plugin] warning: server.mjs is ${(serverInfo.size / 1024 / 1024).toFixed(2)} MB, ` +
        `above the ${(MAX_SERVER_BUNDLE_BYTES / 1024 / 1024).toFixed(0)} MB sanity cap.`,
    );
  }
  if (hookInfo.size === 0) {
    throw new Error(
      `PreInvocation hook bundle is empty at ${hookOutFile}. Refusing to package a broken plugin.`,
    );
  }

  const integrity = await writeIntegrityManifest();

  const hooksPath = resolve(pluginOutDir, "hooks.json");
  let hooksRaw;
  try {
    hooksRaw = await readFile(hooksPath, "utf8");
  } catch (error) {
    throw new Error(
      `Plugin hooks.json is missing or unreadable at ${hooksPath}: ${errorMessage(error)}`,
    );
  }
  try {
    const parsedHooks = JSON.parse(hooksRaw);
    if (parsedHooks === null || typeof parsedHooks !== "object" || Array.isArray(parsedHooks)) {
      throw new Error("hooks.json must contain a JSON object");
    }
  } catch (error) {
    throw new Error(`Invalid JSON in ${hooksPath}: ${errorMessage(error)}`);
  }

  console.error(
    `Built opencode-bridge v${version} plugin bundle at ${pluginOutDir} (server.mjs: ${(serverInfo.size / 1024).toFixed(1)} KB, panel.html: ${(panelInfo.size / 1024).toFixed(1)} KB, pre-invocation-hook.mjs: ${(hookInfo.size / 1024).toFixed(1)} KB, integrity: ${Object.keys(integrity.files).length} files)`,
  );
}

main().catch(async (error) => {
  console.error("Failed to build opencode-bridge plugin:", errorMessage(error));
  // Do not leave a partially built plugin that could be validated or installed by mistake.
  await rm(pluginOutDir, { recursive: true, force: true }).catch(() => undefined);
  process.exit(1);
});
