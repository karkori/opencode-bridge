import { cp, mkdir, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const pluginSrcDir = resolve(rootDir, "plugin");
const pluginOutDir = resolve(rootDir, "dist", "plugin");
const serverOutFile = resolve(pluginOutDir, "dist", "server.mjs");

async function main() {
  await rm(pluginOutDir, { recursive: true, force: true });
  await mkdir(dirname(serverOutFile), { recursive: true });

  await build({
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
  });

  await cp(pluginSrcDir, pluginOutDir, { recursive: true });

  const info = await stat(serverOutFile);
  const sizeKb = (info.size / 1024).toFixed(1);
  console.error(`Built opencode-bridge plugin bundle at ${pluginOutDir} (server.mjs: ${sizeKb} KB)`);
}

main().catch((error) => {
  console.error("Failed to build opencode-bridge plugin:", error);
  process.exit(1);
});
