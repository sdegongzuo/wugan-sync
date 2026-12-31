import * as v from "valibot";
import { canonicalJson } from "../core/canonical";
import { CHUNK_SIZE } from "../core/schema";
import { type Bytes, concat, sha256, utf8 } from "../crypto/bytes";
import { commitKeyFor } from "./epoch-ns";

export const ADMISSION_CHAIN_ORIGIN_TEXT = "wugan-admission-chain-v1";
export const ADMISSION_MAC_DOMAIN = "wugan-admission-mac-v1\0";
export const MAX_ADMISSION_LINE_BYTES = 2048;
export const ADMISSION_NORMAL_LIMIT = 24 * 1024 * 1024;
export const ADMISSION_HARD_LIMIT = 32 * 1024 * 1024;
export const ADMISSION_BOOTSTRAP_MAX_BYTES = CHUNK_SIZE;
const MAC_B64_LEN = Math.ceil(32 / 3) * 4;

export class AdmissionCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdmissionCorruptError";
  }
}

export class EpochFrozenError extends Error {
  readonly status: "FROZEN" | "COMMITTING";
  constructor(status: "FROZEN" | "COMMITTING", message?: string) {
    super(
      message ?? `当前纪元发布已冻结（${status}），请等待或完成密钥撤销切换`
    );
    this.name = "EpochFrozenError";
    this.status = status;
  }
}

const id = v.pipe(
  v.string(),
  v.regex(/^[a-zA-Z0-9_-]{1,128}$/),
  v.check((s) => !(s in Object.prototype))
);
const hash64 = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const base64Mac = v.pipe(
  v.string(),
  v.length(MAC_B64_LEN),
  v.check((s) => {
    try {
      return btoa(atob(s)) === s && atob(s).length === 32;
    } catch {
      return false;
    }
  })
);
const int = (min = 0) => v.pipe(v.number(), v.safeInteger(), v.minValue(min));
const objectKey = v.pipe(v.string(), v.minLength(1), v.maxLength(512));
const opId = v.pipe(v.string(), v.minLength(8), v.maxLength(64));

const common = {
  v: v.literal(1),
  epoch: int(1),
  epochId: v.nullable(id),
  opId,
  ts: int(0),
  prevLineSha256: hash64,
  mac: base64Mac,
};

export const AdmissionRowSchema = v.variant("type", [
  v.strictObject({
    ...common,
    type: v.literal("bootstrap"),
    mode: v.picklist(["epoch1-migration", "root-genesis"]),
    baseFloors: v.record(id, int(0)),
    rootRecordSha256: v.optional(hash64),
    initialCommit: v.optional(
      v.strictObject({
        deviceId: id,
        seq: v.literal(1),
        commitKey: objectKey,
        commitSha256: hash64,
      })
    ),
    initialAdmitsManifest: v.optional(
      v.strictObject({
        manifestSha256: hash64,
        manifestBytes: int(1),
        chunkCount: int(1),
        admitCount: int(0),
      })
    ),
  }),
  v.strictObject({
    ...common,
    type: v.literal("admit"),
    deviceId: id,
    seq: int(1),
    commitKey: objectKey,
    commitSha256: hash64,
  }),
  v.strictObject({
    ...common,
    type: v.literal("freeze"),
    rotationId: id,
    targetEpoch: int(2),
    targetEpochId: id,
  }),
  v.strictObject({
    ...common,
    type: v.literal("open"),
    rotationId: id,
    reason: v.optional(v.pipe(v.string(), v.maxLength(200))),
  }),
  v.strictObject({
    ...common,
    type: v.literal("commit-intent"),
    rotationId: id,
    revision: int(1),
    targetEpoch: int(2),
    targetEpochId: id,
    rootRecordSha256: hash64,
    rootRecordKey: objectKey,
    candidateKey: objectKey,
    candidateLineSha256: hash64,
    expectedKeyWrapPosition: int(0),
    sourceKeyWrapByteLength: int(0),
    sourceKeyWrapLogSha256: hash64,
  }),
]);
export type AdmissionRow = v.InferOutput<typeof AdmissionRowSchema>;

function crossCheck(row: AdmissionRow) {
  if ((row.epoch === 1) !== (row.epochId === null))
    throw new AdmissionCorruptError("admission epoch 与 epochId 不匹配");
  if (row.type === "bootstrap") {
    if (row.mode === "root-genesis") {
      if (row.epoch < 2 || !row.rootRecordSha256 || !row.initialCommit)
        throw new AdmissionCorruptError("root-genesis bootstrap 缺少根承诺");
      if (row.initialAdmitsManifest !== undefined)
        throw new AdmissionCorruptError(
          "root-genesis bootstrap 不使用外部初始清单"
        );
      if (
        row.initialCommit.commitKey !==
        commitKeyFor(row.initialCommit.deviceId, 1, row.epochId ?? undefined)
      )
        throw new AdmissionCorruptError(
          "bootstrap initialCommit key 与命名空间不符"
        );
    } else if (
      row.rootRecordSha256 !== undefined ||
      row.initialCommit !== undefined
    ) {
      throw new AdmissionCorruptError(
        "epoch1 bootstrap 不得包含 rootRecord 字段"
      );
    }
  } else if (row.type === "admit") {
    if (
      row.commitKey !==
      commitKeyFor(row.deviceId, row.seq, row.epochId ?? undefined)
    )
      throw new AdmissionCorruptError(
        "admit commitKey 与设备/序号/命名空间不符"
      );
  } else if (row.type === "freeze" || row.type === "commit-intent") {
    if (row.targetEpoch !== row.epoch + 1)
      throw new AdmissionCorruptError("targetEpoch 必须是当前纪元 +1");
  }
}

export function parseAdmissionRow(value: unknown): AdmissionRow {
  let row: AdmissionRow;
  try {
    row = v.parse(AdmissionRowSchema, value);
  } catch (err) {
    throw new AdmissionCorruptError(`admission 行 schema 无效: ${String(err)}`);
  }
  crossCheck(row);
  return row;
}

function macMessage(row: object): Bytes {
  const body: Record<string, unknown> = {};
  for (const k of Object.keys(row).sort()) {
    if (k === "mac") continue;
    const val = (row as Record<string, unknown>)[k];
    if (val === undefined)
      throw new AdmissionCorruptError(`admission 字段 ${k} 为 undefined`);
    body[k] = val;
  }
  return concat(utf8(ADMISSION_MAC_DOMAIN), utf8(canonicalJson(body)));
}

export async function computeAdmissionMac(
  authKey: CryptoKey,
  row: AdmissionRow | object
): Promise<string> {
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", authKey, macMessage(row))
  );
  let bin = "";
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin);
}

export async function verifyAdmissionMac(
  authKey: CryptoKey,
  row: AdmissionRow
): Promise<void> {
  const bytes = Uint8Array.from(atob(row.mac), (c) => c.charCodeAt(0));
  const ok = await crypto.subtle
    .verify("HMAC", authKey, bytes, macMessage(row))
    .catch(() => false);
  if (!ok) throw new AdmissionCorruptError("admission 行 HMAC 校验失败");
}

export function serializeAdmissionRow(row: AdmissionRow): Bytes {
  const text = canonicalJson(row);
  if (text.includes("\n"))
    throw new AdmissionCorruptError("admission 行包含换行");
  const bytes = utf8(`${text}\n`);
  if (bytes.byteLength > MAX_ADMISSION_LINE_BYTES)
    throw new AdmissionCorruptError("admission 单行超过大小上限");
  return bytes;
}

let originHexPromise: Promise<string> | undefined;
export function admissionChainOriginHex(): Promise<string> {
  if (!originHexPromise)
    originHexPromise = sha256(utf8(ADMISSION_CHAIN_ORIGIN_TEXT));
  return originHexPromise;
}

export async function buildAdmissionRow(
  authKey: CryptoKey,
  prevLineSha256: string,
  fields: Record<string, unknown>,
  meta: { epoch: number; epochId: string | null; opId: string; ts: number }
): Promise<{ row: AdmissionRow; bytes: Bytes }> {
  const unsigned = { v: 1, ...fields, ...meta, prevLineSha256 };
  const mac = await computeAdmissionMac(authKey, unsigned);
  const row = parseAdmissionRow({ ...unsigned, mac });
  return { row, bytes: serializeAdmissionRow(row) };
}

export type ParsedAdmissionLine = {
  row: AdmissionRow;
  offset: number;
  byteLength: number;
  rawLineBytes: Bytes;
  lineSha256: string;
};

export async function verifyAdmissionBytes(
  bytes: Bytes,
  authKey: CryptoKey | undefined,
  options: {
    expectedEpoch?: number;
    expectedEpochId?: string;
    startOffset?: number;
    expectedFirstPrevSha256?: string;
    allowUnverifiedMac?: boolean;
  } = {}
): Promise<ParsedAdmissionLine[]> {
  const startOffset = options.startOffset ?? 0;
  if (bytes.byteLength === 0 || bytes[bytes.byteLength - 1] !== 0x0a)
    throw new AdmissionCorruptError("admission 日志为空或缺少末尾换行");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AdmissionCorruptError("admission 日志非有效 UTF-8");
  }
  const rawLines = text.slice(0, -1).split("\n");
  let prevSha =
    options.expectedFirstPrevSha256 ?? (await admissionChainOriginHex());
  let cursor = startOffset;
  const out: ParsedAdmissionLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const rawLineBytes = utf8(rawLines[i]);
    const withNl = rawLineBytes.byteLength + 1;
    if (!rawLineBytes.byteLength || withNl > MAX_ADMISSION_LINE_BYTES)
      throw new AdmissionCorruptError("admission 行字节长度非法");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawLines[i]);
    } catch {
      throw new AdmissionCorruptError("admission 行 JSON 解析失败");
    }
    const row = parseAdmissionRow(parsedJson);
    if (canonicalJson(row) !== rawLines[i])
      throw new AdmissionCorruptError("admission 行非规范 canonicalJson 编码");
    if (row.prevLineSha256 !== prevSha)
      throw new AdmissionCorruptError(`admission 链断裂于增量段第 ${i + 1} 行`);
    if (
      options.expectedEpoch !== undefined &&
      row.epoch !== options.expectedEpoch
    )
      throw new AdmissionCorruptError("admission 行 epoch 与当前纪元不符");
    if (
      (options.expectedEpoch !== undefined ||
        options.expectedEpochId !== undefined) &&
      row.epochId !== (options.expectedEpochId ?? null)
    )
      throw new AdmissionCorruptError("admission 行 epochId 与当前纪元不符");
    if (authKey) await verifyAdmissionMac(authKey, row);
    else if (!options.allowUnverifiedMac)
      throw new AdmissionCorruptError("缺少 admission MAC 校验密钥");
    const lineSha256 = await sha256(concat(rawLineBytes, Uint8Array.of(0x0a)));
    out.push({
      row,
      offset: cursor,
      byteLength: withNl,
      rawLineBytes,
      lineSha256,
    });
    cursor += withNl;
    prevSha = lineSha256;
  }
  if (startOffset === 0 && out[0]?.row.type !== "bootstrap")
    throw new AdmissionCorruptError("admission 首行不是 bootstrap");
  return out;
}

export type ActiveFreeze = {
  rotationId: string;
  targetEpoch: number;
  targetEpochId: string;
  offset: number;
  lineSha256: string;
};

export type EffectiveIntent = {
  rotationId: string;
  revision: number;
  targetEpoch: number;
  targetEpochId: string;
  rootRecordSha256: string;
  rootRecordKey: string;
  candidateKey: string;
  candidateLineSha256: string;
  expectedKeyWrapPosition: number;
  sourceKeyWrapByteLength: number;
  sourceKeyWrapLogSha256: string;
  offset: number;
  lineSha256: string;
};

export type AdmissionState = {
  initialized: true;
  epoch: number;
  epochId: string | null;
  status: "PUBLISHING" | "FROZEN" | "COMMITTING";
  activeFreeze?: ActiveFreeze;
  lastRevision: number;
  lastIntent?: EffectiveIntent;
  intents: EffectiveIntent[];
  admittedSeq: Record<string, number>;
  floorSeq: Record<string, number>;
  admittedHashes: Map<string, string>;
  frozenFrontier?: Record<string, number>;
  frozenCommitHashes?: Map<string, string>;
  lastOffset: number;
  lastLineSha256: string;
  bootstrapLineSha256: string;
  totalBytes: number;
};

export function admitHashKey(deviceId: string, seq: number) {
  return `${deviceId}:${seq}`;
}

export function computeAdmissionState(
  lines: readonly ParsedAdmissionLine[],
  options: { beforeOffset?: number } = {}
): AdmissionState {
  const selected = lines.filter(
    (l) => options.beforeOffset === undefined || l.offset < options.beforeOffset
  );
  if (!selected.length || selected[0].row.type !== "bootstrap")
    throw new AdmissionCorruptError("缺少有效 bootstrap 首行");
  const first = selected[0].row as Extract<AdmissionRow, { type: "bootstrap" }>;
  let status: AdmissionState["status"] = "PUBLISHING";
  let activeFreeze: ActiveFreeze | undefined;
  let lastRevision = 0;
  let lastIntent: EffectiveIntent | undefined;
  const intents: EffectiveIntent[] = [];
  const admittedSeq: Record<string, number> = { ...first.baseFloors };
  const floorSeq: Record<string, number> = { ...first.baseFloors };
  const admittedHashes = new Map<string, string>();
  if (first.mode === "root-genesis" && first.initialCommit) {
    const ic = first.initialCommit;
    admittedSeq[ic.deviceId] = Math.max(admittedSeq[ic.deviceId] ?? 0, 1);
    admittedHashes.set(admitHashKey(ic.deviceId, 1), ic.commitSha256);
  }
  let frozenFrontier: Record<string, number> | undefined;
  let frozenCommitHashes: Map<string, string> | undefined;
  for (let i = 1; i < selected.length; i++) {
    const line = selected[i];
    const r = line.row;
    if (r.type === "bootstrap")
      throw new AdmissionCorruptError("admission 日志出现重复 bootstrap");
    if (r.type === "admit") {
      if (status !== "PUBLISHING") continue;
      const expected = (admittedSeq[r.deviceId] ?? 0) + 1;
      if (r.seq !== expected) continue;
      const hk = admitHashKey(r.deviceId, r.seq);
      const existing = admittedHashes.get(hk);
      if (existing !== undefined && existing !== r.commitSha256)
        throw new AdmissionCorruptError("同一设备序号出现分叉 commit 哈希");
      admittedSeq[r.deviceId] = r.seq;
      admittedHashes.set(hk, r.commitSha256);
      continue;
    }
    if (r.type === "freeze") {
      if (status !== "PUBLISHING") continue;
      status = "FROZEN";
      activeFreeze = {
        rotationId: r.rotationId,
        targetEpoch: r.targetEpoch,
        targetEpochId: r.targetEpochId,
        offset: line.offset,
        lineSha256: line.lineSha256,
      };
      frozenFrontier = { ...admittedSeq };
      frozenCommitHashes = new Map(admittedHashes);
      continue;
    }
    if (r.type === "open") {
      if (status !== "FROZEN" || !activeFreeze) continue;
      if (r.rotationId !== activeFreeze.rotationId) continue;
      status = "PUBLISHING";
      activeFreeze = undefined;
      frozenFrontier = undefined;
      frozenCommitHashes = undefined;
      continue;
    }
    if (r.type === "commit-intent") {
      const intent: EffectiveIntent = {
        rotationId: r.rotationId,
        revision: r.revision,
        targetEpoch: r.targetEpoch,
        targetEpochId: r.targetEpochId,
        rootRecordSha256: r.rootRecordSha256,
        rootRecordKey: r.rootRecordKey,
        candidateKey: r.candidateKey,
        candidateLineSha256: r.candidateLineSha256,
        expectedKeyWrapPosition: r.expectedKeyWrapPosition,
        sourceKeyWrapByteLength: r.sourceKeyWrapByteLength,
        sourceKeyWrapLogSha256: r.sourceKeyWrapLogSha256,
        offset: line.offset,
        lineSha256: line.lineSha256,
      };
      if (
        status === "FROZEN" &&
        activeFreeze &&
        r.rotationId === activeFreeze.rotationId
      ) {
        if (r.revision !== 1) continue;
        status = "COMMITTING";
        lastRevision = 1;
        lastIntent = intent;
        intents.push(intent);
      } else if (
        status === "COMMITTING" &&
        activeFreeze &&
        r.rotationId === activeFreeze.rotationId &&
        lastIntent &&
        r.revision === lastRevision + 1 &&
        r.targetEpochId === lastIntent.targetEpochId &&
        r.targetEpoch === lastIntent.targetEpoch &&
        r.rootRecordSha256 === lastIntent.rootRecordSha256
      ) {
        lastRevision = r.revision;
        lastIntent = intent;
        intents.push(intent);
      }
    }
  }
  const last = selected[selected.length - 1];
  return {
    initialized: true,
    epoch: first.epoch,
    epochId: first.epochId,
    status,
    ...(activeFreeze ? { activeFreeze } : {}),
    lastRevision,
    ...(lastIntent ? { lastIntent } : {}),
    intents,
    admittedSeq,
    floorSeq,
    admittedHashes,
    ...(frozenFrontier ? { frozenFrontier } : {}),
    ...(frozenCommitHashes ? { frozenCommitHashes } : {}),
    lastOffset: last.offset + last.byteLength,
    lastLineSha256: last.lineSha256,
    bootstrapLineSha256: selected[0].lineSha256,
    totalBytes: selected.reduce((n, l) => n + l.byteLength, 0),
  };
}
