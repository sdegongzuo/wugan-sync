import fs from "node:fs";
import path from "node:path";

const TESTS_DIR = path.resolve("tests");
const LEGACY_DOT_REVIEW_ALLOWLIST = new Set([
  "dot-review-round3-softlimit.test.ts",
  "dot-review-round4-softlimit-ui.test.ts",
]);
const MANDATORY_REAL_KDF_FILES = new Set([
  "crypto.test.ts",
  "two-secret.test.ts",
  "vault-v2.test.ts",
  "vault-v2-s3-adapter.test.ts",
  "v1-to-v2-upgrade.test.ts",
  "change-password.test.ts",
  "qr-pairing.test.ts",
  "config.test.ts",
  "e2e-http.test.ts",
  "webdav.test.ts",
  "epoch-cutover-real-kdf.test.ts",
]);
const TIMEOUT_ALLOWLIST = new Map([
  ["epoch-cutover-real-kdf.test.ts", 60_000],
  ["e2e-http.test.ts", 45_000],
]);
const MAX_DEFAULT_TIMEOUT_MS = 30_000;
const SOFT_TOTAL_BUDGET_MS = Number(
  process.env.WUGAN_SOFT_TOTAL_BUDGET_MS || 45_000
);
const SOFT_FILE_BUDGET_MS = Number(
  process.env.WUGAN_SOFT_FILE_BUDGET_MS || 15_000
);

function walkFilesWithSuffix(dir, suffix) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFilesWithSuffix(full, suffix));
    else if (entry.name.endsWith(suffix)) out.push(full);
  }
  return out.sort();
}

function walkTestFiles(dir) {
  return walkFilesWithSuffix(dir, ".test.ts");
}

function parseArgs(argv) {
  let reportPath = null;
  let strictTiming = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--report") {
      reportPath = argv[i + 1] ?? null;
      i += 1;
    } else if (argv[i] === "--strict-timing") {
      strictTiming = true;
    }
  }
  return { reportPath, strictTiming };
}

function checkStaticHygiene() {
  const errors = [];
  const files = walkTestFiles(TESTS_DIR);

  for (const file of files) {
    const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
    const base = path.basename(file);
    const src = fs.readFileSync(file, "utf8");
    const lines = src.split(/\r?\n/);

    if (
      /^dot-review-round.*\.test\.ts$/.test(base) &&
      !LEGACY_DOT_REVIEW_ALLOWLIST.has(base)
    ) {
      errors.push(
        `${rel}: forbid new dot-review-round*.test.ts files; merge into the owning domain test file`
      );
    }

    const usesFastKdfMock = /vi\.mock\([^)]*src\/crypto\/pbkdf2/.test(src);
    if (MANDATORY_REAL_KDF_FILES.has(base) && usesFastKdfMock) {
      errors.push(
        `${rel}: mandatory real-600k test file must NOT mock src/crypto/pbkdf2`
      );
    }
    if (
      usesFastKdfMock &&
      (!/afterAll\s*\(/.test(src) ||
        !/\.calls\s*\)\s*\.toBeGreaterThan\s*\(\s*0\s*\)/.test(src))
    ) {
      errors.push(
        `${rel}: fast-kdf mock must include afterAll(() => expect(kdfMock.calls).toBeGreaterThan(0)) probe`
      );
    }

    const maxTimeout = TIMEOUT_ALLOWLIST.get(base) ?? MAX_DEFAULT_TIMEOUT_MS;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;

      if (/\bclass\s+(FakeEl|MockEl)\b/.test(line)) {
        errors.push(
          `${rel}:${lineNo}: reuse FakeEl from tests/helpers/obsidian-dom.ts instead of defining local FakeEl/MockEl`
        );
      }
      if (/\bfunction\s+(memDisk|textDisk|auditMemDisk)\s*\(/.test(line)) {
        errors.push(
          `${rel}:${lineNo}: reuse tests/helpers/mem-disk.ts instead of defining local memDisk/textDisk/auditMemDisk`
        );
      }
      if (/\bconsole\.log\s*\(/.test(line)) {
        errors.push(
          `${rel}:${lineNo}: remove leftover console.log from test file`
        );
      }
      const timeoutMatch = line.match(/\},?\s*(\d[\d_]{4,})\s*\)\s*;?\s*$/);
      if (timeoutMatch) {
        const ms = Number(timeoutMatch[1].replace(/_/g, ""));
        if (Number.isFinite(ms) && ms > maxTimeout) {
          errors.push(
            `${rel}:${lineNo}: test timeout ${ms}ms exceeds allowed cap ${maxTimeout}ms`
          );
        }
      }
    }
  }

  const srcDir = path.resolve(process.cwd(), "src");
  if (fs.existsSync(srcDir)) {
    for (const file of walkFilesWithSuffix(srcDir, ".ts")) {
      const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        // 禁止 Obsidian 社区审核报错的直接 .style.<prop> = 赋值（统一用 CSS 类、setCssProps 或 setCssStyles）
        if (/\.style\.[a-zA-Z_$][\w$]*\s*=/.test(line)) {
          errors.push(
            `${rel}:${i + 1}: avoid direct .style.* assignment (use CSS classes, setCssProps, or setCssStyles)`
          );
        }
      }
    }
  }

  return errors;
}

function checkTimingReport(reportPath, strictTiming) {
  if (!fs.existsSync(reportPath)) {
    console.warn(`[test-hygiene] timing report not found: ${reportPath}`);
    return [];
  }
  const data = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const results = Array.isArray(data.testResults) ? data.testResults : [];
  const fileDurations = results
    .map((r) => ({
      name: path.relative(process.cwd(), r.name).replace(/\\/g, "/"),
      ms:
        typeof r.endTime === "number" && typeof r.startTime === "number"
          ? Math.max(0, r.endTime - r.startTime)
          : 0,
    }))
    .sort((a, b) => b.ms - a.ms);
  const start =
    typeof data.startTime === "number"
      ? data.startTime
      : Math.min(
          ...results.map((r) => r.startTime).filter((n) => Number.isFinite(n))
        );
  const end = Math.max(
    ...results.map((r) => r.endTime).filter((n) => Number.isFinite(n))
  );
  const totalMs =
    Number.isFinite(start) && Number.isFinite(end)
      ? Math.max(0, end - start)
      : 0;

  console.log(
    `[test-hygiene] L1 total: ${(totalMs / 1000).toFixed(2)}s across ${results.length} files`
  );
  console.log("[test-hygiene] Top 5 slowest files:");
  for (const item of fileDurations.slice(0, 5)) {
    console.log(`  - ${(item.ms / 1000).toFixed(2)}s  ${item.name}`);
  }

  const warnings = [];
  if (totalMs > SOFT_TOTAL_BUDGET_MS) {
    warnings.push(
      `L1 total ${(totalMs / 1000).toFixed(2)}s exceeded soft budget ${(SOFT_TOTAL_BUDGET_MS / 1000).toFixed(0)}s`
    );
  }
  for (const item of fileDurations) {
    if (item.ms > SOFT_FILE_BUDGET_MS) {
      warnings.push(
        `${item.name} took ${(item.ms / 1000).toFixed(2)}s (> ${(SOFT_FILE_BUDGET_MS / 1000).toFixed(0)}s soft budget; consider splitting)`
      );
    }
  }

  if (warnings.length > 0) {
    for (const w of warnings) {
      if (process.env.GITHUB_ACTIONS === "true") {
        console.log(`::warning title=Test timing budget::${w}`);
      } else {
        console.warn(`[test-hygiene][WARN] ${w}`);
      }
    }
  }

  return strictTiming ? warnings : [];
}

const { reportPath, strictTiming } = parseArgs(process.argv.slice(2));
const errors = checkStaticHygiene();
if (reportPath) errors.push(...checkTimingReport(reportPath, strictTiming));

if (errors.length > 0) {
  console.error("[test-hygiene] FAIL:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log("[test-hygiene] OK");
