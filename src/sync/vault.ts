import { parse } from "valibot";
import { VaultMeta } from "../core/schema";
import { decode, utf8 } from "../crypto/bytes";
import { createVault, type Keys, unlock } from "../crypto/keys";
import { delay, RemoteError, type RemoteStore } from "../remote/store";
export type VaultSession = { vaultId: string; keys: Keys };
const path = "wugan/vault.json";
export async function connect(
  remote: RemoteStore,
  password: string,
  signal?: AbortSignal
): Promise<VaultSession> {
  const read = async () => {
    const obj = await remote.get(path, { signal });
    return (
      obj && parse(VaultMeta, JSON.parse(decode(new Uint8Array(obj.body))))
    );
  };
  const use = async (meta: VaultMeta) => ({
    vaultId: meta.vaultId,
    keys: await unlock(meta, password),
  });
  const existing = await read();
  if (existing) return use(existing);
  if ((await remote.list("wugan/", { signal })).length) {
    const winner = await read();
    if (winner) return use(winner);
    throw new Error("Missing vault metadata in non-empty repository");
  }
  const { meta, keys } = await createVault(password);
  const write = (createOnly: boolean) =>
    remote.put(path, utf8(JSON.stringify(meta)).buffer, "application/json", {
      signal,
      createOnly,
    });
  try {
    await write(true);
  } catch (e) {
    if (!(e instanceof RemoteError)) throw e;
    if (
      e.status === 501 ||
      ["NotImplemented", "UnsupportedHeader", "NotSupported"].includes(e.code)
    ) {
      const winner = await read();
      if (winner) return use(winner);
      await write(false);
    } else if (e.status !== 409 && e.status !== 412) throw e;
  }
  await delay(500, signal);
  const actual = await read();
  if (!actual) throw new Error("Vault creation was not confirmed");
  return actual.vaultId === meta.vaultId &&
    actual.crypto?.wrappedMasterKey === meta.crypto?.wrappedMasterKey
    ? { vaultId: meta.vaultId, keys }
    : use(actual);
}
