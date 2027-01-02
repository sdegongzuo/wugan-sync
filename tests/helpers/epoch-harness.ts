export {
  activateCutover,
  createE2PairSnapshot,
  memDisk,
  openFreshE2Device,
  ossRemote,
  prepareCutoverRoot,
  setupE1Vault,
  setVersioning,
  textBytes,
  type VersioningMode,
} from "../epoch-round2-helpers";

export type WriteCounter = { put: number; append: number; del: number };

export function trackWrites(remote: {
  put: (...args: never[]) => Promise<unknown>;
  appendObject?: (...args: never[]) => Promise<unknown>;
  delete: (...args: never[]) => Promise<unknown>;
}): WriteCounter {
  const counter: WriteCounter = { put: 0, append: 0, del: 0 };
  const origPut = remote.put.bind(remote) as (
    ...args: never[]
  ) => Promise<unknown>;
  const origAppend = remote.appendObject?.bind(remote) as
    | ((...args: never[]) => Promise<unknown>)
    | undefined;
  const origDel = remote.delete.bind(remote) as (
    ...args: never[]
  ) => Promise<unknown>;
  remote.put = (async (...args: never[]) => {
    counter.put += 1;
    return origPut(...args);
  }) as never;
  if (origAppend) {
    remote.appendObject = (async (...args: never[]) => {
      counter.append += 1;
      return origAppend(...args);
    }) as never;
  }
  remote.delete = (async (...args: never[]) => {
    counter.del += 1;
    return origDel(...args);
  }) as never;
  return counter;
}

export function trustedDisk(disk: unknown) {
  const d = disk as Record<string, unknown>;
  d.refreshHidden = async () => {};
  d.hiddenStatus = () => ({ trusted: true });
}
