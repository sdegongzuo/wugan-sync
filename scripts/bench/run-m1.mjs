import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as esbuild from "esbuild";

const outDir = join(process.cwd(), "bench-results");
mkdirSync(outDir, { recursive: true });
const bundlePath = join(outDir, "m1-bundle.mjs");

// 1 复用仓库已有 esbuild 打包 Node 22+ 入口，避免新增 tsx 等重依赖
await esbuild.build({
  entryPoints: [join(process.cwd(), "scripts/bench/m1-entry.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: bundlePath,
  banner: {
    js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
  },
  external: ["fake-indexeddb", "fake-indexeddb/auto"],
  logLevel: "warning",
});

execFileSync(process.execPath, ["--expose-gc", bundlePath], {
  stdio: "inherit",
  env: {
    ...process.env,
    WUGAN_BENCH_SEED: process.env.WUGAN_BENCH_SEED ?? "20270101",
  },
});
