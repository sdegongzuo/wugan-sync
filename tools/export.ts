import { normalizeSyncPath } from "../src/core/path";
import type { Bytes } from "../src/crypto/bytes";
import { unlock } from "../src/crypto/keys";
import { parseSecretKey } from "../src/crypto/secret-key";
import { StateStore } from "../src/local/state-store";
import type { RemoteStore } from "../src/remote/store";
import { SyncEngine } from "../src/sync/engine";
import { listHeadRefs } from "../src/sync/head-store";
import type { VaultSession } from "../src/sync/vault";
import { readEffectiveVaultMeta } from "../src/sync/vault";
import { authenticateEpoch, readEffectiveV2 } from "../src/sync/vault-v2";

export function exportPath(path: string) {
  if (
    normalizeSyncPath(path).path !== path ||
    path
      .split("/")
      .some(
        (p) =>
          /[<>:"|?*]|[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])($|\/)/i.test(p)
      ) ||
    /^\.obsidian(\/|$)/i.test(path)
  )
    throw new Error("Unsafe export path");
  return path;
}
export async function restoreFiles(
  source: Pick<RemoteStore, "get" | "list" | "head"> &
    Partial<Pick<RemoteStore, "getRange" | "supportsAppendObject">>,
  password: string,
  options?: { secretKeyText?: string; recoveryCard?: string }
) {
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
  const id = crypto.randomUUID();
  const state = await StateStore.open(id);
  let session: VaultSession;
  const isV2 = (await remote.head("wugan/vault-v2.json")) !== null;
  if (isV2) {
    if (await remote.head("wugan/vault.json"))
      throw new Error("远端 v1 与 v2 创世文件共存，拒绝导出");
    const st = await readEffectiveV2(remote);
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
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  const generation = async () =>
    JSON.stringify(
      (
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
        .sort()
    );
  try {
    const start = await generation();
    const engine = await SyncEngine.open(remote, state, session, {
      async read(path) {
        return files.get(path) ?? null;
      },
      async apply(op, data) {
        if (op.kind === "rename") {
          const file = files.get(op.from);
          if (!file || files.has(op.to))
            throw new Error("Invalid export rename");
          files.set(exportPath(op.to), file);
          files.delete(op.from);
        } else if (op.kind === "delete") files.delete(op.path);
        else {
          if (!data) throw new Error("Missing content");
          files.set(exportPath(op.path), { data, mtimeMs: op.mtimeMs });
        }
      },
    });
    engine.writeBlockedReason = "只读导出";
    await engine.pull();
    if (start !== (await generation()))
      throw new Error("远端同步中，请稍后重新导出");
    return files;
  } finally {
    state.close();
    indexedDB.deleteDatabase(`wugan-sync-${id}`);
  }
}
