import type { BucketVersioning, RemoteStore } from "../remote/store";
import { ossReadOnlyReason } from "./oss-gate";
import type { Settings } from "./settings";

export type WritePolicyInput = {
  provider: Settings["provider"];
  ossVersioning?: BucketVersioning;
  v2Effective?: { updateMode: string };
  remoteSupportsPutIfMatch?: boolean;
  sessionIntegrityError?: string;
  userPullOnly?: boolean;
  epochReadyBlockedReason?: string;
};

export function v2IfMatchReadOnlyReason(
  v2Effective: { updateMode: string },
  remoteSupportsPutIfMatch: boolean | undefined
): string | undefined {
  return v2Effective.updateMode === "if-match-object" &&
    remoteSupportsPutIfMatch !== true
    ? "当前存储不支持原子条件写（If-Match），2SKD 密钥元数据仅允许只读，已禁止远端写入"
    : undefined;
}

// 1. Single pure policy function deriving session write-block reason with strict priority:
// sessionIntegrityError > epochReadyBlockedReason > ossReadOnlyReason > v2IfMatchReadOnlyReason > userPullOnly
export function deriveWriteBlockReason(
  input: WritePolicyInput
): string | undefined {
  if (input.sessionIntegrityError) return input.sessionIntegrityError;
  if (input.epochReadyBlockedReason) return input.epochReadyBlockedReason;
  if (
    input.provider === "oss" &&
    (input.ossVersioning === "enabled" || input.ossVersioning === "suspended")
  ) {
    return ossReadOnlyReason(input.ossVersioning);
  }
  if (input.v2Effective) {
    const v2Block = v2IfMatchReadOnlyReason(
      input.v2Effective,
      input.remoteSupportsPutIfMatch
    );
    if (v2Block) return v2Block;
  }
  if (input.userPullOnly) {
    return "当前已开启只读镜像（仅拉取），已禁止向远端写入";
  }
  return undefined;
}

export function v2IfMatchReadOnlyReasonForRemote(
  st: { updateMode: string },
  remote: RemoteStore
): string | undefined {
  return v2IfMatchReadOnlyReason(st, remote.supportsPutIfMatch);
}
