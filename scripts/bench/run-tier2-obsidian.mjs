import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { findFreePort, sleep, waitForObsidianPages } from "../e2e/cdp.mjs";

const rootDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const VAULT_ID = "tier2bench000001";

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveObsidianBin() {
  const candidates = [
    process.env.OBSIDIAN_BIN,
    process.platform === "win32" ? "D:\\app\\Obsidian\\Obsidian.exe" : null,
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Programs", "Obsidian", "Obsidian.exe")
      : null,
    process.platform === "darwin"
      ? "/Applications/Obsidian.app/Contents/MacOS/Obsidian"
      : null,
    process.platform === "linux" ? "/usr/bin/obsidian" : null,
  ].filter(Boolean);
  for (const c of candidates) {
    if (await exists(c)) return c;
  }
  throw new Error("Obsidian executable not found; set OBSIDIAN_BIN");
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
}

async function main() {
  const obsidianBin = await resolveObsidianBin();
  const baseTemp =
    process.platform === "win32" &&
    (await exists("D:\\Temp\\nul").catch(() => false))
      ? "D:\\Temp"
      : process.env.TEMP || process.env.TMP || "D:\\Temp";
  await mkdir(baseTemp, { recursive: true });
  const tempRoot = await mkdtemp(join(baseTemp, "wugan-tier2-"));
  const userDataDir = join(tempRoot, "ud");
  const vaultDir = join(tempRoot, "vault");
  const pluginDir = join(vaultDir, ".obsidian", "plugins", "wugan-sync");
  const bundlePath = join(tempRoot, "tier2-bundle.js");

  let child;
  const pages = [];
  try {
    // 1 构建生产包（如缺失）与隔离 Tier 2 benchmark IIFE 包
    if (!(await exists(join(rootDir, "main.js")))) {
      throw new Error(
        "main.js missing; run node esbuild.config.mjs production first"
      );
    }
    await esbuild.build({
      entryPoints: [join(rootDir, "scripts/bench/tier2-entry.ts")],
      bundle: true,
      platform: "browser",
      format: "iife",
      globalName: "__wuganTier2",
      target: "es2022",
      outfile: bundlePath,
      logLevel: "warning",
    });

    // 2 准备完全隔离的临时 Vault 与 Obsidian 配置目录（不触碰用户真实库）
    await mkdir(userDataDir, { recursive: true });
    await mkdir(pluginDir, { recursive: true });
    await copyFile(join(rootDir, "main.js"), join(pluginDir, "main.js"));
    await copyFile(
      join(rootDir, "manifest.json"),
      join(pluginDir, "manifest.json")
    );
    if (await exists(join(rootDir, "styles.css"))) {
      await copyFile(
        join(rootDir, "styles.css"),
        join(pluginDir, "styles.css")
      );
    }
    await writeFile(
      join(vaultDir, ".obsidian", "community-plugins.json"),
      JSON.stringify(["wugan-sync"], null, 2)
    );
    await writeFile(
      join(userDataDir, "obsidian.json"),
      JSON.stringify({
        vaults: {
          [VAULT_ID]: { path: vaultDir, ts: Date.now(), open: true },
        },
      })
    );

    const cdpPort = await findFreePort();
    child = spawn(
      obsidianBin,
      [
        `--user-data-dir=${userDataDir}`,
        `--remote-debugging-port=${cdpPort}`,
        "--disable-gpu-sandbox",
        "--disable-features=CalculateNativeWinOcclusion",
      ],
      { stdio: "ignore" }
    );

    const foundPages = await waitForObsidianPages(cdpPort, 1, 35_000);
    pages.push(...foundPages);
    const page = foundPages[0];
    await page.waitFor(
      (expectedId) => window.app?.appId === expectedId && !!window.app?.plugins,
      [VAULT_ID],
      { timeoutMs: 30_000, label: "isolated vault app ready" }
    );
    // 自动信任临时库社区插件
    await page.waitFor(
      () => {
        if (window.app?.plugins?.plugins?.["wugan-sync"]) return true;
        for (const container of Array.from(
          document.querySelectorAll(".modal-container")
        )) {
          const title =
            container.querySelector(".modal-title")?.textContent ?? "";
          if (!/信任|trust/i.test(title)) continue;
          const btn = Array.from(container.querySelectorAll("button")).find(
            (b) =>
              /信任作者|启用插件|trust author|enable plugins/i.test(
                b.textContent ?? ""
              ) || b.classList.contains("mod-warning")
          );
          if (btn instanceof HTMLButtonElement && !btn.disabled) btn.click();
        }
        return false;
      },
      [],
      { timeoutMs: 25_000, intervalMs: 300, label: "wugan-sync plugin loaded" }
    );
    await sleep(500);

    // 3 记录 CDP heap baseline，然后注入并运行真实 Chromium Renderer benchmark
    const heapBefore = await page
      .send("Runtime.getHeapUsage")
      .catch(() => null);
    const bundleCode = await readFile(bundlePath, "utf8");
    await page.eval(`${bundleCode}\ntrue;`);
    const report = await page.eval("window.__wuganTier2.runTier2Bench()");
    const heapAfter = await page.send("Runtime.getHeapUsage").catch(() => null);

    let gitSha = "unknown";
    let dirty = false;
    try {
      gitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
      }).trim();
      dirty =
        execFileSync("git", ["status", "--short"], {
          cwd: rootDir,
          encoding: "utf8",
        }).trim().length > 0;
    } catch {}

    const fullReport = {
      gitSha,
      dirty,
      cdpHeapBefore: heapBefore,
      cdpHeapAfter: heapAfter,
      ...report,
    };
    const outDir = join(rootDir, "bench-results");
    await mkdir(outDir, { recursive: true });
    const outFile = join(outDir, "tier2-latest.json");
    await writeFile(outFile, JSON.stringify(fullReport, null, 2));
    console.log(`Tier 2 Obsidian benchmark complete -> ${outFile}`);
    console.log(JSON.stringify(fullReport, null, 2));
  } finally {
    for (const p of pages) {
      try {
        p.ws?.close();
      } catch {}
    }
    if (child?.pid) killTree(child.pid);
    await sleep(500);
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
