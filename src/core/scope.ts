import { normalizeSyncPath } from "./path";

export const configGroups = [
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "core-plugins.json",
  "community-plugins.json",
  "snippets",
  "themes",
  "plugins",
] as const;
export type ConfigGroup = (typeof configGroups)[number];
export type PlatformLists<T> = { desktop: T[]; mobile: T[] };

const PLATFORM_DIR = ".platform";
const CANONICAL_CONFIG_DIR = ".obsidian";
const PLATFORM_SPLIT_FILES = new Set(["community-plugins.json"]);
const LEGACY_FOREIGN_CONFIG_RE =
  /^\.[^/]+\/\.platform\/(desktop|mobile)\/(app\.json|appearance\.json|hotkeys\.json|core-plugins\.json|core-plugins-migration\.json|community-plugins\.json|graph\.json|types\.json|bookmarks\.json|themes\/.+|snippets\/.+|plugins\/[^/]+\/(manifest\.json|main\.js|styles\.css|data\.json))$/;
const LEGACY_CUSTOM_SHARED_CONFIG_RE =
  /^\.custom\/(app\.json|appearance\.json|hotkeys\.json|core-plugins\.json|community-plugins\.json|snippets\/.+|themes\/.+|plugins\/.+)$/;
export function isLegacyForeignConfigPath(path: string) {
  const foldPath = path.toLowerCase();
  return (
    LEGACY_FOREIGN_CONFIG_RE.test(foldPath) ||
    LEGACY_CUSTOM_SHARED_CONFIG_RE.test(foldPath)
  );
}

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

export type ConfigSelection = {
  configGroups: PlatformLists<ConfigGroup>;
  pluginIds: PlatformLists<string>;
};

export type ConfigScopeConsent = {
  platform: "desktop" | "mobile";
  desktop: { configGroups: ConfigGroup[]; pluginIds: string[] };
  mobile: { configGroups: ConfigGroup[]; pluginIds: string[] };
};

export function cloneConfigSelection(
  selection: ConfigSelection
): ConfigSelection {
  return {
    configGroups: {
      desktop: [...selection.configGroups.desktop],
      mobile: [...selection.configGroups.mobile],
    },
    pluginIds: {
      desktop: [...selection.pluginIds.desktop],
      mobile: [...selection.pluginIds.mobile],
    },
  };
}

export function freezeConfigSelection(
  selection: ConfigSelection
): ConfigSelection {
  return Object.freeze({
    configGroups: Object.freeze({
      desktop: Object.freeze([
        ...selection.configGroups.desktop,
      ]) as ConfigGroup[],
      mobile: Object.freeze([
        ...selection.configGroups.mobile,
      ]) as ConfigGroup[],
    }),
    pluginIds: Object.freeze({
      desktop: Object.freeze([...selection.pluginIds.desktop]) as string[],
      mobile: Object.freeze([...selection.pluginIds.mobile]) as string[],
    }),
  });
}

function normalizeConsentGroups(values: unknown): ConfigGroup[] | null {
  if (!Array.isArray(values)) return null;
  const set = new Set<ConfigGroup>();
  for (const v of values) {
    if (
      typeof v !== "string" ||
      !(configGroups as readonly string[]).includes(v)
    )
      return null;
    set.add(v as ConfigGroup);
  }
  return configGroups.filter((key) => set.has(key));
}

function normalizeConsentPlugins(values: unknown): string[] | null {
  if (!Array.isArray(values)) return null;
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string" || !validPluginId(v)) return null;
    out.push(v.toLowerCase());
  }
  return [...new Set(out)].sort();
}

export function parseConfigScopeConsent(
  raw: unknown
): ConfigScopeConsent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.platform !== "desktop" && rec.platform !== "mobile") return undefined;
  const parseSide = (side: unknown) => {
    if (!side || typeof side !== "object" || Array.isArray(side)) return null;
    const s = side as Record<string, unknown>;
    const groups = normalizeConsentGroups(s.configGroups);
    const plugins = normalizeConsentPlugins(s.pluginIds);
    if (!groups || !plugins) return null;
    return { configGroups: groups, pluginIds: plugins };
  };
  const desktop = parseSide(rec.desktop);
  const mobile = parseSide(rec.mobile);
  if (!desktop || !mobile) return undefined;
  return { platform: rec.platform, desktop, mobile };
}

export function buildConfigScopeConsent(
  selection: ConfigSelection,
  platform: "desktop" | "mobile"
): ConfigScopeConsent {
  const normalized = configSelection(selection);
  return {
    platform,
    desktop: {
      configGroups: [...normalized.configGroups.desktop],
      pluginIds: [...normalized.pluginIds.desktop],
    },
    mobile: {
      configGroups: [...normalized.configGroups.mobile],
      pluginIds: [...normalized.pluginIds.mobile],
    },
  };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function isConfigScopeConfirmed(
  settings: ScopeSettings & { configScopeConsent?: ConfigScopeConsent },
  platform: "desktop" | "mobile"
): boolean {
  const consent = parseConfigScopeConsent(settings.configScopeConsent);
  if (!consent || consent.platform !== platform) return false;
  const current = configSelection(settings);
  return (
    sameStringArray(
      consent.desktop.configGroups,
      current.configGroups.desktop
    ) &&
    sameStringArray(consent.desktop.pluginIds, current.pluginIds.desktop) &&
    sameStringArray(consent.mobile.configGroups, current.configGroups.mobile) &&
    sameStringArray(consent.mobile.pluginIds, current.pluginIds.mobile)
  );
}

// 3. 判定目标设置相对当前本地设置是否开启或扩大了 .obsidian 配置/插件同步范围
export function configScopeExpanded(
  base: ScopeSettings,
  next: ScopeSettings,
  platform: "desktop" | "mobile"
): boolean {
  if (next.syncObsidianConfig === false) return false;
  if (base.syncObsidianConfig === false) return true;
  const prevSel = configSelection(base);
  const nextSel = configSelection(next);
  const prevGroups = new Set(prevSel.configGroups[platform]);
  for (const g of nextSel.configGroups[platform]) {
    if (!prevGroups.has(g)) return true;
  }
  if (!prevGroups.has("plugins")) {
    const prevPlugins = new Set(prevSel.pluginIds[platform]);
    for (const id of nextSel.pluginIds[platform]) {
      if (!prevPlugins.has(id)) return true;
    }
  }
  return false;
}

export function requiresConfigScopeConfirmation(
  base: ScopeSettings & { configScopeConsent?: ConfigScopeConsent },
  next: ScopeSettings & { configScopeConsent?: ConfigScopeConsent },
  platform: "desktop" | "mobile",
  options?: { imported?: boolean }
): boolean {
  if (next.syncObsidianConfig === false) return false;
  const enablingFromDisabled = base.syncObsidianConfig === false;
  const expandedByImport =
    options?.imported === true && configScopeExpanded(base, next, platform);
  if (!enablingFromDisabled && !expandedByImport) return false;
  return !isConfigScopeConfirmed(next, platform);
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
  const localConfigDir =
    (settings.configDir ?? CANONICAL_CONFIG_DIR)
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .normalize("NFC") || CANONICAL_CONFIG_DIR;
  const configDir = localConfigDir.toLowerCase();
  const configDirParts = configDir.split("/");
  const selection = configSelection(settings);
  const platform = settings.mobile ? "mobile" : "desktop";
  const syncConfig = settings.syncObsidianConfig !== false;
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
  function isPlatformSplitRel(relFold: string[]) {
    if (!relFold.length) return false;
    return (
      (relFold.length === 1 && PLATFORM_SPLIT_FILES.has(relFold[0])) ||
      relFold[0] === "plugins"
    );
  }
  function toSyncPath(input: string) {
    try {
      const normalized = normalizeSyncPath(input);
      const origParts = normalized.path.split("/");
      const foldParts = normalized.foldPath.split("/");
      if (foldParts[0] === CANONICAL_CONFIG_DIR) {
        const relOrig = origParts.slice(1);
        const relFold = foldParts.slice(1);
        if (!relOrig.length || relFold[0] === PLATFORM_DIR)
          return normalized.path;
        if (isPlatformSplitRel(relFold))
          return `${CANONICAL_CONFIG_DIR}/${PLATFORM_DIR}/${platform}/${relOrig.join("/")}`;
        return normalized.path;
      }
      if (
        foldParts.length > configDirParts.length &&
        configDirParts.every((part, idx) => foldParts[idx] === part)
      ) {
        const relOrig = origParts.slice(configDirParts.length);
        const relFold = foldParts.slice(configDirParts.length);
        if (relFold[0] === PLATFORM_DIR)
          return `${CANONICAL_CONFIG_DIR}/${relOrig.join("/")}`;
        if (isPlatformSplitRel(relFold))
          return `${CANONICAL_CONFIG_DIR}/${PLATFORM_DIR}/${platform}/${relOrig.join("/")}`;
        return `${CANONICAL_CONFIG_DIR}/${relOrig.join("/")}`;
      }
      return normalized.path;
    } catch {
      return input;
    }
  }
  function toLocalPath(input: string) {
    try {
      const normalized = normalizeSyncPath(input);
      const origParts = normalized.path.split("/");
      const foldParts = normalized.foldPath.split("/");
      if (foldParts[0] !== CANONICAL_CONFIG_DIR) return normalized.path;
      const relOrig = origParts.slice(1);
      const relFold = foldParts.slice(1);
      if (!relOrig.length) return localConfigDir;
      if (relFold[0] === PLATFORM_DIR) {
        if (
          relFold.length >= 3 &&
          relFold[1] === platform &&
          isPlatformSplitRel(relFold.slice(2))
        )
          return [localConfigDir, ...relOrig.slice(2)].join("/");
        return normalized.path;
      }
      return [localConfigDir, ...relOrig].join("/");
    } catch {
      return input;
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
    if (top.startsWith(CANONICAL_CONFIG_DIR) && top !== CANONICAL_CONFIG_DIR)
      return true;
    if (
      top !== CANONICAL_CONFIG_DIR &&
      (LEGACY_FOREIGN_CONFIG_RE.test(foldPath) ||
        LEGACY_CUSTOM_SHARED_CONFIG_RE.test(foldPath))
    )
      return true;
    if (
      foldPath === CANONICAL_CONFIG_DIR ||
      foldPath.startsWith(`${CANONICAL_CONFIG_DIR}/`)
    ) {
      const rel = foldPath.slice(CANONICAL_CONFIG_DIR.length + 1);
      if (!rel) return true;
      if (!rel.includes("/") && /^workspace.*\.json$/.test(rel)) return true;
      const relParts = rel.split("/");
      // 1. Platform-split entries live under .platform/<desktop|mobile>/ so both platforms keep independent lists and plugin trees.
      if (relParts[0] === PLATFORM_DIR) {
        if (relParts.length < 3 || relParts[1] !== platform) return true;
        if (!syncConfig) return true;
        const inner = relParts.slice(2);
        if (inner.length === 1 && PLATFORM_SPLIT_FILES.has(inner[0])) {
          if (!groups.has(inner[0])) return true;
        } else if (inner[0] === "plugins") {
          if (inner.length < 3 || !validPluginId(inner[1])) return true;
          if (inner.slice(2).some((s) => s.startsWith("."))) return true;
          const allowed = groups.has("plugins")
            ? true
            : inner.length === 3 &&
              plugins.has(inner[1]) &&
              inner[2] === "data.json";
          if (!allowed) return true;
        } else return true;
      } else {
        // 2. Unsplit legacy community-plugins.json and plugins/ paths stay ignored so desktop and mobile never overwrite each other.
        if (isPlatformSplitRel(relParts)) return true;
        if (!syncConfig) return true;
        const allowed =
          (!rel.includes("/") && rel.endsWith(".json") && groups.has(rel)) ||
          (groups.has("snippets") && rel.startsWith("snippets/")) ||
          (groups.has("themes") && rel.startsWith("themes/"));
        if (!allowed) return true;
      }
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
    toSyncPath,
    toLocalPath,
    mayDescend(dir: string) {
      const syncDir = toSyncPath(dir);
      const path = fold(syncDir);
      const pluginRoot = `${CANONICAL_CONFIG_DIR}/${PLATFORM_DIR}/${platform}/plugins`;
      if (path === pluginRoot)
        return syncConfig && (groups.has("plugins") || plugins.size > 0);
      if (path.startsWith(`${pluginRoot}/`)) {
        const inner = path.slice(pluginRoot.length + 1).split("/");
        if (!validPluginId(inner[0])) return false;
        if (inner.slice(1).some((s) => s.startsWith("."))) return false;
        if (groups.has("plugins")) return syncConfig;
        return syncConfig && inner.length === 1 && plugins.has(inner[0]);
      }
      return !ignored(`${path}/data.json`, true);
    },
    protectedPath: (path: string) => ignored(path, true),
    rule,
    effectiveLimit,
    exceedsLimit,
    exceedsDesktopLimit,
  };
}
