import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findFreePort, sleep, waitForObsidianPages } from "./cdp.mjs";
import { startLocalS3Server, startLocalWebDavServer } from "./servers.mjs";

const execFileAsync = promisify(execFile);
const rootDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CHUNK_SIZE = 4 * 1024 * 1024;
const VAULT_A_ID = "a1b2c3d4e5f60001";
const VAULT_B_ID = "a1b2c3d4e5f60002";

export const EXIT_CODES = {
  PASS: 0,
  PRODUCT_FAIL: 2,
  HARNESS_ERROR: 3,
  ENV_BLOCKED: 4,
};

export class ProductFailError extends Error {
  exitCode = EXIT_CODES.PRODUCT_FAIL;
  kind = "PRODUCT_FAIL";
  constructor(message) {
    super(message);
    this.name = "ProductFailError";
  }
}

export class EnvBlockedError extends Error {
  exitCode = EXIT_CODES.ENV_BLOCKED;
  kind = "ENV_BLOCKED";
  constructor(message) {
    super(message);
    this.name = "EnvBlockedError";
  }
}

function parseOnlyArg(argv = process.argv.slice(2)) {
  const idx = argv.indexOf("--only");
  if (idx === -1) return null;
  const raw = argv[idx + 1];
  if (!raw || raw.startsWith("--")) {
    throw new EnvBlockedError(
      "--only requires a comma-separated step number or title substring (e.g. --only 1,2 or --only WebDAV)"
    );
  }
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new EnvBlockedError("--only value cannot be empty");
  }
  return tokens;
}

function matchesOnly(onlyTokens, index, title) {
  if (!onlyTokens) return true;
  const lower = title.toLowerCase();
  return onlyTokens.some((tok) => {
    if (/^\d+$/.test(tok)) return Number(tok) === index;
    return lower.includes(tok.toLowerCase());
  });
}

function assert(condition, message) {
  if (!condition) throw new ProductFailError(`Assertion failed: ${message}`);
}

function sha256Buf(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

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
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Obsidian", "Obsidian.exe")
      : null,
    process.platform === "win32"
      ? "C:\\Program Files\\Obsidian\\Obsidian.exe"
      : null,
    process.platform === "darwin"
      ? "/Applications/Obsidian.app/Contents/MacOS/Obsidian"
      : null,
    process.platform === "linux" ? "/usr/bin/obsidian" : null,
    process.platform === "linux" ? "/opt/Obsidian/obsidian" : null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new EnvBlockedError(
    "未找到 Obsidian 可执行文件，请通过环境变量 OBSIDIAN_BIN 指定 Obsidian 路径。"
  );
}

async function ensureBuilt(scenario) {
  if (process.argv.includes("--skip-build")) return;
  for (const script of scenario ? ["build"] : ["build", "build:export"]) {
    const res =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/s", "/c", `pnpm run ${script}`], {
            cwd: rootDir,
            stdio: "inherit",
          })
        : spawnSync("pnpm", ["run", script], {
            cwd: rootDir,
            stdio: "inherit",
          });
    if (res.status !== 0) {
      throw new EnvBlockedError(
        `pnpm run ${script} failed with exit code ${res.status}`
      );
    }
  }
}

async function snapshotVaultFiles(vaultDir) {
  const out = new Map();
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".obsidian" || entry.name === ".trash") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const rel = relative(vaultDir, full).replace(/\\/g, "/");
        out.set(rel, sha256Buf(await readFile(full)));
      }
    }
  }
  await walk(vaultDir);
  return out;
}

function assertHashMapsEqual(left, right, label) {
  const leftKeys = [...left.keys()].sort();
  const rightKeys = [...right.keys()].sort();
  assert(
    JSON.stringify(leftKeys) === JSON.stringify(rightKeys),
    `${label}: file list mismatch (${JSON.stringify(leftKeys)} vs ${JSON.stringify(rightKeys)})`
  );
  for (const key of leftKeys) {
    if (left.get(key) !== right.get(key)) {
      throw new Error(
        `Assertion failed: ${label}: SHA-256 mismatch on ${key} (${left.get(key)} vs ${right.get(key)})`
      );
    }
  }
}

function terminateTree(pid) {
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

async function trustAndWaitPlugin(page, expectedAppId) {
  await page.waitFor(
    (appId) => window.app?.appId === appId && !!window.app?.plugins,
    [expectedAppId],
    { timeoutMs: 30_000, label: `app ready (${expectedAppId})` }
  );
  await page.waitFor(
    () => {
      if (
        window.app?.plugins?.plugins?.["wugan-sync"] &&
        Array.from(document.querySelectorAll(".status-bar-item")).some((el) =>
          (el.textContent ?? "").includes("同步已锁定")
        )
      ) {
        return true;
      }
      const modals = Array.from(document.querySelectorAll(".modal-container"));
      for (const container of modals) {
        const title =
          container.querySelector(".modal-title")?.textContent ?? "";
        if (!/信任|trust/i.test(title)) continue;
        const buttons = Array.from(container.querySelectorAll("button"));
        const target =
          buttons.find((b) =>
            /信任作者|启用插件|trust author|enable plugins/i.test(
              b.textContent ?? ""
            )
          ) ??
          buttons.find((b) => b.classList.contains("mod-warning")) ??
          buttons.find((b) => b.classList.contains("mod-cta"));
        if (target instanceof HTMLButtonElement && !target.disabled) {
          target.click();
        }
      }
      return false;
    },
    [],
    {
      timeoutMs: 25_000,
      intervalMs: 300,
      label: `wugan-sync loaded (${expectedAppId})`,
    }
  );
}

async function expandConnectionCard(page) {
  await page.call(() => {
    const container = window.app?.setting?.activeTab?.containerEl ?? document;
    const header = container.querySelector(".wugan-connection-header");
    if (!header) throw new Error("connection card header missing");
    const btn = Array.from(header.querySelectorAll("button")).find((b) =>
      /^(展开|收起)$/.test((b.textContent ?? "").trim())
    );
    if (!btn) throw new Error("connection collapse button missing");
    if ((btn.textContent ?? "").trim() === "展开") btn.click();
  });
  await page.waitFor(
    () => {
      const container = window.app?.setting?.activeTab?.containerEl ?? document;
      return Array.from(container.querySelectorAll("button")).some(
        (b) => (b.textContent ?? "").trim() === "保存连接并解锁"
      );
    },
    [],
    { timeoutMs: 5_000, label: "connection card expanded" }
  );
}

async function openSettingsTab(page) {
  await page.call(() => {
    window.app.setting.open();
    window.app.setting.openTabById("wugan-sync");
  });
  await page.waitFor(
    () => {
      const container = window.app?.setting?.activeTab?.containerEl ?? document;
      return Array.from(container.querySelectorAll("button")).some((b) =>
        (b.textContent ?? "").includes("导入配置")
      );
    },
    [],
    { timeoutMs: 10_000, label: "wugan-sync settings tab" }
  );
}

async function closeAllModals(page) {
  await page.call(() => {
    const docs = new Set([document]);
    for (const d of [
      window.app?.setting?.containerEl?.ownerDocument,
      window.app?.setting?.activeTab?.containerEl?.ownerDocument,
      window.activeDocument,
    ]) {
      if (d) docs.add(d);
    }
    for (const d of docs) {
      for (const btn of Array.from(d.querySelectorAll(".modal-close-button"))) {
        if (typeof btn.click === "function") btn.click();
      }
    }
    window.app?.setting?.close?.();
  });
  await sleep(200);
}

async function clickButton(page, text, scope = "") {
  const clicked = await page.call(
    (label, selector) => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      const docList = [...docs];
      const roots = selector
        ? docList.map((d) => d.querySelector(selector))
        : [
            ...docList.flatMap((d) =>
              Array.from(d.querySelectorAll(".modal-container")).reverse()
            ),
            ...docList.flatMap((d) =>
              Array.from(d.querySelectorAll(".modal")).reverse()
            ),
            window.app?.setting?.activeTab?.containerEl,
            ...docList,
          ];
      for (const root of roots) {
        if (!root) continue;
        const buttons = Array.from(root.querySelectorAll("button"));
        const target = buttons.find(
          (b) => (b.textContent ?? "").trim() === label
        );
        if (target && !target.disabled && typeof target.click === "function") {
          target.click();
          return true;
        }
      }
      return false;
    },
    text,
    scope
  );
  assert(clicked, `button "${text}" not found or disabled`);
}

async function submitPromptModal(page, titleIncludes, values) {
  await page.waitFor(
    (expected) => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      return [...docs].some((d) =>
        Array.from(d.querySelectorAll(".modal-title")).some((el) =>
          (el.textContent ?? "").includes(expected)
        )
      );
    },
    [titleIncludes],
    { timeoutMs: 10_000, label: `prompt modal "${titleIncludes}"` }
  );
  await page.call(
    (expected, inputs) => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      const modals = [...docs].flatMap((d) =>
        Array.from(d.querySelectorAll(".modal"))
      );
      const modal = modals.find((m) =>
        (m.querySelector(".modal-title")?.textContent ?? "").includes(expected)
      );
      if (!modal) throw new Error(`Modal not found: ${expected}`);
      const fields = Array.from(modal.querySelectorAll("input"));
      if (fields.length < inputs.length)
        throw new Error(
          `Expected ${inputs.length} inputs in ${expected}, found ${fields.length}`
        );
      for (let i = 0; i < inputs.length; i++) {
        const el = fields[i];
        el.value = inputs[i];
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const btn = Array.from(modal.querySelectorAll("button")).find(
        (b) => (b.textContent ?? "").trim() === "确认"
      );
      if (!btn || typeof btn.click !== "function")
        throw new Error(`Confirm button not found in ${expected}`);
      btn.click();
    },
    titleIncludes,
    values
  );
}

async function waitStatusContains(page, expected, timeoutMs = 25_000) {
  return page.waitFor(
    (text) =>
      Array.from(document.querySelectorAll(".status-bar-item")).some((el) =>
        (el.textContent ?? "").includes(text)
      ),
    [expected],
    { timeoutMs, label: `status "${expected}"` }
  );
}

async function waitNoticeContains(page, expected, timeoutMs = 15_000) {
  return page.waitFor(
    (text) => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      return [...docs].some((d) =>
        Array.from(d.querySelectorAll(".notice")).some((el) =>
          (el.textContent ?? "").includes(text)
        )
      );
    },
    [expected],
    { timeoutMs, label: `notice "${expected}"` }
  );
}

async function clearNotices(page) {
  await page.call(() => {
    const docs = new Set([document]);
    for (const d of [
      window.app?.setting?.containerEl?.ownerDocument,
      window.app?.setting?.activeTab?.containerEl?.ownerDocument,
      window.activeDocument,
    ]) {
      if (d) docs.add(d);
    }
    for (const d of docs) {
      for (const n of Array.from(d.querySelectorAll(".notice"))) {
        n.remove();
      }
    }
  });
}

async function completeRecoveryCardIfPresent(page, timeoutMs = 20_000) {
  const result = await page
    .waitFor(
      () => {
        const docs = new Set([document]);
        for (const d of [
          window.app?.setting?.containerEl?.ownerDocument,
          window.app?.setting?.activeTab?.containerEl?.ownerDocument,
          window.activeDocument,
        ]) {
          if (d) docs.add(d);
        }
        const titles = [...docs].flatMap((d) =>
          Array.from(d.querySelectorAll(".modal-title")).map((el) =>
            (el.textContent ?? "").trim()
          )
        );
        if (titles.some((t) => t.includes("备份 2SKD 恢复卡")))
          return "recovery-card";
        if (!titles.some((t) => t.includes("解锁或创建仓库")))
          return "unlock-closed";
        return "";
      },
      [],
      { timeoutMs, label: "unlock or 2SKD recovery card" }
    )
    .catch(async (err) => {
      const detail = await page.call(() => {
        const m = Array.from(document.querySelectorAll(".modal")).find((el) =>
          (el.querySelector(".modal-title")?.textContent ?? "").includes(
            "解锁或创建仓库"
          )
        );
        const tab = window.app?.setting?.activeTab;
        return {
          modalText: m?.textContent ?? "",
          draftVaultMode: tab?.draft?.vaultMode,
          draftProvider: tab?.draft?.provider,
        };
      });
      throw new Error(`${err.message} | detail=${JSON.stringify(detail)}`);
    });
  if (result !== "recovery-card") return null;

  const secretKey = await page.call(() => {
    const docs = new Set([document]);
    for (const d of [
      window.app?.setting?.containerEl?.ownerDocument,
      window.app?.setting?.activeTab?.containerEl?.ownerDocument,
      window.activeDocument,
    ]) {
      if (d) docs.add(d);
    }
    const modal = [...docs]
      .flatMap((d) => Array.from(d.querySelectorAll(".modal")))
      .find((m) =>
        (m.querySelector(".modal-title")?.textContent ?? "").includes(
          "备份 2SKD 恢复卡"
        )
      );
    if (!modal) throw new Error("2SKD recovery card modal missing");
    const skPara = Array.from(modal.querySelectorAll("p")).find((p) =>
      (p.textContent ?? "").includes("Secret Key（日常解锁用）：")
    );
    const match = /Secret Key（日常解锁用）：\s*(\S+)/.exec(
      skPara?.textContent ?? ""
    );
    if (!match) throw new Error("Secret Key text missing in recovery card");
    const sk = match[1];
    const lastGroup = sk.split("-").pop() ?? "";
    const input = modal.querySelector("input");
    if (!input) throw new Error("Recovery card confirmation input missing");
    input.value = lastGroup;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const btn = Array.from(modal.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("已离线备份，确认继续")
    );
    if (!btn || btn.disabled || typeof btn.click !== "function")
      throw new Error("Recovery card confirm button missing or disabled");
    btn.click();
    return sk;
  });

  await page.waitFor(
    () => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      return ![...docs].some((d) =>
        Array.from(d.querySelectorAll(".modal-title")).some((el) => {
          const t = el.textContent ?? "";
          return t.includes("备份 2SKD 恢复卡") || t.includes("解锁或创建仓库");
        })
      );
    },
    [],
    { timeoutMs: 25_000, label: "2SKD recovery card and unlock closed" }
  );
  return secretKey;
}

async function importConfigViaUI(
  page,
  configText,
  encryptPassword,
  syncPassword,
  secretKey = null
) {
  await openSettingsTab(page);
  await clickButton(page, "导入配置");
  await page.waitFor(
    () => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      return [...docs].some((d) =>
        Array.from(d.querySelectorAll(".modal-title")).some((el) =>
          (el.textContent ?? "").includes("导入配置")
        )
      );
    },
    [],
    { timeoutMs: 10_000, label: "import config modal" }
  );
  await page.call(
    (text, pass) => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      const modal = [...docs]
        .flatMap((d) => Array.from(d.querySelectorAll(".modal")))
        .find((m) =>
          (m.querySelector(".modal-title")?.textContent ?? "").includes(
            "导入配置"
          )
        );
      if (!modal) throw new Error("Import modal missing");
      const area = modal.querySelector("textarea");
      if (!area) throw new Error("Config textarea missing");
      area.value = text;
      area.dispatchEvent(new Event("input", { bubbles: true }));
      if (pass) {
        const input = modal.querySelector('input[type="password"]');
        if (!input) throw new Error("Encrypt password input missing");
        input.value = pass;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const btn = Array.from(modal.querySelectorAll("button")).find(
        (b) => (b.textContent ?? "").trim() === "导入"
      );
      if (!btn || typeof btn.click !== "function")
        throw new Error("Import submit button missing");
      btn.click();
      if (pass && (!btn.disabled || !btn.textContent.includes("解密中")))
        throw new Error("Encrypted import did not enter busy state");
    },
    configText,
    encryptPassword ?? ""
  );

  await page.waitFor(
    () => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      return [...docs].some((d) =>
        Array.from(d.querySelectorAll(".modal-title")).some((el) =>
          (el.textContent ?? "").includes("解锁或创建仓库")
        )
      );
    },
    [],
    { timeoutMs: 10_000, label: "unlock prompt after import" }
  );

  if (syncPassword === null) {
    await page.call(() => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      for (const d of docs) {
        const modal = Array.from(d.querySelectorAll(".modal")).find((m) =>
          (m.querySelector(".modal-title")?.textContent ?? "").includes(
            "解锁或创建仓库"
          )
        );
        if (!modal) continue;
        const close = modal.querySelector(".modal-close-button");
        if (close && typeof close.click === "function") close.click();
        else {
          const container = modal.closest(".modal-container");
          const bg = container?.querySelector(".modal-bg");
          if (bg && typeof bg.click === "function") bg.click();
        }
      }
    });
    await page.waitFor(
      () => {
        const docs = new Set([document]);
        for (const d of [
          window.app?.setting?.containerEl?.ownerDocument,
          window.app?.setting?.activeTab?.containerEl?.ownerDocument,
          window.activeDocument,
        ]) {
          if (d) docs.add(d);
        }
        return ![...docs].some((d) =>
          Array.from(d.querySelectorAll(".modal-title")).some((el) =>
            (el.textContent ?? "").includes("解锁或创建仓库")
          )
        );
      },
      [],
      { timeoutMs: 5_000, label: "initial unlock prompt dismissed" }
    );
    return;
  }

  await submitPromptModal(
    page,
    "解锁或创建仓库",
    secretKey ? [syncPassword, secretKey] : [syncPassword]
  );
  const createdSecretKey = await completeRecoveryCardIfPresent(page, 25_000);
  await closeAllModals(page);
  await waitStatusContains(page, "✓ 已同步", 25_000);
  return createdSecretKey;
}

async function waitNoticeAny(page, candidates, timeoutMs = 20_000) {
  return page.waitFor(
    (list) => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      return [...docs].some((d) =>
        Array.from(d.querySelectorAll(".notice")).some((el) => {
          const text = el.textContent ?? "";
          return list.some((item) => text.includes(item));
        })
      );
    },
    [candidates],
    { timeoutMs, label: `notice matching ${JSON.stringify(candidates)}` }
  );
}

async function syncAndWait(page, timeoutMs = 25_000) {
  await clearNotices(page);
  await page.call(() => {
    window.app.commands.executeCommandById("wugan-sync:sync-now");
  });
  await waitNoticeAny(page, ["已同步", "已是最新"], timeoutMs);
  await waitStatusContains(page, "✓ 已同步", timeoutMs);
}

async function waitSyncSettled(page, timeoutMs = 25_000) {
  await page.waitFor(
    () => {
      const texts = Array.from(document.querySelectorAll(".status-bar-item"))
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);
      const syncing = texts.some(
        (t) =>
          t.includes("同步中") || t.includes("拉取中") || t.includes("上传")
      );
      const settled = texts.some(
        (t) =>
          t.includes("✓ 已同步") ||
          t.includes("个冲突") ||
          t.includes("等待停笔")
      );
      return !syncing && settled;
    },
    [],
    { timeoutMs, label: "sync settled" }
  );
}

let activeOnlyTokens = null;
let matchedStepCount = 0;

async function step(index, total, title, fn) {
  if (!matchesOnly(activeOnlyTokens, index, title)) {
    console.log(`[${index}/${total}] ${title} ... SKIP (--only)`);
    return;
  }
  matchedStepCount += 1;
  const start = Date.now();
  process.stdout.write(`[${index}/${total}] ${title} ... `);
  await fn();
  const ms = Date.now() - start;
  console.log(`PASS (${ms}ms)`);
}

export { clearNotices, closeAllModals, syncAndWait };

export async function runObsidian({ scenario, settings = {}, only } = {}) {
  activeOnlyTokens = only ?? parseOnlyArg();
  matchedStepCount = 0;
  const totalSteps = scenario ? 2 : 12;
  const startedAt = Date.now();
  const obsidianBin = await resolveObsidianBin();
  await ensureBuilt(scenario);

  const s3 = await startLocalS3Server({ maxKeys: 3 });
  const dav = scenario ? null : await startLocalWebDavServer();
  const workDir = await mkdtemp(join(tmpdir(), "wugan-obsidian-e2e-"));
  const userDataDir = join(workDir, "userdata");
  const vaultADir = join(workDir, "vault-a");
  const vaultBDir = join(workDir, "vault-b");
  const davWorkDir = join(workDir, "dav-run");
  let s3SecretKey = null;
  let mainChild = null;
  let davChild = null;
  const pages = [];

  try {
    for (const vDir of [vaultADir, vaultBDir]) {
      const pluginDir = join(vDir, ".obsidian", "plugins", "wugan-sync");
      await mkdir(pluginDir, { recursive: true });
      await writeFile(
        join(vDir, ".obsidian", "community-plugins.json"),
        JSON.stringify(["wugan-sync"])
      );
      for (const file of ["main.js", "manifest.json", "styles.css"]) {
        await copyFile(join(rootDir, file), join(pluginDir, file));
      }
    }
    await mkdir(userDataDir, { recursive: true });
    await writeFile(
      join(userDataDir, "obsidian.json"),
      JSON.stringify({
        vaults: {
          [VAULT_A_ID]: { path: vaultADir, ts: Date.now() - 1000, open: true },
          [VAULT_B_ID]: { path: vaultBDir, ts: Date.now(), open: true },
        },
      })
    );

    const cdpPort = await findFreePort();
    mainChild = spawn(
      obsidianBin,
      [
        `--user-data-dir=${userDataDir}`,
        `--remote-debugging-port=${cdpPort}`,
        "--disable-gpu-sandbox",
        "--disable-features=CalculateNativeWinOcclusion",
      ],
      { stdio: "ignore" }
    );

    let pageA;
    let pageB;
    let encryptedConfigText = "";
    const bigBytes = Buffer.alloc(CHUNK_SIZE + 1024);
    for (let i = 0; i < bigBytes.length; i += 4096) {
      bigBytes[i] = (i / 4096) & 255;
    }

    await step(
      1,
      totalSteps,
      "隔离双库启动、自动加载 main.js 与 appId 隔离校验",
      async () => {
        const connected = await waitForObsidianPages(cdpPort, 2, 30_000);
        pages.push(...connected);
        for (const p of connected) {
          const appId = await p.waitFor(() => window.app?.appId, [], {
            timeoutMs: 20_000,
            label: "window.app.appId",
          });
          if (appId === VAULT_A_ID) pageA = p;
          else if (appId === VAULT_B_ID) pageB = p;
        }
        assert(pageA && pageB, "failed to map both Vault A and Vault B pages");
        await trustAndWaitPlugin(pageA, VAULT_A_ID);
        await trustAndWaitPlugin(pageB, VAULT_B_ID);
      }
    );

    await step(
      2,
      totalSteps,
      "真实 UI 导入配置、测试连接、空库解锁与加密配置跨库迁移",
      async () => {
        const plainBundle = JSON.stringify({
          format: "wugan-sync-config",
          version: 1,
          settings: {
            provider: "s3",
            endpoint: s3.endpoint,
            bucket: s3.bucket,
            region: s3.region,
            root: "desktop-e2e",
            ...settings,
            background: true,
            virtualHost: false,
          },
          credentials: {
            accessKeyId: s3.accessKeyId,
            secretAccessKey: s3.secretAccessKey,
          },
        });
        await importConfigViaUI(pageA, plainBundle, "", null);
        await clearNotices(pageA);
        await clickButton(pageA, "测试连接");
        await waitNoticeContains(pageA, "连接成功", 15_000);
        await expandConnectionCard(pageA);
        await clickButton(pageA, "保存连接并解锁");
        await submitPromptModal(pageA, "解锁或创建仓库", ["pw-e2e-v1"]);
        s3SecretKey = await completeRecoveryCardIfPresent(pageA, 25_000);
        await waitStatusContains(pageA, "✓ 已同步", 25_000);

        await clickButton(pageA, "导出配置");
        await pageA.waitFor(
          () => {
            const docs = new Set([document]);
            for (const d of [
              window.app?.setting?.containerEl?.ownerDocument,
              window.app?.setting?.activeTab?.containerEl?.ownerDocument,
              window.activeDocument,
            ]) {
              if (d) docs.add(d);
            }
            return [...docs].some((d) =>
              Array.from(d.querySelectorAll(".modal-title")).some((el) =>
                (el.textContent ?? "").includes("导出配置（加密）")
              )
            );
          },
          [],
          { timeoutMs: 10_000, label: "export config modal" }
        );
        await pageA.call(() => {
          const docs = new Set([document]);
          for (const d of [
            window.app?.setting?.containerEl?.ownerDocument,
            window.app?.setting?.activeTab?.containerEl?.ownerDocument,
            window.activeDocument,
          ]) {
            if (d) docs.add(d);
          }
          const modal = [...docs]
            .flatMap((d) => Array.from(d.querySelectorAll(".modal")))
            .find((m) =>
              (m.querySelector(".modal-title")?.textContent ?? "").includes(
                "导出配置（加密）"
              )
            );
          if (!modal) throw new Error("Export modal missing");
          const input = modal.querySelector('input[type="password"]');
          if (!input) throw new Error("Export password input missing");
          input.value = "cfg-pass-2026";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          const btn = Array.from(modal.querySelectorAll("button")).find(
            (b) => (b.textContent ?? "").trim() === "加密并生成"
          );
          if (!btn || typeof btn.click !== "function")
            throw new Error("Encrypt button missing");
          btn.click();
        });
        encryptedConfigText = await pageA.waitFor(
          () => {
            const docs = new Set([document]);
            for (const d of [
              window.app?.setting?.containerEl?.ownerDocument,
              window.app?.setting?.activeTab?.containerEl?.ownerDocument,
              window.activeDocument,
            ]) {
              if (d) docs.add(d);
            }
            for (const d of docs) {
              const area = d.querySelector(".modal textarea.wugan-config-text");
              if (area && typeof area.value === "string" && area.value.trim()) {
                return area.value;
              }
            }
            return "";
          },
          [],
          { timeoutMs: 15_000, label: "encrypted config output" }
        );
        assert(
          !encryptedConfigText.includes(s3.secretAccessKey),
          "encrypted config must not contain plaintext secretAccessKey"
        );
        await closeAllModals(pageA);

        await importConfigViaUI(
          pageB,
          encryptedConfigText,
          "cfg-pass-2026",
          "pw-e2e-v1",
          s3SecretKey
        );
      }
    );

    if (scenario) return await scenario(pageA, pageB);

    await step(
      3,
      totalSteps,
      "中文路径、嵌套目录、>4MiB 分片大文件同步与切窗焦点自动对齐",
      async () => {
        await openSettingsTab(pageA);
        await clearNotices(pageA);
        await expandConnectionCard(pageA);
        await clickButton(pageA, "保存连接并解锁");
        await submitPromptModal(pageA, "解锁或创建仓库", ["incorrect-e2e"]);
        await waitNoticeAny(pageA, [
          "同步口令不正确",
          "口令或 Secret Key 不正确",
        ]);
        await closeAllModals(pageA);
        await syncAndWait(pageA);
        await pageA.call(async (bigB64) => {
          await window.app.vault.createFolder("日记").catch(() => {});
          await window.app.vault.createFolder("归档").catch(() => {});
          await window.app.vault.createFolder("附件").catch(() => {});
          await window.app.vault.create(
            "日记/2026-12-29 无感测试.md",
            "# 桌面实测\n\n第一段中文内容，待甲方修改。\n\n第二段中文内容，待乙方修改。\n"
          );
          await window.app.vault.create(
            "归档/待删除.md",
            "这篇笔记稍后会被删除并出现在云端回收站。"
          );
          const binary = Uint8Array.from(atob(bigB64), (c) => c.charCodeAt(0));
          await window.app.vault.createBinary("附件/大文件.bin", binary.buffer);
        }, bigBytes.toString("base64"));
        await syncAndWait(pageA, 25_000);

        await pageB.bringToFront();
        await sleep(3200);
        await pageB.call(() => {
          window.dispatchEvent(new Event("focus"));
        });
        await pageB.waitFor(
          () =>
            !!window.app.vault.getAbstractFileByPath(
              "日记/2026-12-29 无感测试.md"
            ) &&
            !!window.app.vault.getAbstractFileByPath("归档/待删除.md") &&
            !!window.app.vault.getAbstractFileByPath("附件/大文件.bin"),
          [],
          { timeoutMs: 25_000, label: "Vault B focus-triggered pull" }
        );
        await waitStatusContains(pageB, "✓ 已同步", 25_000);

        const hashA = await snapshotVaultFiles(vaultADir);
        const hashB = await snapshotVaultFiles(vaultBDir);
        assertHashMapsEqual(hashA, hashB, "initial sync + chunked binary");
      }
    );

    await step(
      4,
      totalSteps,
      "真实 CodeMirror 编辑器连续打字 / IME 保护与停笔无感合并",
      async () => {
        await pageB.bringToFront();
        await pageB.call(async () => {
          await window.app.workspace.openLinkText(
            "日记/2026-12-29 无感测试.md",
            "",
            false
          );
        });
        await pageB.waitFor(
          () =>
            !!document.querySelector(".workspace-leaf.mod-active .cm-editor"),
          [],
          { timeoutMs: 10_000, label: "active CodeMirror editor in Vault B" }
        );

        await pageB.call(async () => {
          const editorEl = document.querySelector(
            ".workspace-leaf.mod-active .cm-editor"
          );
          if (!editorEl) throw new Error("CM editor missing");
          editorEl.dispatchEvent(
            new CompositionEvent("compositionstart", { bubbles: true })
          );
          const view = window.app.workspace.activeEditor?.editor;
          if (!view) throw new Error("Active Markdown editor missing");
          const current = view.getValue();
          view.setValue(
            current.replace(
              "第二段中文内容，待乙方修改。",
              "第二段已由乙方在中文输入法下连续输入完成。"
            )
          );
          editorEl.dispatchEvent(new Event("input", { bubbles: true }));
        });

        await pageA.call(async () => {
          const file = window.app.vault.getAbstractFileByPath(
            "日记/2026-12-29 无感测试.md"
          );
          const content = await window.app.vault.read(file);
          await window.app.vault.modify(
            file,
            content.replace(
              "第一段中文内容，待甲方修改。",
              "第一段已由甲方在线修订。"
            )
          );
        });
        await syncAndWait(pageA, 20_000);

        await clearNotices(pageB);
        await pageB.call(() => {
          window.app.commands.executeCommandById("wugan-sync:sync-now");
        });
        await waitStatusContains(pageB, "☁ 等待停笔", 10_000);
        const duringIme = await pageB.call(
          () => window.app.workspace.activeEditor?.editor?.getValue() ?? ""
        );
        assert(
          duringIme.includes("第二段已由乙方在中文输入法下连续输入完成。"),
          "IME editing buffer must not be overwritten during composition"
        );

        await pageB.call(() => {
          const editorEl = document.querySelector(
            ".workspace-leaf.mod-active .cm-editor"
          );
          editorEl?.dispatchEvent(
            new CompositionEvent("compositionend", { bubbles: true })
          );
        });
        await sleep(2000);
        await pageB.waitFor(
          async () => {
            const path = "日记/2026-12-29 无感测试.md";
            const saved = await window.app.vault.adapter.read(path);
            return (
              saved.includes("第二段已由乙方在中文输入法下连续输入完成。") &&
              saved === window.app.workspace.activeEditor?.editor?.getValue()
            );
          },
          [],
          {
            timeoutMs: 10000,
            label: "Vault B saved the post-IME editor buffer",
          }
        );
        await syncAndWait(pageB, 25_000);
        await syncAndWait(pageA, 20_000);
        await syncAndWait(pageB, 20_000);

        const mergedTextA = await readFile(
          join(vaultADir, "日记", "2026-12-29 无感测试.md"),
          "utf8"
        );
        const mergedText = await readFile(
          join(vaultBDir, "日记", "2026-12-29 无感测试.md"),
          "utf8"
        );
        assert(
          mergedText.includes("第一段已由甲方在线修订。") &&
            mergedText.includes("第二段已由乙方在中文输入法下连续输入完成。") &&
            !mergedText.includes("<<<<<<<"),
          `unexpected merged content B=${JSON.stringify(mergedText)} A=${JSON.stringify(mergedTextA)}`
        );
        if (mergedTextA !== mergedText) {
          throw new Error(
            `post-IME content diff: A=${JSON.stringify(mergedTextA)} vs B=${JSON.stringify(mergedText)}`
          );
        }
        assertHashMapsEqual(
          await snapshotVaultFiles(vaultADir),
          await snapshotVaultFiles(vaultBDir),
          "post-IME auto merge"
        );
      }
    );

    await step(
      5,
      totalSteps,
      "硬冲突零污染收件箱与真实 ConflictModal 解决收敛",
      async () => {
        await pageA.call(async () => {
          await window.app.vault.create(
            "冲突测试.md",
            "唯一正文行：原始基线\n"
          );
        });
        await syncAndWait(pageA, 20_000);
        await syncAndWait(pageB, 20_000);
        await pageB.waitFor(
          () => !!window.app.vault.getAbstractFileByPath("冲突测试.md"),
          [],
          { timeoutMs: 20_000, label: "Vault B receives conflict baseline" }
        );

        await openSettingsTab(pageB);
        await clickButton(pageB, "锁定");
        await closeAllModals(pageB);
        await waitStatusContains(pageB, "同步已锁定", 10_000);

        await pageA.call(async () => {
          const f = window.app.vault.getAbstractFileByPath("冲突测试.md");
          await window.app.vault.modify(f, "唯一正文行：甲方冲突版本\n");
        });
        await syncAndWait(pageA, 20_000);

        await pageB.call(async () => {
          const f = window.app.vault.getAbstractFileByPath("冲突测试.md");
          await window.app.vault.modify(f, "唯一正文行：乙方冲突版本\n");
        });
        await pageB.call(() => {
          const item = Array.from(
            document.querySelectorAll(".status-bar-item")
          ).find((el) => (el.textContent ?? "").includes("同步已锁定"));
          if (item instanceof HTMLElement) item.click();
        });
        await submitPromptModal(pageB, "解锁同步", ["pw-e2e-v1"]);
        await waitStatusContains(pageB, "⚠ 1 个冲突", 25_000);

        const conflictDisk = await readFile(
          join(vaultBDir, "冲突测试.md"),
          "utf8"
        );
        assert(
          !conflictDisk.includes("<<<<<<<"),
          "conflict must never inject git markers into active note"
        );

        await pageB.call(() => {
          window.app.commands.executeCommandById("wugan-sync:open-sync-status");
        });
        await pageB.waitFor(
          () =>
            Array.from(document.querySelectorAll(".modal button")).some(
              (b) => (b.textContent ?? "").trim() === "对比处理"
            ),
          [],
          { timeoutMs: 10_000, label: "status modal conflict button" }
        );
        await clickButton(pageB, "对比处理");
        await pageB.waitFor(
          () =>
            Array.from(document.querySelectorAll(".modal button")).some(
              (b) => (b.textContent ?? "").trim() === "上下拼接两版"
            ),
          [],
          { timeoutMs: 15_000, label: "ConflictModal loaded" }
        );
        await clickButton(pageB, "上下拼接两版");
        await pageB.waitFor(
          () =>
            !Array.from(document.querySelectorAll(".modal-title")).some((el) =>
              (el.textContent ?? "").includes("解决冲突")
            ),
          [],
          { timeoutMs: 20_000, label: "ConflictModal resolved and closed" }
        );
        await waitStatusContains(pageB, "✓ 已同步", 20_000);

        await syncAndWait(pageA, 20_000);

        const resolvedText = await readFile(
          join(vaultADir, "冲突测试.md"),
          "utf8"
        );
        assert(
          resolvedText.includes("甲方冲突版本") &&
            resolvedText.includes("乙方冲突版本"),
          `resolved conflict missing expected sides: ${resolvedText}`
        );
        assertHashMapsEqual(
          await snapshotVaultFiles(vaultADir),
          await snapshotVaultFiles(vaultBDir),
          "post-conflict resolution"
        );
      }
    );

    await step(
      6,
      totalSteps,
      "真实 UI 在线改密（旧口令+新口令）与旧口令失效校验",
      async () => {
        await openSettingsTab(pageA);
        await clearNotices(pageA);
        await clickButton(pageA, "修改口令");
        await submitPromptModal(pageA, "修改同步口令", [
          "pw-e2e-v1",
          "pw-e2e-v2",
          "pw-e2e-v2",
        ]);
        await waitNoticeContains(pageA, "同步口令已修改", 20_000);
        await closeAllModals(pageA);

        await openSettingsTab(pageB);
        await clickButton(pageB, "锁定");
        await closeAllModals(pageB);
        await waitStatusContains(pageB, "同步已锁定", 10_000);

        await clearNotices(pageB);
        await pageB.call(() => {
          const item = Array.from(
            document.querySelectorAll(".status-bar-item")
          ).find((el) => (el.textContent ?? "").includes("同步已锁定"));
          if (item instanceof HTMLElement) item.click();
        });
        await submitPromptModal(pageB, "解锁同步", ["pw-e2e-v1"]);
        await pageB.waitFor(
          () => {
            const docs = new Set([document]);
            for (const d of [
              window.app?.setting?.containerEl?.ownerDocument,
              window.app?.setting?.activeTab?.containerEl?.ownerDocument,
              window.activeDocument,
            ]) {
              if (d) docs.add(d);
            }
            const btn = [...docs]
              .flatMap((d) => Array.from(d.querySelectorAll(".modal button")))
              .find((b) => (b.textContent ?? "").trim() === "确认");
            return !!btn && !btn.disabled;
          },
          [],
          { timeoutMs: 15_000, label: "old password rejected" }
        );
        await submitPromptModal(pageB, "解锁同步", ["pw-e2e-v2"]);
        await pageB.waitFor(
          () => {
            const docs = new Set([document]);
            for (const d of [
              window.app?.setting?.containerEl?.ownerDocument,
              window.app?.setting?.activeTab?.containerEl?.ownerDocument,
              window.activeDocument,
            ]) {
              if (d) docs.add(d);
            }
            return ![...docs].some((d) =>
              Array.from(d.querySelectorAll(".modal-title")).some((el) =>
                (el.textContent ?? "").includes("解锁同步")
              )
            );
          },
          [],
          { timeoutMs: 20_000, label: "new password unlock complete" }
        );
        await waitStatusContains(pageB, "✓ 已同步", 20_000);
      }
    );

    await step(
      7,
      totalSteps,
      "云端历史、回收站、设备管理与只读清理预览（禁用真实删除）",
      async () => {
        await pageA.call(async () => {
          const target =
            window.app.vault.getAbstractFileByPath("归档/待删除.md");
          if (target) await window.app.vault.delete(target);
        });
        await syncAndWait(pageA, 20_000);
        await syncAndWait(pageB, 20_000);
        await pageB.waitFor(
          () => !window.app.vault.getAbstractFileByPath("归档/待删除.md"),
          [],
          { timeoutMs: 20_000, label: "Vault B applies remote delete" }
        );

        await pageA.call(async () => {
          await window.app.workspace.openLinkText(
            "日记/2026-12-29 无感测试.md",
            "",
            false
          );
        });
        await sleep(300);
        await pageA.call(() => {
          window.app.commands.executeCommandById("wugan-sync:view-history");
        });
        await pageA.waitFor(
          () =>
            Array.from(document.querySelectorAll(".modal-title")).some((el) =>
              (el.textContent ?? "").includes("云端历史版本")
            ) &&
            document.querySelectorAll(".modal .wugan-history-item").length >= 2,
          [],
          { timeoutMs: 15_000, label: "history modal with versions" }
        );
        await closeAllModals(pageA);

        await pageA.call(() => {
          window.app.commands.executeCommandById("wugan-sync:view-deleted");
        });
        await pageA.waitFor(
          () =>
            Array.from(
              document.querySelectorAll(".modal .wugan-history-item")
            ).some((el) => (el.textContent ?? "").includes("归档/待删除.md")),
          [],
          { timeoutMs: 15_000, label: "recycle bin shows deleted note" }
        );
        await pageA.call(() => {
          const filters = document.querySelector(
            ".modal .wugan-recycle-filters"
          );
          filters.querySelector("input[type=search]").value =
            "missing-e2e-note";
          for (const input of filters.querySelectorAll("input[type=date]"))
            input.value = "2000-01-01";
        });
        await clickButton(pageA, "重置筛选", ".modal .wugan-recycle-filters");
        await pageA.waitFor(
          () =>
            Array.from(
              document.querySelectorAll(".modal .wugan-recycle-filters input")
            ).every((input) => !input.value) &&
            document
              .querySelector(".modal .wugan-recycle-body .wugan-history-list")
              ?.textContent.includes("归档/待删除.md"),
          [],
          { timeoutMs: 15_000, label: "recycle reset restores deleted note" }
        );
        await closeAllModals(pageA);

        await pageA.call(() => {
          window.app.commands.executeCommandById("wugan-sync:manage-devices");
        });
        await pageA.waitFor(
          () =>
            Array.from(document.querySelectorAll(".modal-title")).some((el) =>
              (el.textContent ?? "").includes("同步设备管理")
            ) &&
            document.querySelectorAll(".modal .wugan-device-list .setting-item")
              .length >= 2,
          [],
          { timeoutMs: 15_000, label: "device modal lists 2 devices" }
        );
        await clickButton(pageA, "标记遗失/淘汰", ".modal .wugan-device-list");
        assert(
          await pageA.call(() =>
            document
              .querySelector(".modal .wugan-device-list")
              .textContent.includes("再次点击确认淘汰")
          )
        );
        await pageA.waitFor(
          () =>
            document
              .querySelector(".modal .wugan-device-list")
              ?.textContent.includes("标记遗失/淘汰"),
          [],
          { timeoutMs: 8_000, label: "device retirement confirmation expired" }
        );
        await closeAllModals(pageA);

        const orphanKey = `desktop-e2e/wugan/blobs/${"f".repeat(64)}`;
        const stale = new Date(Date.now() - 38 * 86400000);
        const beforeKeys = [...s3.objects.keys()];
        assert(!s3.objects.has(orphanKey), "isolated GC fixture collision");
        s3.objects.set(orphanKey, {
          body: Buffer.from("orphan"),
          etag: '"stale"',
          lastModified: stale.toUTCString(),
          lastModifiedIso: stale.toISOString(),
          contentType: "application/octet-stream",
        });
        const objectsBeforeGc = s3.objects.size;
        await clearNotices(pageA);
        await pageA.call(() => {
          window.app.commands.executeCommandById("wugan-sync:gc-preview");
        });
        await pageA.waitFor(
          () =>
            Array.from(document.querySelectorAll(".modal")).some(
              (el) =>
                el.textContent.includes("云端存储分析与清理预览") &&
                el.querySelectorAll("progress").length === 3 &&
                el.textContent.includes("附件/大文件.bin")
            ),
          [],
          { timeoutMs: 15_000, label: "gc-preview response" }
        );
        assert(
          s3.objects.size === objectsBeforeGc,
          `Dry-run GC must not delete remote objects (${objectsBeforeGc} -> ${s3.objects.size})`
        );
        const deleteButtons = await pageA.call(() => {
          const modal = [...document.querySelectorAll(".modal")].find((el) =>
            el.textContent.includes("云端存储分析与清理预览")
          );
          return [...modal.querySelectorAll("button")]
            .map((b) => b.textContent)
            .filter((t) => /清理远端|确认永久删除/.test(t ?? ""));
        });
        assert(
          deleteButtons.length === 0,
          `Real remote deletion entry must be disabled: ${deleteButtons}`
        );
        await sleep(600);
        assert(
          s3.objects.has(orphanKey) &&
            beforeKeys.every((key) => s3.objects.has(key)) &&
            s3.objects.size === objectsBeforeGc,
          "read-only preview must not remove any remote object"
        );
        await closeAllModals(pageA);
      }
    );

    await step(
      8,
      totalSteps,
      "凭据隔离硬门禁（data.json 零敏感字段）与同 Profile IndexedDB 隔离校验",
      async () => {
        const forbidden = [
          "deviceId",
          "accessKeyId",
          "secretAccessKey",
          "contentKey",
          "metaKey",
          "vaultMasterKey",
          "wrappedMasterKey",
          s3.accessKeyId,
          s3.secretAccessKey,
          "pw-e2e-v1",
          "pw-e2e-v2",
        ];
        for (const vDir of [vaultADir, vaultBDir]) {
          const dataPath = join(
            vDir,
            ".obsidian",
            "plugins",
            "wugan-sync",
            "data.json"
          );
          const raw = await readFile(dataPath, "utf8");
          for (const secret of forbidden) {
            assert(
              !raw.includes(secret),
              `${dataPath} leaked forbidden field/value: ${secret}`
            );
          }
        }
        const dbs = await pageA.call(async () => {
          const list = await indexedDB.databases();
          return list.map((d) => d.name).filter(Boolean);
        });
        assert(
          dbs.includes(`wugan-sync-${VAULT_A_ID}`) &&
            dbs.includes(`wugan-sync-${VAULT_B_ID}`),
          `Expected isolated IndexedDB per appId, got: ${JSON.stringify(dbs)}`
        );
      }
    );

    await step(
      9,
      totalSteps,
      "独立只读导出工具 dist/export.mjs 三方字节 SHA-256 一致性校验",
      async () => {
        const exportOut = join(workDir, "exported-s3");
        const dataJsonPath = join(
          vaultADir,
          ".obsidian",
          "plugins",
          "wugan-sync",
          "data.json"
        );
        await execFileAsync(
          process.execPath,
          [join(rootDir, "dist", "export.mjs"), dataJsonPath, exportOut],
          {
            env: {
              ...process.env,
              WUGAN_USER: s3.accessKeyId,
              WUGAN_SECRET: s3.secretAccessKey,
              WUGAN_PASSWORD: "pw-e2e-v2",
              ...(s3SecretKey ? { WUGAN_SECRET_KEY: s3SecretKey } : {}),
            },
          }
        );
        const hashA = await snapshotVaultFiles(vaultADir);
        const hashB = await snapshotVaultFiles(vaultBDir);
        const hashExport = await snapshotVaultFiles(exportOut);
        assertHashMapsEqual(hashA, hashB, "Vault A vs Vault B final");
        assertHashMapsEqual(hashA, hashExport, "Vault A vs dist/export.mjs");
      }
    );

    await step(
      10,
      totalSteps,
      "文件菜单忽略、诊断面板单文件放行与批量删除恢复",
      async () => {
        await pageA.bringToFront();
        await pageA.call(async () => {
          for (let i = 0; i < 5; i++)
            await window.app.vault.create(`guard-${i}.md`, `safe-${i}`);
        });
        await syncAndWait(pageA);
        await pageA.waitFor(
          () =>
            !!document.querySelector('.nav-file-title[data-path="guard-0.md"]'),
          [],
          { timeoutMs: 5000, label: "file explorer item" }
        );
        await pageA.call(() =>
          document
            .querySelector('.nav-file-title[data-path="guard-0.md"]')
            .dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: 80,
                clientY: 200,
                button: 2,
              })
            )
        );
        await pageA.waitFor(
          () =>
            [...document.querySelectorAll(".menu-item")].some((el) =>
              el.textContent.includes("加入同步忽略")
            ),
          [],
          { timeoutMs: 5000, label: "ignore menu" }
        );
        await pageA.call(() => {
          [...document.querySelectorAll(".menu-item")]
            .find((el) => el.textContent.includes("加入同步忽略"))
            .click();
        });
        await waitNoticeAny(pageA, ["同步范围设置已保存"]);
        await clearNotices(pageA);
        await pageA.call(() => {
          window.app.commands.executeCommandById("wugan-sync:open-sync-status");
          [...document.querySelectorAll(".modal summary")]
            .find((el) => el.textContent.includes("未同步"))
            .click();
        });
        await pageA.waitFor(
          () =>
            [...document.querySelectorAll(".modal .setting-item")].some(
              (el) =>
                el.textContent.includes("guard-0.md") &&
                el.textContent.includes("仅放行此文件")
            ),
          [],
          { timeoutMs: 5000, label: "diagnostics reason" }
        );
        await pageA.call(() => {
          [...document.querySelectorAll(".modal button")]
            .find((el) => el.textContent === "仅放行此文件")
            .click();
        });
        await waitNoticeAny(pageA, ["同步范围设置已保存"]);
        await closeAllModals(pageA);
        await syncAndWait(pageA);
        await pageA.call(async () => {
          const vault = window.app.vault;
          for (let i = 0; i < 5; i++)
            await vault.delete(vault.getAbstractFileByPath(`guard-${i}.md`));
          window.app.commands.executeCommandById("wugan-sync:sync-now");
        });
        await pageA.waitFor(
          () =>
            [...document.querySelectorAll(".modal button")].some(
              (el) => el.textContent === "从云端恢复"
            ),
          [],
          { timeoutMs: 10000, label: "bulk review" }
        );
        await pageA.call(() => {
          const restore = [...document.querySelectorAll(".modal button")].find(
            (el) => el.textContent === "从云端恢复"
          );
          restore.click();
        });
        await pageA.waitFor(
          () =>
            [...document.querySelectorAll(".modal button")].some(
              (el) => el.textContent === "确认丢弃本地变更"
            ),
          [],
          { timeoutMs: 3000, label: "restore armed" }
        );
        await sleep(600);
        await pageA.call(() => {
          [...document.querySelectorAll(".modal button")]
            .find((el) => el.textContent === "确认丢弃本地变更")
            .click();
        });
        await pageA.waitFor(
          () =>
            Array.from({ length: 5 }, (_, i) =>
              window.app.vault.getAbstractFileByPath(`guard-${i}.md`)
            ).every(Boolean),
          [],
          { timeoutMs: 10000, label: "restored notes" }
        );
        for (let i = 0; i < 5; i++)
          assert(
            (await readFile(join(vaultADir, `guard-${i}.md`), "utf8")) ===
              `safe-${i}`,
            "restored note content"
          );
      }
    );
    await step(
      11,
      totalSteps,
      "配置同步首次开启确认与社区插件仅传 data.json",
      async () => {
        const dir = ".obsidian/plugins/example-sync";
        const value = '{"color":"teal"}';
        for (const vault of [vaultADir, vaultBDir])
          await mkdir(join(vault, dir), { recursive: true });
        await writeFile(join(vaultADir, dir, "data.json"), value);
        await writeFile(join(vaultADir, dir, "styles.css"), "body {}");

        const findPickerIndex = (page) =>
          page.waitFor(
            () =>
              [
                document,
                window.app.setting.activeTab.containerEl.ownerDocument,
                window.activeDocument,
              ].findIndex((doc) =>
                doc
                  ?.querySelector(".wugan-config-picker")
                  ?.textContent.includes("example-sync")
              ) + 1,
            [],
            { timeoutMs: 5000, label: "plugin selection" }
          );

        const toggleObsidianConfig = async (page) => {
          await page.call(() => {
            const el = window.app.setting.activeTab.containerEl;
            const row = [...el.querySelectorAll(".setting-item")].find((item) =>
              item.textContent.includes("同步 .obsidian 配置与插件")
            );
            if (!row) throw new Error("syncObsidianConfig row missing");
            row.querySelector(".checkbox-container").click();
          });
        };

        const isObsidianConfigOn = (page) =>
          page.call(() => {
            const el = window.app.setting.activeTab.containerEl;
            const row = [...el.querySelectorAll(".setting-item")].find((item) =>
              item.textContent.includes("同步 .obsidian 配置与插件")
            );
            return Boolean(
              row?.querySelector(".checkbox-container.is-enabled")
            );
          });

        // Verify disabled state keeps picker editable, unconfirmed enable prompts & cancel stays false.
        await openSettingsTab(pageA);
        await clearNotices(pageA);
        if (await isObsidianConfigOn(pageA)) {
          await toggleObsidianConfig(pageA);
          await waitNoticeContains(pageA, "同步范围设置已保存", 10000);
        }
        assert(
          !(await isObsidianConfigOn(pageA)),
          "syncObsidianConfig should be off"
        );
        await toggleObsidianConfig(pageA);
        await pageA.waitFor(
          () =>
            [
              document,
              window.app.setting.activeTab.containerEl.ownerDocument,
              window.activeDocument,
            ].some((d) =>
              Array.from(d?.querySelectorAll(".modal-title") ?? []).some((el) =>
                (el.textContent ?? "").includes("确认 .obsidian 同步范围")
              )
            ),
          [],
          { timeoutMs: 5000, label: "confirm config scope modal" }
        );
        await clickButton(pageA, "取消");
        await sleep(150);
        assert(
          !(await isObsidianConfigOn(pageA)),
          "cancel confirm modal must keep syncObsidianConfig false"
        );

        for (const page of [pageA, pageB]) {
          await openSettingsTab(page);
          await clearNotices(page);
          if (await isObsidianConfigOn(page)) {
            await toggleObsidianConfig(page);
            await waitNoticeContains(page, "同步范围设置已保存", 10000);
          }
          await clearNotices(page);
          await clickButton(page, "选择同步配置");
          const index = await findPickerIndex(page);
          await page.call((idx) => {
            const modal = [
              document,
              window.app.setting.activeTab.containerEl.ownerDocument,
              window.activeDocument,
            ][idx - 1].querySelector(".wugan-config-picker");
            if (!modal.textContent.includes("可能含服务凭据"))
              throw Error("missing warning");
            for (const row of modal.querySelectorAll(".setting-item")) {
              const toggle = row.querySelector(".checkbox-container");
              if (
                toggle &&
                (toggle.classList.contains("is-enabled") ||
                  row.textContent.includes("example-sync"))
              )
                toggle.click();
            }
          }, index);
          await clickButton(page, "保存选择");
          await waitNoticeContains(page, "同步范围设置已保存", 10000);
          assert(
            !(await isObsidianConfigOn(page)),
            "saving picker while off must keep syncObsidianConfig false"
          );
          await clearNotices(page);
          // Confirmed unchanged selection enables directly without re-prompting.
          await toggleObsidianConfig(page);
          await waitNoticeContains(page, "同步范围设置已保存", 10000);
          assert(
            await isObsidianConfigOn(page),
            "confirmed scope should enable syncObsidianConfig directly"
          );
          await closeAllModals(page);
          await syncAndWait(page);
        }
        await syncAndWait(pageB);
        assert(
          (await readFile(join(vaultBDir, dir, "data.json"), "utf8")) === value,
          "plugin data mismatch"
        );
        assert(
          !(await exists(join(vaultBDir, dir, "styles.css"))),
          "plugin css copied"
        );
      }
    );
    await step(
      12,
      totalSteps,
      "真实 Obsidian WebDAV 后端双库同步与零未捕获异常校验",
      async () => {
        assert(
          pageA.exceptions.length === 0 && pageB.exceptions.length === 0,
          `Uncaught exceptions detected: A=${JSON.stringify(pageA.exceptions)} B=${JSON.stringify(pageB.exceptions)}`
        );
        for (const p of pages) p.close();
        pages.length = 0;
        terminateTree(mainChild.pid);
        mainChild = null;
        await sleep(800);

        const davUd = join(davWorkDir, "userdata");
        const davA = join(davWorkDir, "vault-dav-a");
        const davB = join(davWorkDir, "vault-dav-b");
        const davIdA = "d1d2d3d4e5f60001";
        const davIdB = "d1d2d3d4e5f60002";
        for (const vDir of [davA, davB]) {
          const pluginDir = join(vDir, ".obsidian", "plugins", "wugan-sync");
          await mkdir(pluginDir, { recursive: true });
          await writeFile(
            join(vDir, ".obsidian", "community-plugins.json"),
            JSON.stringify(["wugan-sync"])
          );
          for (const file of ["main.js", "manifest.json", "styles.css"]) {
            await copyFile(join(rootDir, file), join(pluginDir, file));
          }
        }
        await mkdir(davUd, { recursive: true });
        await writeFile(
          join(davUd, "obsidian.json"),
          JSON.stringify({
            vaults: {
              [davIdA]: { path: davA, ts: Date.now() - 1000, open: true },
              [davIdB]: { path: davB, ts: Date.now(), open: true },
            },
          })
        );
        const davPort = await findFreePort();
        davChild = spawn(
          obsidianBin,
          [
            `--user-data-dir=${davUd}`,
            `--remote-debugging-port=${davPort}`,
            "--disable-gpu-sandbox",
            "--disable-features=CalculateNativeWinOcclusion",
          ],
          { stdio: "ignore" }
        );
        const davPages = await waitForObsidianPages(davPort, 2, 30_000);
        pages.push(...davPages);
        let dPageA;
        let dPageB;
        for (const p of davPages) {
          const appId = await p.waitFor(() => window.app?.appId, [], {
            timeoutMs: 20_000,
            label: "dav window.app.appId",
          });
          if (appId === davIdA) dPageA = p;
          else if (appId === davIdB) dPageB = p;
        }
        assert(dPageA && dPageB, "failed to map WebDAV Vault A and Vault B");
        await trustAndWaitPlugin(dPageA, davIdA);
        await trustAndWaitPlugin(dPageB, davIdB);

        const davBundle = JSON.stringify({
          format: "wugan-sync-config",
          version: 1,
          settings: {
            provider: "webdav",
            endpoint: dav.endpoint,
            bucket: "",
            region: "",
            root: "obsidian-dav-e2e",
            background: true,
          },
          credentials: {
            accessKeyId: dav.username,
            secretAccessKey: dav.password,
          },
        });
        // 1. Default WebDAV lacks supportsPutIfMatch: creating a new v2 vault on empty prefix must fail closed with zero writes.
        const davEmptyBundle = JSON.stringify({
          format: "wugan-sync-config",
          version: 1,
          settings: {
            provider: "webdav",
            endpoint: dav.endpoint,
            bucket: "",
            region: "",
            root: "obsidian-dav-empty",
            background: true,
          },
          credentials: {
            accessKeyId: dav.username,
            secretAccessKey: dav.password,
          },
        });
        await importConfigViaUI(dPageA, davEmptyBundle, "", null);
        await clearNotices(dPageA);
        await expandConnectionCard(dPageA);
        await clickButton(dPageA, "保存连接并解锁");
        await submitPromptModal(dPageA, "解锁或创建仓库", ["dav-pw-1"]);
        await waitNoticeContains(dPageA, "If-Match", 15_000);
        assert(
          dav.files.size === 0,
          `WebDAV empty-prefix create must write zero objects, got ${dav.files.size}`
        );
        await closeAllModals(dPageA);

        // 2. Seed a pre-existing v2 vault from the S3 server objects into WebDAV and verify read-only unlock & pull.
        const seedPrefix = "desktop-e2e/";
        const davRoot = "obsidian-dav-e2e/";
        const ensureDavParents = (rel) => {
          const parts = rel.split("/");
          for (let i = 1; i < parts.length; i += 1) {
            dav.dirs.add(parts.slice(0, i).join("/"));
          }
        };
        let copiedObjects = 0;
        for (const [k, entry] of s3.objects.entries()) {
          if (!k.startsWith(seedPrefix)) continue;
          const rel = `${davRoot}${k.slice(seedPrefix.length)}`;
          ensureDavParents(rel);
          dav.files.set(rel, {
            body: Buffer.from(entry.body),
            etag: entry.etag,
            contentType: entry.contentType || "application/octet-stream",
            lastModified: entry.lastModified,
          });
          copiedObjects += 1;
        }
        assert(
          copiedObjects > 0 && s3SecretKey,
          "Expected pre-seeded v2 S3 objects and s3SecretKey from step 1 (run full E2E or --only 1,12)"
        );

        await importConfigViaUI(dPageA, davBundle, "", null);
        await expandConnectionCard(dPageA);
        await clickButton(dPageA, "保存连接并解锁");
        await submitPromptModal(dPageA, "解锁或创建仓库", [
          "pw-e2e-v2",
          s3SecretKey,
        ]);
        await closeAllModals(dPageA);
        await waitStatusContains(dPageA, "WebDAV 只读（暂停写入）", 25_000);
        await importConfigViaUI(dPageB, davBundle, "", null);
        await expandConnectionCard(dPageB);
        await clickButton(dPageB, "保存连接并解锁");
        await submitPromptModal(dPageB, "解锁或创建仓库", [
          "pw-e2e-v2",
          s3SecretKey,
        ]);
        await closeAllModals(dPageB);
        await waitStatusContains(dPageB, "WebDAV 只读（暂停写入）", 25_000);
        const davSizeAfterSeed = dav.files.size;
        for (const p of [dPageA, dPageB]) {
          await clearNotices(p);
          await p.call(() => {
            window.app.commands.executeCommandById("wugan-sync:sync-now");
          });
        }
        const deadline = Date.now() + 20_000;
        let filesDavA = new Map();
        let filesDavB = new Map();
        while (Date.now() < deadline) {
          filesDavA = await snapshotVaultFiles(davA);
          filesDavB = await snapshotVaultFiles(davB);
          if (filesDavA.size > 0 && filesDavA.size === filesDavB.size) break;
          await sleep(250);
        }
        assert(
          filesDavA.size > 0,
          `Expected WebDAV read-only pull to fetch notes, got 0 files in davA`
        );
        assertHashMapsEqual(
          filesDavA,
          filesDavB,
          "Obsidian WebDAV dual-vault read-only v2 pull"
        );
        assert(
          dav.files.size === davSizeAfterSeed,
          `WebDAV read-only pull must perform zero remote writes (${davSizeAfterSeed} -> ${dav.files.size})`
        );
        assert(
          dPageA.exceptions.length === 0 && dPageB.exceptions.length === 0,
          `Uncaught WebDAV exceptions: A=${JSON.stringify(dPageA.exceptions)} B=${JSON.stringify(dPageB.exceptions)}`
        );
      }
    );

    if (activeOnlyTokens && matchedStepCount === 0) {
      throw new EnvBlockedError(
        `--only ${activeOnlyTokens.join(",")} did not match any step`
      );
    }
    const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const label = activeOnlyTokens
      ? `${matchedStepCount}/${totalSteps} (filtered by --only)`
      : `${totalSteps}/${totalSteps}`;
    console.log(
      `\nALL ${label} OBSIDIAN REAL E2E CHECKS PASSED in ${totalSec}s`
    );
  } finally {
    for (const p of pages) p.close();
    terminateTree(mainChild?.pid);
    terminateTree(davChild?.pid);
    await s3.close().catch(() => {});
    await dav?.close().catch(() => {});
    await sleep(800);
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  runObsidian().catch((err) => {
    const code =
      typeof err?.exitCode === "number"
        ? err.exitCode
        : EXIT_CODES.HARNESS_ERROR;
    const kind = err?.kind ?? "HARNESS_ERROR";
    console.error(
      `\nOBSIDIAN E2E FAILED [${kind}, exit=${code}]:`,
      err instanceof Error ? err.stack : err
    );
    process.exitCode = code;
  });
