import { normalizeSyncPath } from "../src/core/path";
import { isLegacyForeignConfigPath } from "../src/core/scope";
import type { Bytes } from "../src/crypto/bytes";
import { sha256 } from "../src/crypto/bytes";
import { unlock } from "../src/crypto/keys";
import { parseSecretKey } from "../src/crypto/secret-key";
import { type ScopeSkipped, StateStore } from "../src/local/state-store";
import type { RemoteStore } from "../src/remote/store";
import { isAdmissionActive, readAdmission } from "../src/sync/admission-io";
import { SyncEngine } from "../src/sync/engine";
import { listHeadRefs } from "../src/sync/head-store";
import type { VaultSession } from "../src/sync/vault";
import { readEffectiveVaultMeta } from "../src/sync/vault";
import {
  authenticateEpoch,
  readAdmissionBoundEffectiveV2,
} from "../src/sync/vault-v2";

export const DEFAULT_EXPORT_CONFIG_DIR = "_obsidian_config";

export interface ExportSink {
  write(path: string, data: Bytes, mtimeMs: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  read?(path: string): Promise<{ data: Bytes; mtimeMs: number } | null>;
}

export interface ExportOptions {
  secretKeyText?: string;
  recoveryCard?: string;
  includeConfig?: boolean;
  configDir?: string;
}

export interface ExportSummary {
  exportedCount: number;
  exportedConfigCount: number;
  skippedConfigCount: number;
  skippedConfigPaths: string[];
}

export function isObsidianConfigPath(path: string): boolean {
  return /^\.obsidian(\/|$)/i.test(path);
}

function assertSafeSegments(path: string) {
  if (
    normalizeSyncPath(path).path !== path ||
    path
      .split("/")
      .some(
        (p) =>
          !p ||
          /[<>:"|?*]|[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])($|\.)/i.test(p)
      )
  )
    throw new Error("Unsafe export path");
}

export function exportPath(path: string) {
  assertSafeSegments(path);
  if (isObsidianConfigPath(path)) throw new Error("Unsafe export path");
  return path;
}

export function exportConfigDir(dir = DEFAULT_EXPORT_CONFIG_DIR): string {
  assertSafeSegments(dir);
  if (dir.includes("/") || isObsidianConfigPath(dir))
    throw new Error("Unsafe export config dir");
  return dir;
}

export function exportConfigPath(
  path: string,
  configDir = DEFAULT_EXPORT_CONFIG_DIR
) {
  assertSafeSegments(path);
  const root = exportConfigDir(configDir);
  const match = /^\.obsidian\/(.+)$/i.exec(path);
  if (!match) throw new Error("Unsafe export path");
  return exportPath(`${root}/${match[1]}`);
}

export async function exportToSink(
  source: Pick<RemoteStore, "get" | "list" | "head"> &
    Partial<Pick<RemoteStore, "getRange" | "supportsAppendObject">>,
  password: string,
  sink: ExportSink,
  options?: ExportOptions
): Promise<ExportSummary> {
  const deny = async () => {
    throw new Error("Read-only export");
  };
  const remote: RemoteStore = {
    list: source.list.bind(source),
    get: source.get.bind(source),
    head: source.head.bind(source),
    ...(source.getRange ? { getRange: source.getRange.bind(source) } : {}),
    ...(source.supportsAppendObject ? { supportsAppendObject: true } : {}),
    put: deny,
    delete: deny,
  };
  const includeConfig = options?.includeConfig === true;
  const configDir = exportConfigDir(options?.configDir);
  const id = crypto.randomUUID();
  const state = await StateStore.open(id);
  let session: VaultSession;
  const isV2 = (await remote.head("wugan/vault-v2.json")) !== null;
  if (isV2) {
    if (await remote.head("wugan/vault.json"))
      throw new Error("远端 v1 与 v2 创世文件共存，拒绝导出");
    const st = await readAdmissionBoundEffectiveV2({ remote, state });
    if (!st) throw new Error("远端缺少 v2 创世对象");
    const skText = options?.secretKeyText?.trim();
    if (!skText && !options?.recoveryCard)
      throw new Error("导出 2SKD 仓库必须提供 Secret Key 或恢复卡");
    const sk = skText ? await parseSecretKey(skText) : undefined;
    const out = await authenticateEpoch({
      remote,
      state,
      st,
      usage: "export",
      password,
      ...(sk ? { secretKeyRaw: sk.raw } : {}),
      ...(options?.recoveryCard ? { card: options.recoveryCard } : {}),
    });
    session = out.session;
  } else {
    const { meta } = await readEffectiveVaultMeta(remote);
    const keys = await unlock(meta, password);
    session = { keys, vaultId: meta.vaultId, protocolVersion: 1 };
  }
  const mapPath = (path: string) => {
    if (isObsidianConfigPath(path)) {
      if (!includeConfig) throw new Error("Unsafe export path");
      return { mapped: exportConfigPath(path, configDir), isConfig: true };
    }
    const mapped = exportPath(path);
    if (
      includeConfig &&
      mapped.toLowerCase().startsWith(`${configDir.toLowerCase()}/`)
    )
      throw new Error(`Export config directory collision: ${mapped}`);
    return { mapped, isConfig: false };
  };
  const generation = async () => {
    let wrapPart: unknown = null;
    if (isV2) {
      const w = await readAdmissionBoundEffectiveV2({ remote, state });
      if (!w) throw new Error("导出时缺少有效 v2 密钥状态");
      if (
        (w.epoch ?? 1) !== (session.epoch ?? 1) ||
        w.epochId !== session.epochId ||
        (session.epochId !== undefined &&
          w.rootRecordSha256 !== session.rootRecordSha256)
      )
        throw new Error("导出期间当前有效密钥纪元/root 已切换，请稍后重新导出");
      const rawLog = w.rawWrapLogBytes;
      wrapPart = {
        epoch: w.epoch ?? 1,
        epochId: w.epochId ?? null,
        rootRecordSha256: w.rootRecordSha256 ?? null,
        position: rawLog ? rawLog.byteLength : w.position,
        logSha256: rawLog ? await sha256(rawLog) : null,
      };
    }
    if (await isAdmissionActive({ remote, state, session })) {
      const adm = await readAdmission(
        { remote, state, session },
        { full: true }
      );
      return JSON.stringify({
        wrap: wrapPart,
        admission: {
          epoch: adm.state.epoch,
          epochId: adm.state.epochId ?? null,
          status: adm.state.status,
          lastOffset: adm.state.lastOffset,
          lastLineSha256: adm.state.lastLineSha256,
          admittedSeq: adm.state.admittedSeq,
        },
      });
    }
    return JSON.stringify({
      wrap: wrapPart,
      heads: (
        await listHeadRefs(
          {
            remote,
            state,
            ...(session.epochId ? { epochId: session.epochId } : {}),
          },
          { legacy: "missing" }
        )
      )
        .map((ref) => [ref.key, ref.etag, ref.size])
        .sort(),
    });
  };
  const liveFiles = new Set<string>();
  const liveConfigs = new Set<string>();
  const ignored = (path: string) =>
    isLegacyForeignConfigPath(path) ||
    (!includeConfig && isObsidianConfigPath(path));
  try {
    const start = await generation();
    const engine = await SyncEngine.open(remote, state, session, {
      ignored,
      async read(path) {
        if (!sink.read || ignored(path)) return null;
        const mapped = mapPath(path).mapped;
        if (!liveFiles.has(mapped)) return null;
        return sink.read(mapped);
      },
      async apply(op, data) {
        if (op.kind === "rename") {
          const from = mapPath(op.from);
          const to = mapPath(op.to);
          if (!liveFiles.has(from.mapped) || liveFiles.has(to.mapped))
            throw new Error("Invalid export rename");
          await sink.rename(from.mapped, to.mapped);
          liveFiles.delete(from.mapped);
          liveConfigs.delete(from.mapped);
          liveFiles.add(to.mapped);
          if (to.isConfig) liveConfigs.add(to.mapped);
        } else if (op.kind === "delete") {
          const target = mapPath(op.path);
          if (liveFiles.has(target.mapped)) {
            await sink.remove(target.mapped);
            liveFiles.delete(target.mapped);
            liveConfigs.delete(target.mapped);
          }
        } else {
          if (!data) throw new Error("Missing content");
          const target = mapPath(op.path);
          await sink.write(target.mapped, data, op.mtimeMs);
          liveFiles.add(target.mapped);
          if (target.isConfig) liveConfigs.add(target.mapped);
          else liveConfigs.delete(target.mapped);
        }
      },
    });
    engine.writeBlockedReason = "只读导出";
    await engine.pull(undefined, { readOnlyRootLoad: true });
    if (start !== (await generation()))
      throw new Error("远端同步中，请稍后重新导出");
    const skippedMeta =
      (await state.getMeta<ScopeSkipped>("scopeSkipped")) ?? {};
    const skippedConfigPaths = Object.entries(skippedMeta)
      .filter(
        ([path, entry]) =>
          (isObsidianConfigPath(path) || isLegacyForeignConfigPath(path)) &&
          entry.kind !== "delete" &&
          entry.kind !== "rename-source"
      )
      .map(([path]) => path)
      .sort();
    return {
      exportedCount: liveFiles.size,
      exportedConfigCount: liveConfigs.size,
      skippedConfigCount: skippedConfigPaths.length,
      skippedConfigPaths,
    };
  } finally {
    state.close();
    indexedDB.deleteDatabase(`wugan-sync-${id}`);
  }
}

export async function restoreFiles(
  source: Pick<RemoteStore, "get" | "list" | "head"> &
    Partial<Pick<RemoteStore, "getRange" | "supportsAppendObject">>,
  password: string,
  options?: ExportOptions
) {
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  await exportToSink(
    source,
    password,
    {
      async read(path) {
        return files.get(path) ?? null;
      },
      async write(path, data, mtimeMs) {
        files.set(path, { data, mtimeMs });
      },
      async rename(from, to) {
        const file = files.get(from);
        if (!file || files.has(to)) throw new Error("Invalid export rename");
        files.set(to, file);
        files.delete(from);
      },
      async remove(path) {
        files.delete(path);
      },
    },
    options
  );
  return files;
}
