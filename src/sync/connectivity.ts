import type { RemoteStore } from "../remote/store";

const vaultMeta = "wugan/vault.json";
const vaultV2Genesis = "wugan/vault-v2.json";
export type TargetState = "empty" | "existing" | "unrelated";
export async function inspectTarget(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<TargetState> {
  const objects = await remote.list("wugan/", { signal, maxKeys: 1 });
  if (!objects.length) return "empty";
  if (
    objects.some(
      (object) => object.key === vaultMeta || object.key === vaultV2Genesis
    )
  )
    return "existing";
  if (await remote.head(vaultMeta, signal)) return "existing";
  return (await remote.head(vaultV2Genesis, signal)) ? "existing" : "unrelated";
}
