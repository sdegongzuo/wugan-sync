import type { RemoteStore } from "../remote/store";

const vaultMeta = "wugan/vault.json";
export type TargetState = "empty" | "existing" | "unrelated";
export async function inspectTarget(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<TargetState> {
  const objects = await remote.list("wugan/", { signal });
  if (objects.some((o) => o.key === vaultMeta)) return "existing";
  return objects.length ? "unrelated" : "empty";
}
