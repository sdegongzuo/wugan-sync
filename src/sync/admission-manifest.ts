import * as v from "valibot";
import { canonicalJson } from "../core/canonical";
import { type Bytes, concat, sha256, utf8 } from "../crypto/bytes";
import { checkAbort, RemoteError, type RemoteStore } from "../remote/store";
import {
  AdmissionCorruptError,
  type AdmissionRow,
  type ParsedAdmissionLine,
  parseAdmissionRow,
} from "./admission";

export const MANIFEST_PART_BYTES = 256 * 1024;
const MANIFEST_MAX_BYTES = 256 * 1024 * 1024;
const MANIFEST_ROOT = "wugan/admission-bootstrap-manifests/";

const manifestSchema = v.strictObject({
  version: v.literal(1),
  admits: v.array(
    v.strictObject({
      deviceId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
      seq: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
      commitKey: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
      commitSha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
    })
  ),
  baseFloors: v.optional(v.record(v.string(), v.number())),
});

type ManifestAdmit = v.InferOutput<typeof manifestSchema>["admits"][number];
export type InitialAdmitsManifestRef = {
  manifestSha256: string;
  manifestBytes: number;
  chunkCount: number;
  admitCount: number;
};

export function initialManifestPartKey(
  manifestSha256: string,
  index: number
): string {
  if (!/^[a-f0-9]{64}$/.test(manifestSha256))
    throw new Error("Invalid manifest sha256");
  return `${MANIFEST_ROOT}${manifestSha256}/${String(index).padStart(6, "0")}.bin`;
}

function toArrayBuffer(b: Bytes): ArrayBuffer {
  return b.slice().buffer as ArrayBuffer;
}

async function putImmutableManifestChunk(
  remote: RemoteStore,
  key: string,
  chunk: Bytes,
  expectedSha: string,
  signal?: AbortSignal
): Promise<void> {
  checkAbort(signal);
  const existing = await remote.get(key, { signal });
  if (existing) {
    const b = new Uint8Array(existing.body) as Bytes;
    if ((await sha256(b)) !== expectedSha)
      throw new AdmissionCorruptError(`初始化清单分片 ${key} 已存在但哈希不符`);
    return;
  }
  try {
    await remote.put(key, toArrayBuffer(chunk), "application/octet-stream", {
      createOnly: true,
      signal,
    });
  } catch (err) {
    if (
      !(
        err instanceof RemoteError &&
        (err.status === 409 || err.status === 412)
      )
    )
      throw err;
  }
  const back = await remote.get(key, { signal });
  if (
    !back ||
    (await sha256(new Uint8Array(back.body) as Bytes)) !== expectedSha
  )
    throw new AdmissionCorruptError(`初始化清单分片 ${key} 上传后回读哈希不符`);
}

export async function uploadInitialAdmitsManifest(
  remote: RemoteStore,
  admits: readonly ManifestAdmit[],
  signal?: AbortSignal,
  baseFloors?: Record<string, number>
): Promise<InitialAdmitsManifestRef> {
  const sortedFloors: Record<string, number> = {};
  for (const k of Object.keys(baseFloors ?? {}).sort())
    sortedFloors[k] = (baseFloors as Record<string, number>)[k];
  const raw = utf8(
    canonicalJson({
      version: 1,
      admits,
      ...(Object.keys(sortedFloors).length ? { baseFloors: sortedFloors } : {}),
    })
  ) as Bytes;
  if (raw.byteLength > MANIFEST_MAX_BYTES)
    throw new Error("bootstrap 初始清单超过 256 MiB 上限");
  const manifestSha256 = await sha256(raw);
  const chunkCount = Math.max(
    1,
    Math.ceil(raw.byteLength / MANIFEST_PART_BYTES)
  );
  for (let i = 0; i < chunkCount; i++) {
    checkAbort(signal);
    const chunk = raw.slice(
      i * MANIFEST_PART_BYTES,
      (i + 1) * MANIFEST_PART_BYTES
    );
    await putImmutableManifestChunk(
      remote,
      initialManifestPartKey(manifestSha256, i),
      chunk,
      await sha256(chunk),
      signal
    );
  }
  return {
    manifestSha256,
    manifestBytes: raw.byteLength,
    chunkCount,
    admitCount: admits.length,
  };
}

type LoadedManifest = {
  admits: ManifestAdmit[];
  baseFloors: Record<string, number>;
};
const manifestCache = new Map<string, LoadedManifest>();

async function loadManifestAdmits(
  remote: RemoteStore,
  ref: InitialAdmitsManifestRef,
  signal?: AbortSignal,
  opts: { bypassCache?: boolean } = {}
): Promise<LoadedManifest> {
  if (!opts.bypassCache && manifestCache.has(ref.manifestSha256))
    return manifestCache.get(ref.manifestSha256) as LoadedManifest;
  if (
    ref.manifestBytes <= 0 ||
    ref.manifestBytes > MANIFEST_MAX_BYTES ||
    ref.chunkCount !== Math.ceil(ref.manifestBytes / MANIFEST_PART_BYTES)
  )
    throw new AdmissionCorruptError("bootstrap 初始清单描述符尺寸非法");
  const parts: Bytes[] = [];
  for (let i = 0; i < ref.chunkCount; i++) {
    checkAbort(signal);
    const key = initialManifestPartKey(ref.manifestSha256, i);
    const obj = await remote.get(key, { signal });
    if (!obj)
      throw new AdmissionCorruptError(`bootstrap 初始清单缺少分片 ${key}`);
    parts.push(new Uint8Array(obj.body) as Bytes);
  }
  const full = concat(...parts);
  if (full.byteLength !== ref.manifestBytes)
    throw new AdmissionCorruptError("bootstrap 初始清单总字节数不符");
  if ((await sha256(full)) !== ref.manifestSha256)
    throw new AdmissionCorruptError("bootstrap 初始清单总哈希不符");
  let parsed: v.InferOutput<typeof manifestSchema>;
  try {
    parsed = v.parse(
      manifestSchema,
      JSON.parse(new TextDecoder().decode(full))
    );
  } catch (err) {
    throw new AdmissionCorruptError(
      `bootstrap 初始清单 JSON 无效: ${String(err)}`
    );
  }
  if (parsed.admits.length !== ref.admitCount)
    throw new AdmissionCorruptError("bootstrap 初始清单 admit 数量不符");
  const sorted = [...parsed.admits].sort((a, b) =>
    a.deviceId === b.deviceId ? a.seq - b.seq : a.deviceId < b.deviceId ? -1 : 1
  );
  if (canonicalJson(sorted) !== canonicalJson(parsed.admits))
    throw new AdmissionCorruptError(
      "bootstrap 初始清单 admit 未按确定性顺序排列"
    );
  if (manifestCache.size >= 8) {
    const oldest = manifestCache.keys().next().value;
    if (oldest !== undefined) manifestCache.delete(oldest);
  }
  const loaded: LoadedManifest = {
    admits: sorted,
    baseFloors: parsed.baseFloors ?? {},
  };
  manifestCache.set(ref.manifestSha256, loaded);
  return loaded;
}

// 2. 将 bootstrap 外部不可变清单展开为虚拟 admit 行；虚拟行 byteLength=0 且 lineSha256/offset 与 bootstrap 边界一致，不改变物理链统计
export async function expandAdmissionLines(
  remote: RemoteStore,
  physicalLines: readonly ParsedAdmissionLine[],
  signal?: AbortSignal,
  opts: { bypassCache?: boolean } = {}
): Promise<ParsedAdmissionLine[]> {
  if (!physicalLines.length) return [];
  const first = physicalLines[0];
  if (first.row.type !== "bootstrap" || !first.row.initialAdmitsManifest)
    return [...physicalLines];
  const ref = first.row.initialAdmitsManifest;
  const { admits, baseFloors: manifestFloors } = await loadManifestAdmits(
    remote,
    ref,
    signal,
    opts
  );
  const baseFloors = { ...manifestFloors, ...first.row.baseFloors };
  const expectedNext: Record<string, number> = { ...baseFloors };
  const logical: ParsedAdmissionLine[] = [
    { ...first, row: { ...first.row, baseFloors } },
  ];
  for (const a of admits) {
    const expSeq = (expectedNext[a.deviceId] ?? 0) + 1;
    if (a.seq !== expSeq)
      throw new AdmissionCorruptError(
        `初始清单 admit 序号不连续: ${a.deviceId}:${a.seq}`
      );
    expectedNext[a.deviceId] = a.seq;
    const row: AdmissionRow = parseAdmissionRow({
      v: 1,
      epoch: 1,
      epochId: null,
      opId: first.row.opId,
      ts: first.row.ts,
      prevLineSha256: first.lineSha256,
      mac: first.row.mac,
      type: "admit",
      deviceId: a.deviceId,
      seq: a.seq,
      commitKey: a.commitKey,
      commitSha256: a.commitSha256,
    });
    logical.push({
      offset: first.byteLength,
      byteLength: 0,
      rawLineBytes: new Uint8Array(0) as Bytes,
      lineSha256: first.lineSha256,
      row,
    });
  }
  for (const l of physicalLines.slice(1)) logical.push(l);
  return logical;
}
