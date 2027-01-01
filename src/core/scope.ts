import { normalizeSyncPath } from "./path";

export const configGroups = [
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "core-plugins.json",
  "community-plugins.json",
  "snippets",
  "themes",
] as const;
export type ConfigGroup = (typeof configGroups)[number];
export type PlatformLists<T> = { desktop: T[]; mobile: T[] };

export function validPluginId(id: string) {
  if (
    typeof id !== "string" ||
    !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(id) ||
    id.toLowerCase() === "wugan-sync"
  )
    return false;
  try {
    return normalizeSyncPath(id).path === id;
  } catch {
    return false;
  }
}

export function configSelection(settings: ScopeSettings) {
  function groups(values?: ConfigGroup[]) {
    return configGroups.filter(
      (key) =>
        values === undefined || (Array.isArray(values) && values.includes(key))
    );
  }
  function plugins(values?: string[]) {
    return Array.isArray(values)
      ? [
          ...new Set(
            values.filter(validPluginId).map((id) => id.toLowerCase())
          ),
        ].sort()
      : [];
  }
  return {
    configGroups: {
      desktop: groups(settings.configGroups?.desktop),
      mobile: groups(settings.configGroups?.mobile),
    },
    pluginIds: {
      desktop: plugins(settings.pluginIds?.desktop),
      mobile: plugins(settings.pluginIds?.mobile),
    },
  };
}

export type ScopeSettings = {
  configGroups?: PlatformLists<ConfigGroup>;
  pluginIds?: PlatformLists<string>;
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
  const selection = configSelection(settings);
  const platform = settings.mobile ? "mobile" : "desktop";
  const groups = new Set<string>(selection.configGroups[platform]);
  const plugins = new Set(selection.pluginIds[platform]);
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
        (!rel.includes("/") && rel.endsWith(".json") && groups.has(rel)) ||
        (groups.has("snippets") && rel.startsWith("snippets/")) ||
        (groups.has("themes") && rel.startsWith("themes/")) ||
        (segments.length === 4 &&
          segments[1] === "plugins" &&
          plugins.has(segments[2]) &&
          segments[3] === "data.json");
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
  function exceedsDesktopLimit(size: number) {
    return size > maxFileSizeMb * 1024 * 1024;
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
    mayDescend(dir: string) {
      const path = fold(dir);
      if (settings.syncObsidianConfig && path === `${configDir}/plugins`)
        return plugins.size > 0;
      return !ignored(`${path}/data.json`, true);
    },
    protectedPath: (path: string) => ignored(path, true),
    rule,
    effectiveLimit,
    exceedsLimit,
    exceedsDesktopLimit,
  };
}
