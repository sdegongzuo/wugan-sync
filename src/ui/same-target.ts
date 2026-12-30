import type { Credentials, Settings } from "./settings";

export function sameTarget(
  current: Settings,
  next: Settings,
  currentCredentials: Credentials,
  nextCredentials: Credentials
) {
  return (
    current.provider === next.provider &&
    current.endpoint === next.endpoint &&
    current.bucket === next.bucket &&
    current.region === next.region &&
    current.root === next.root &&
    current.virtualHost === next.virtualHost &&
    currentCredentials.accessKeyId === nextCredentials.accessKeyId &&
    currentCredentials.secretAccessKey === nextCredentials.secretAccessKey
  );
}
