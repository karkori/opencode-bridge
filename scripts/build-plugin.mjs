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

async function buildPanelHtml() {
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
    }),
  ]);

  const jsCode = uiBundle.outputFiles[0]?.text ?? "";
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
}

async function main() {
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
      banner: {
        // Allow bundled CJS dependencies (if any) to resolve Node built-ins cleanly under ESM
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    }),
    buildPanelHtml(),
  ]);

  await cp(pluginSrcDir, pluginOutDir, { recursive: true });

  const [serverInfo, panelInfo] = await Promise.all([stat(serverOutFile), stat(panelOutFile)]);
  console.error(
    `Built opencode-bridge plugin bundle at ${pluginOutDir} (server.mjs: ${(serverInfo.size / 1024).toFixed(1)} KB, panel.html: ${(panelInfo.size / 1024).toFixed(1)} KB)`,
  );
}

main().catch((error) => {
  console.error("Failed to build opencode-bridge plugin:", error);
  process.exit(1);
});
