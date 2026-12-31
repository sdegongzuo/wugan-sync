import { normalizeSyncPath } from "../src/core/path";
import type { Bytes } from "../src/crypto/bytes";
import { unlock } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import type { RemoteStore } from "../src/remote/store";
import { SyncEngine } from "../src/sync/engine";
import { listHeadRefs } from "../src/sync/head-store";
import { readEffectiveVaultMeta } from "../src/sync/vault";

export function exportPath(path: string) {
  if (
    normalizeSyncPath(path).path !== path ||
    path
      .split("/")
      .some(
        (p) =>
          /[<>:"|?*]|[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])($|\.)/i.test(p)
      ) ||
    /^\.obsidian(\/|$)/i.test(path)
  )
    throw new Error("Unsafe export path");
  return path;
}
export async function restoreFiles(
  source: Pick<RemoteStore, "get" | "list" | "head"> &
    Partial<Pick<RemoteStore, "getRange" | "supportsAppendObject">>,
  password: string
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
  const { meta } = await readEffectiveVaultMeta(remote);
  const keys = await unlock(meta, password);
  const id = crypto.randomUUID();
  const state = await StateStore.open(id);
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  const generation = async () =>
    JSON.stringify(
      (await listHeadRefs({ remote, state }, { legacy: "when-empty" }))
        .map((ref) => [ref.key, ref.etag, ref.size])
        .sort()
    );
  try {
    const start = await generation();
    const engine = await SyncEngine.open(
      remote,
      state,
      { keys, vaultId: meta.vaultId },
      {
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
      }
    );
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
