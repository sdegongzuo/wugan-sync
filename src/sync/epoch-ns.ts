const SAFE_NS = /^[a-zA-Z0-9_-]{1,128}$/;

function checkEpochId(epochId?: string): string | undefined {
  if (epochId === undefined) return undefined;
  if (!SAFE_NS.test(epochId) || epochId in Object.prototype)
    throw new Error("Invalid epochId");
  return epochId;
}

export function nsRoot(epochId?: string): string {
  const id = checkEpochId(epochId);
  return id ? `wugan/e/${id}/` : "wugan/";
}

export const blobRootFor = (epochId?: string) => `${nsRoot(epochId)}blobs/`;
export const blobKeyFor = (hash: string, epochId?: string) =>
  `${blobRootFor(epochId)}${hash}`;

export const headsRootFor = (epochId?: string) => `${nsRoot(epochId)}heads/`;
export const headKeyFor = (id: string, epochId?: string) =>
  `${headsRootFor(epochId)}${id}.json`;

export const commitsRootFor = (epochId?: string) =>
  `${nsRoot(epochId)}commits/`;
export const commitsDirFor = (id: string, epochId?: string) =>
  `${commitsRootFor(epochId)}${id}/`;
export function commitKeyFor(id: string, seq: number, epochId?: string) {
  if (!Number.isSafeInteger(seq) || seq < 0 || seq > 999999999999)
    throw new RangeError("Sequence exhausted");
  return `${commitsDirFor(id, epochId)}${String(seq).padStart(12, "0")}.json.gz.enc`;
}

export const headLogsRootFor = (epochId?: string) =>
  `${nsRoot(epochId)}heads-log/`;
export function headLogKeyFor(deviceId: string, gen: number, epochId?: string) {
  if (!Number.isSafeInteger(gen) || gen < 1 || gen > 999999)
    throw new RangeError("Invalid head log generation");
  return `${headLogsRootFor(epochId)}${deviceId}.${String(gen).padStart(6, "0")}.ndjson`;
}

export const snapshotsRootFor = (epochId?: string) =>
  `${nsRoot(epochId)}snapshots/`;

export const devicesRootFor = (epochId?: string) =>
  `${nsRoot(epochId)}devices/`;
export const retiredRootFor = (epochId?: string) =>
  `${nsRoot(epochId)}retired/`;
export const gcStateKeyFor = (epochId?: string) =>
  `${nsRoot(epochId)}gc/state.json.gz.enc`;
export const gcArchivesRootFor = (epochId?: string) =>
  `${nsRoot(epochId)}gc/archives/`;
export const deviceProfileKeyFor = (id: string, epochId?: string) =>
  `${devicesRootFor(epochId)}${id}.json.gz.enc`;
export const retiredKeyFor = (id: string, epochId?: string) =>
  `${retiredRootFor(epochId)}${id}.json.gz.enc`;

export const admissionKeyFor = (epochId?: string) =>
  `${nsRoot(epochId)}admission.ndjson`;
export const ADMISSION_BOOTSTRAP_LOCK_KEY = "wugan/admission-bootstrap.lock";

export function rootRecordKeyFor(epochId: string): string {
  const id = checkEpochId(epochId);
  if (!id) throw new Error("root.json 需要非空 epochId");
  return `wugan/e/${id}/root.json`;
}

export function activationCandidateKeyFor(
  epochId: string,
  rotationId: string,
  revision: number,
  lineSha256: string
): string {
  const id = checkEpochId(epochId);
  if (
    !id ||
    !SAFE_NS.test(rotationId) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new Error("Invalid activation candidate identity");
  if (!/^[a-f0-9]{64}$/.test(lineSha256)) throw new Error("Invalid line hash");
  return `wugan/e/${id}/activation/${rotationId}-r${revision}-${lineSha256}.ndjson`;
}
