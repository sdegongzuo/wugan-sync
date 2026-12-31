import type { BlobRef, Op } from "./schema";

export function refsOfOp(op: Op): BlobRef[] {
  if (op.kind === "put")
    return op.baseBlob ? [op.blob, op.baseBlob] : [op.blob];
  return op.baseBlob ? [op.baseBlob] : [];
}

// 1. 所有 BlobRef 的纪元标签必须与所属 commit/操作目标纪元精确一致
export function assertEpochRefs(
  ops: readonly Op[],
  epochId: string | undefined
): void {
  for (const op of ops) {
    for (const ref of refsOfOp(op)) {
      if ((ref.epochId ?? undefined) !== epochId) {
        throw new Error("BlobRef 纪元标签与所属操作/会话纪元不符");
      }
    }
  }
}
