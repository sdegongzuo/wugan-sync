import { normalizeSyncPath } from "./path";

export type ScopeSettings = {
  ignorePrefixes?: string[];
  allowPaths?: string[];
  ignoreSuffixes?: string[];
  maxFileSizeMb?: number;
  mobileMaxTextKb?: number;
  mobileMaxAttachmentMb?: number;
  syncObsidianConfig?: boolean;
  mobile?: boolean;
  configDir?: string;
};

const defaults = {
  maxFileSizeMb: 100,
  mobileMaxTextKb: 512,
  mobileMaxAttachmentMb: 5,
};
const fixedNames = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
const obsidianFiles = new Set([
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "community-plugins.json",
  "core-plugins.json",
]);
const textExtensions = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".canvas",
  ".json",
  ".jsonc",
  ".yml",
  ".yaml",
  ".css",
  ".js",
  ".ts",
  ".html",
  ".htm",
  ".xml",
  ".csv",
  ".toml",
  ".ini",
  ".log",
]);
function clamp(value: unknown, min: number, max: number, fallback: number) {
  const n = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
export function normalizeIgnorePrefix(value: string) {
  const cleaned = value
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  try {
    return normalizeSyncPath(cleaned).foldPath;
  } catch {
    return "";
  }
}
export function normalizeIgnoreSuffix(value: string) {
  return value.trim().replace(/\\/g, "/").normalize("NFC").toLowerCase();
}
export function normalizeIgnoreList(
  values: string[] | undefined,
  normalize: (value: string) => string
) {
  return [...new Set((values ?? []).map(normalize).filter((item) => !!item))];
}
export function createScopePolicy(settings: ScopeSettings = {}) {
  const allowedPaths = new Set(
    normalizeIgnoreList(settings.allowPaths, normalizeIgnorePrefix)
  );
  const configDir =
    (settings.configDir ?? ".obsidian")
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .normalize("NFC")
      .toLowerCase() || ".obsidian";
  const prefixes = normalizeIgnoreList(
    settings.ignorePrefixes,
    normalizeIgnorePrefix
  );
  const suffixes = normalizeIgnoreList(
    settings.ignoreSuffixes,
    normalizeIgnoreSuffix
  );
  const maxFileSizeMb = clamp(
    settings.maxFileSizeMb,
    1,
    4096,
    defaults.maxFileSizeMb
  );
  const mobileMaxTextKb = clamp(
    settings.mobileMaxTextKb,
    16,
    10240,
    defaults.mobileMaxTextKb
  );
  const mobileMaxAttachmentMb = clamp(
    settings.mobileMaxAttachmentMb,
    1,
    2048,
    defaults.mobileMaxAttachmentMb
  );
  function fold(input: string) {
    try {
      return normalizeSyncPath(input).foldPath;
    } catch {
      return "";
    }
  }
  function ignored(input: string, protectedOnly = false) {
    const foldPath = fold(input);
    if (!foldPath) return true;
    const segments = foldPath.split("/");
    const base = segments[segments.length - 1];
    if (
      fixedNames.has(base) ||
      base.startsWith("~$") ||
      base.endsWith(".tmp") ||
      base.endsWith(".__wugan_case_tmp__")
    )
      return true;
    const top = segments[0];
    if (top === ".git" || top === ".trash") return true;
    for (let i = 0; i + 1 < segments.length; i++)
      if (segments[i] === "plugins" && segments[i + 1] === "wugan-sync")
        return true;
    if (top.startsWith(".obsidian") && top !== configDir) return true;
    if (
      configDir &&
      (foldPath === configDir || foldPath.startsWith(`${configDir}/`))
    ) {
      const rel = foldPath.slice(configDir.length + 1);
      if (!rel) return true;
      if (!rel.includes("/") && /^workspace.*\.json$/.test(rel)) return true;
      if (!settings.syncObsidianConfig) return true;
      const allowed =
        obsidianFiles.has(rel) ||
        rel.startsWith("snippets/") ||
        rel.startsWith("themes/");
      if (!allowed) return true;
    }
    if (protectedOnly || allowedPaths.has(foldPath)) return false;
    if (
      prefixes.some(
        (prefix) => foldPath === prefix || foldPath.startsWith(`${prefix}/`)
      )
    )
      return true;
    if (suffixes.some((suffix) => foldPath.endsWith(suffix))) return true;
    return false;
  }
  function effectiveLimit(path: string) {
    const mb = 1024 * 1024;
    if (!settings.mobile) return maxFileSizeMb * mb;
    const foldPath = fold(path);
    const slash = foldPath.lastIndexOf("/");
    const dot = foldPath.lastIndexOf(".");
    const ext = dot > slash + 1 ? foldPath.slice(dot) : "";
    return textExtensions.has(ext)
      ? mobileMaxTextKb * 1024
      : mobileMaxAttachmentMb * mb;
  }
  function exceedsLimit(size: number, path = "") {
    return size > effectiveLimit(path);
  }
  function rule(path: string) {
    if (ignored(path, true)) return "系统保护或未开放的配置文件";
    const key = fold(path);
    if (allowedPaths.has(key)) return;
    const prefix = prefixes.find((p) => p === key || key.startsWith(`${p}/`));
    if (prefix) return `忽略路径 · ${prefix}`;
    const suffix = suffixes.find((s) => key.endsWith(s));
    if (suffix) return `忽略后缀 · ${suffix}`;
  }
  return {
    ignored: (path: string) => ignored(path),
    protectedPath: (path: string) => ignored(path, true),
    rule,
    effectiveLimit,
    exceedsLimit,
  };
}
