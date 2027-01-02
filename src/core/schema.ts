import * as v from "valibot";
import {
  CommitBlameSchema,
  isValidBlamePayload,
  validateBlamePayload,
} from "./blame";
import { normalizeSyncPath } from "./path";
export const CHUNK_SIZE = 4 * 1024 * 1024;
const formatVersion = v.literal(1);
const id = v.pipe(
  v.string(),
  v.regex(/^[a-zA-Z0-9_-]{1,128}$/),
  v.check((s) => !(s in Object.prototype))
);
const int = (min = 0, max = Number.MAX_SAFE_INTEGER) =>
  v.pipe(v.number(), v.safeInteger(), v.minValue(min), v.maxValue(max));
const hash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const base64 = (size: number) =>
  v.pipe(
    v.string(),
    v.length(Math.ceil(size / 3) * 4),
    v.check((s) => {
      try {
        return atob(s).length === size && btoa(atob(s)) === s;
      } catch {
        return false;
      }
    })
  );
const path = v.pipe(
  v.string(),
  v.check((s) => {
    try {
      return normalizeSyncPath(s).path === s;
    } catch {
      return false;
    }
  })
);
export const VaultMeta = v.strictObject({
  formatVersion,
  vaultId: id,
  crypto: v.nullable(
    v.strictObject({
      algorithm: v.literal("AES-256-GCM"),
      kdf: v.literal("pbkdf2-sha256"),
      params: v.strictObject({ iterations: int(1, 0x7fffffff) }),
      salt: base64(16),
      wrappedMasterKey: base64(60),
      keyCheck: base64(46),
    })
  ),
});
export type VaultMeta = v.InferOutput<typeof VaultMeta>;
export const DeviceHead = v.pipe(
  v.strictObject({
    formatVersion,
    deviceId: id,
    latestSeq: int(),
    minRetainedSeq: int(1),
    updatedAtMs: int(),
    status: v.optional(v.picklist(["active", "retired"])),
  }),
  v.check((h) => h.minRetainedSeq <= h.latestSeq + 1)
);
export type DeviceHead = v.InferOutput<typeof DeviceHead>;
const opId = v.pipe(v.string(), v.minLength(8), v.maxLength(64));
export const OssHeadLogEntry = v.pipe(
  v.strictObject({
    v: v.literal(1),
    head: DeviceHead,
    kind: v.picklist(["publish", "heal", "migrate"]),
    opId,
    actorDeviceId: v.optional(id),
  }),
  v.check((e) => e.kind === "migrate" || e.actorDeviceId === undefined)
);
export type OssHeadLogEntry = v.InferOutput<typeof OssHeadLogEntry>;
export const OssVaultMetaLogEntry = v.strictObject({
  v: v.literal(1),
  keyVersion: int(2),
  meta: VaultMeta,
  opId,
  updatedAtMs: int(),
  updatedByDeviceId: id,
});
export type OssVaultMetaLogEntry = v.InferOutput<typeof OssVaultMetaLogEntry>;
export const BlobRef = v.pipe(
  v.variant("kind", [
    v.strictObject({
      kind: v.literal("single"),
      blobId: hash,
      plainSha256: hash,
      plainSize: int(0, CHUNK_SIZE),
      cipherSize: int(),
      epochId: v.optional(id),
    }),
    v.strictObject({
      kind: v.literal("chunked"),
      manifestBlobId: hash,
      plainSha256: hash,
      plainSize: int(CHUNK_SIZE + 1),
      chunkSize: v.literal(CHUNK_SIZE),
      chunkCount: int(2, 0xffffffff),
      epochId: v.optional(id),
    }),
  ]),
  v.check((b) =>
    b.kind === "single"
      ? b.cipherSize === b.plainSize + 34 || b.cipherSize === b.plainSize
      : b.chunkCount === Math.ceil(b.plainSize / CHUNK_SIZE)
  )
);
export type BlobRef = v.InferOutput<typeof BlobRef>;
const baseBlob = v.optional(BlobRef);
export const Op = v.variant("kind", [
  v.strictObject({
    kind: v.literal("put"),
    path,
    blob: BlobRef,
    mtimeMs: int(),
    baseBlob,
  }),
  v.strictObject({ kind: v.literal("delete"), path, baseBlob }),
  v.strictObject({ kind: v.literal("rename"), from: path, to: path, baseBlob }),
]);
export type Op = v.InferOutput<typeof Op>;
function putPathsOf(
  ops: readonly { kind: string; path?: string }[]
): Set<string> {
  const putPaths = new Set<string>();
  for (const op of ops) {
    if (op.kind === "put" && op.path !== undefined) putPaths.add(op.path);
  }
  return putPaths;
}
export const Commit = v.pipe(
  v.strictObject({
    formatVersion,
    vaultId: id,
    epochId: v.optional(id),
    deviceId: id,
    seq: int(1),
    seen: v.record(id, int()),
    createdAtMs: int(),
    ops: v.pipe(v.array(Op), v.maxLength(256)),
    blame: v.optional(CommitBlameSchema),
  }),
  v.check((c) => !c.blame || isValidBlamePayload(c.blame, putPathsOf(c.ops))),
  v.check(
    (c) => new TextEncoder().encode(JSON.stringify(c)).length <= 512 * 1024
  )
);
export type Commit = v.InferOutput<typeof Commit>;
// 1. Decouple optional Commit.blame validation on read so bad/oversized blame degrades safely without blocking body sync.
export function parseCommitWithGracefulBlame(raw: unknown): {
  commit: Commit;
  blameWarning?: string;
} {
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    "blame" in raw &&
    (raw as Record<string, unknown>).blame !== undefined
  ) {
    const { blame: rawBlame, ...rest } = raw as Record<string, unknown>;
    const commit = v.parse(Commit, rest);
    const checked = validateBlamePayload(rawBlame, putPathsOf(commit.ops));
    if (checked.blame) {
      return { commit: { ...commit, blame: checked.blame } };
    }
    return { commit, blameWarning: checked.warning };
  }
  return { commit: v.parse(Commit, raw) };
}
export const ChunkManifest = v.pipe(
  v.strictObject({
    formatVersion,
    plainSha256: hash,
    plainSize: int(CHUNK_SIZE + 1),
    chunks: v.array(
      v.strictObject({
        index: int(),
        blobId: hash,
        plainSize: int(1, CHUNK_SIZE),
        cipherSize: int(),
      })
    ),
  }),
  v.check(
    (m) =>
      m.chunks.length === Math.ceil(m.plainSize / CHUNK_SIZE) &&
      m.chunks.every(
        (c, i) =>
          c.index === i &&
          c.plainSize === Math.min(CHUNK_SIZE, m.plainSize - i * CHUNK_SIZE) &&
          c.cipherSize === c.plainSize + 34
      )
  )
);
export type ChunkManifest = v.InferOutput<typeof ChunkManifest>;
const draft = v.pipe(
  v.strictObject({
    path,
    plainSha256: hash,
    kind: v.picklist(["single", "chunked"]),
    fileSeedBase64: base64(16),
    targetBlobIds: v.array(hash),
    uploadedIndices: v.array(int()),
    mtimeMs: v.optional(int()),
    baseBlob,
  }),
  v.check(
    (b) =>
      (b.kind !== "single" || b.targetBlobIds.length <= 1) &&
      new Set(b.targetBlobIds).size === b.targetBlobIds.length &&
      new Set(b.uploadedIndices).size === b.uploadedIndices.length &&
      b.uploadedIndices.every((i) => i < b.targetBlobIds.length)
  )
);
export const OutboxEntry = v.pipe(
  v.strictObject({
    seq: int(1),
    state: v.picklist([
      "Preparing",
      "BlobsUploaded",
      "CommitUploaded",
      "HeadUploaded",
      "Ack",
    ]),
    commitBytesSha256: v.optional(hash),
    commitBytes: v.optional(v.instance(Uint8Array)),
    commitSent: v.optional(v.boolean()),
    blobs: v.array(draft),
    ops: v.optional(v.pipe(v.array(Op), v.maxLength(256))),
    createdAtMs: int(),
    gcEpoch: v.optional(int(0)),
    joinTxId: v.optional(id),
    source: v.optional(
      v.strictObject({
        vaultId: id,
        epoch: int(1),
        epochId: v.optional(id),
        deviceId: id,
      })
    ),
    fixedBase: v.optional(v.boolean()),
    fixedSeen: v.optional(v.record(v.string(), int(0))),
  }),
  v.check((e) => {
    if (e.state === "Preparing") return true;
    if (!e.commitBytesSha256) return false;
    return e.blobs.every((b) => {
      const complete =
        b.kind === "single"
          ? b.targetBlobIds.length === 1
          : b.targetBlobIds.length >= 3;
      return complete && b.uploadedIndices.length === b.targetBlobIds.length;
    });
  })
);
export type OutboxEntry = v.InferOutput<typeof OutboxEntry>;
export const DeviceProfile = v.strictObject({
  formatVersion,
  vaultId: id,
  deviceId: id,
  name: v.optional(v.pipe(v.string(), v.maxLength(64))),
  platform: v.optional(v.pipe(v.string(), v.maxLength(32))),
  lastSeenAtMs: v.optional(int()),
  updatedAtMs: int(),
});
export type DeviceProfile = v.InferOutput<typeof DeviceProfile>;
export const DeviceRetirement = v.strictObject({
  formatVersion,
  vaultId: id,
  deviceId: id,
  retiredAtMs: int(),
  retiredBy: id,
});
export type DeviceRetirement = v.InferOutput<typeof DeviceRetirement>;
export const GcState = v.strictObject({
  formatVersion,
  vaultId: id,
  epoch: int(),
  sweep: v.optional(
    v.strictObject({
      token: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
      owner: id,
      startedAtMs: int(),
      expiresAtMs: int(),
    })
  ),
});
export type GcState = v.InferOutput<typeof GcState>;
export const ConflictVersion = v.strictObject({
  blob: v.optional(BlobRef),
  inlineBase64: v.optional(v.string()),
  inlineBytesKey: v.optional(v.pipe(v.string(), v.minLength(1))),
  deviceId: id,
  seq: v.optional(int(1)),
  createdAtMs: int(),
  plainSha256: hash,
  plainSize: int(),
});
export type ConflictVersion = v.InferOutput<typeof ConflictVersion>;
export const ConflictEntry = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1)),
  path,
  kind: v.picklist(["edit", "rename-target", "rename-source"]),
  mode: v.picklist(["local-held", "converged"]),
  baseBlob,
  baseVersion: v.optional(ConflictVersion),
  baseUnavailable: v.optional(v.literal(true)),
  current: ConflictVersion,
  other: ConflictVersion,
  detectedAtMs: int(),
});
export type ConflictEntry = v.InferOutput<typeof ConflictEntry>;
