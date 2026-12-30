import type { RemoteStore } from "../remote/store";

const vaultMeta = "wugan/vault.json";
export type TargetState = "empty" | "existing" | "unrelated";
export async function inspectTarget(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<TargetState> {
  const objects = await remote.list("wugan/", { signal, maxKeys: 1 });
  if (!objects.length) return "empty";
  if (objects.some((object) => object.key === vaultMeta)) return "existing";
  return (await remote.head(vaultMeta, signal)) ? "existing" : "unrelated";
}
