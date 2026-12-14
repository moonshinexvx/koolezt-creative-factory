// Builds the API and the worker into plain JavaScript (dist/server), so the VPS runs them with node instead of
// compiling TypeScript with tsx on every start. The packages the root package.json lists stay imports and load from
// node_modules; everything else is bundled in: our own @koolezt/* packages and the libraries only they list
// (Claude, OpenAI, S3), which pnpm does not make visible from the root.
import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";

const root = JSON.parse(await readFile(resolve("package.json"), "utf8")) as { dependencies?: Record<string, string> };
const external = Object.keys(root.dependencies ?? {}).flatMap((name) => [name, `${name}/*`]);
const output = resolve("dist/server");
await rm(output, { recursive: true, force: true });
await build({
  entryPoints: { api: resolve("apps/api/src/server.ts"), worker: resolve("apps/worker/src/index.ts") },
  outdir: output,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external,
  // Bundled CommonJS libraries may call require(); ES modules have none, so give them one.
  banner: { js: "import { createRequire as __kcfCreateRequire } from \"node:module\"; const require = __kcfCreateRequire(import.meta.url);" },
  tsconfig: resolve("tsconfig.base.json"),
  sourcemap: true,
  logLevel: "warning"
});
console.log(`Built ${output}/api.mjs and ${output}/worker.mjs`);
