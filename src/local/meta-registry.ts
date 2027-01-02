export type MetaPolicy = "preserve" | "clear" | "block";

export type MetaBlockCheck = "non-null" | "non-empty-array" | "bulk-restore";

export type MetaRegistryEntry = {
  readonly reset: MetaPolicy;
  readonly unbind: MetaPolicy;
  readonly blockReason?: string;
  readonly blockCheck?: MetaBlockCheck;
};

export const CONFLICT_KEY_PREFIX = "conflict:";
export const CONFLICT_BYTES_PREFIX = "conflict-bytes:";
export const RETAINED_KEY_PREFIX = "retained:";
export const RETAINED_BYTES_PREFIX = "retained-bytes:";
export const PULL_PLAN = "admissionPullPlanV1";
export const PULL_CURSOR = "admissionPullCursorV1";
export const RETAINED_META_KEY = "retainedUnrecoveredConflicts";

const PULL_BLOCK_REASON =
  "存在未完成的拉取物化计划，请先恢复未完成的拉取物化后再重置或解绑";
const CONFLICT_BLOCK_REASON =
  "存在未解决的冲突记录，可能保存着未上传的唯一版本；请先在冲突收件箱处理后再重置或解绑";
const RETAINED_BLOCK_REASON =
  "存在未处理的跨纪元保全材料，可能保存着未上传的唯一版本；请先在状态面板导出备份并确认处理后再解绑";
const RESOLUTION_BLOCK_REASON =
  "存在未完成的冲突解决或数据恢复事务，请先完成同步恢复后再重置或解绑";

// 1. Single source of truth for every IndexedDB `meta` key and prefix family.
export const META_REGISTRY: Readonly<Record<string, MetaRegistryEntry>> = {
  // Always preserved across both resetSyncIndex and unbindRemote
  schemaVersion: { reset: "preserve", unbind: "preserve" },
  storageFormat: { reset: "preserve", unbind: "preserve" },
  snapshotGuard: { reset: "preserve", unbind: "preserve" },

  // Preserved across resetSyncIndex, cleared on unbindRemote
  vaultId: { reset: "preserve", unbind: "clear" },
  keys: { reset: "preserve", unbind: "clear" },
  credentials: { reset: "preserve", unbind: "clear" },
  credKey: { reset: "preserve", unbind: "clear" },
  deviceId: { reset: "preserve", unbind: "clear" },
  isolations: { reset: "preserve", unbind: "clear" },
  syncLease: { reset: "preserve", unbind: "clear" },
  activityLog: { reset: "preserve", unbind: "clear" },
  diagnosticLog: { reset: "preserve", unbind: "clear" },
  ossRiskAck: { reset: "preserve", unbind: "clear" },
  ossUnknownVersioningAck: { reset: "preserve", unbind: "clear" },
  protocolVersion: { reset: "preserve", unbind: "clear" },
  v2VaultPin: { reset: "preserve", unbind: "clear" },
  attachmentState: { reset: "preserve", unbind: "clear" },
  epochJoinSupersededBox: { reset: "preserve", unbind: "clear" },
  admissionCursors: { reset: "preserve", unbind: "clear" },
  admissionCursor: { reset: "preserve", unbind: "clear" },
  v2SecretKeyBox: { reset: "preserve", unbind: "clear" },
  v2SkKey: { reset: "preserve", unbind: "clear" },
  pendingV2InitBox: { reset: "preserve", unbind: "clear" },
  v2AuthKey: { reset: "preserve", unbind: "clear" },
  epochReadyForSync: { reset: "preserve", unbind: "clear" },
  verifiedEpochBindings: { reset: "preserve", unbind: "clear" },
  syncCostStats: { reset: "preserve", unbind: "clear" },
  scopeSkipped: { reset: "preserve", unbind: "clear" },
  caseAliases: { reset: "preserve", unbind: "clear" },

  // Preserved across resetSyncIndex, blocked on unbindRemote if present
  [RETAINED_META_KEY]: {
    reset: "preserve",
    unbind: "block",
    blockCheck: "non-empty-array",
    blockReason: RETAINED_BLOCK_REASON,
  },

  // Cleared on both resetSyncIndex and unbindRemote
  seen: { reset: "clear", unbind: "clear" },
  appliedRootSha256: { reset: "clear", unbind: "clear" },
  dirtyPaths: { reset: "clear", unbind: "clear" },
  sweepCursor: { reset: "clear", unbind: "clear" },
  admissionEnabled: { reset: "clear", unbind: "clear" },
  admissionC8ConfirmedAtMs: { reset: "clear", unbind: "clear" },
  pendingAdmissionBootstrap: { reset: "clear", unbind: "clear" },
  snapshot: { reset: "clear", unbind: "clear" },
  headEtags: { reset: "clear", unbind: "clear" },
  headLogCache: { reset: "clear", unbind: "clear" },
  ossHeadLogMigrated: { reset: "clear", unbind: "clear" },
  lastSync: { reset: "clear", unbind: "clear" },
  cacheAccess: { reset: "clear", unbind: "clear" },
  credentialsBox: { reset: "clear", unbind: "clear" },
  configCanonicalMigrated: { reset: "clear", unbind: "clear" },
  legacyConfigPrefixes: { reset: "clear", unbind: "clear" },
  heldCanonicalPendingV1: { reset: "clear", unbind: "clear" },
  epochJoinReceipts: { reset: "clear", unbind: "clear" },
  epochJoinPlanIndexV1: { reset: "clear", unbind: "clear" },
  epochJoinTxBox: { reset: "clear", unbind: "clear" },
  epochLocalSourceV1: { reset: "clear", unbind: "clear" },
  epochCutoverDraftBoxV2: { reset: "clear", unbind: "clear" },
  epochCutoverDraftIndexV2: { reset: "clear", unbind: "clear" },
  epochCapacityPreserveC7V1: { reset: "clear", unbind: "clear" },
  epochSweepTx: { reset: "clear", unbind: "clear" },
  epochFreshMaterialization: { reset: "clear", unbind: "clear" },

  // Blocked on both resetSyncIndex and unbindRemote
  [PULL_PLAN]: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason: PULL_BLOCK_REASON,
  },
  [PULL_CURSOR]: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason: PULL_BLOCK_REASON,
  },
  epochJoinMarker: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason:
      "存在未完成的纪元加入事务，必须先完成迁移或按其恢复流程处理后再重置或解绑",
  },
  epochFreshInitMarker: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason:
      "存在未完成的新纪元空库初始化事务，必须先完成恢复后再重置或解绑",
  },
  epochCutoverGuard: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason: "密钥撤销处于不可逆提交阶段，禁止清除本地状态",
  },
  resolution: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason: RESOLUTION_BLOCK_REASON,
  },
  salvage: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-null",
    blockReason: RESOLUTION_BLOCK_REASON,
  },
  bulkRestore: {
    reset: "block",
    unbind: "block",
    blockCheck: "bulk-restore",
    blockReason: "存在未完成的批量恢复，请先完成恢复后再重置或解绑",
  },
  conflicts: {
    reset: "block",
    unbind: "block",
    blockCheck: "non-empty-array",
    blockReason: CONFLICT_BLOCK_REASON,
  },
};

export const META_PREFIX_REGISTRY: ReadonlyArray<{
  readonly prefix: string;
  readonly reset: MetaPolicy;
  readonly unbind: MetaPolicy;
  readonly blockReason?: string;
}> = [
  {
    prefix: CONFLICT_KEY_PREFIX,
    reset: "block",
    unbind: "block",
    blockReason: CONFLICT_BLOCK_REASON,
  },
  {
    prefix: CONFLICT_BYTES_PREFIX,
    reset: "block",
    unbind: "block",
    blockReason: CONFLICT_BLOCK_REASON,
  },
  {
    prefix: RETAINED_KEY_PREFIX,
    reset: "preserve",
    unbind: "block",
    blockReason: RETAINED_BLOCK_REASON,
  },
  {
    prefix: RETAINED_BYTES_PREFIX,
    reset: "preserve",
    unbind: "block",
    blockReason: RETAINED_BLOCK_REASON,
  },
];

export function resetKeepMetaKeys(): Set<string> {
  const keys = new Set<string>();
  for (const [key, entry] of Object.entries(META_REGISTRY)) {
    if (entry.reset === "preserve") keys.add(key);
  }
  return keys;
}

export function unbindKeepMetaKeys(): Set<string> {
  const keys = new Set<string>();
  for (const [key, entry] of Object.entries(META_REGISTRY)) {
    if (entry.unbind === "preserve") keys.add(key);
  }
  return keys;
}

export function resetBlockExactKeys(): string[] {
  return Object.entries(META_REGISTRY)
    .filter(([, entry]) => entry.reset === "block")
    .map(([key]) => key);
}

export function unbindBlockExactKeys(): string[] {
  return Object.entries(META_REGISTRY)
    .filter(([, entry]) => entry.unbind === "block" && entry.reset !== "block")
    .map(([key]) => key);
}

export function shouldPreserveMetaKey(
  key: string,
  keepMeta: Set<string>
): boolean {
  if (keepMeta.has(key)) return true;
  if (keepMeta.has(RETAINED_META_KEY)) {
    for (const p of META_PREFIX_REGISTRY) {
      if (p.reset === "preserve" && key.startsWith(p.prefix)) return true;
    }
  }
  return false;
}

export function metaClearBlockReason(
  key: string,
  value: unknown,
  bulkRestorePathCount: (value: unknown) => number
): string | undefined {
  const exact = META_REGISTRY[key];
  if (exact?.blockReason) {
    if (exact.blockCheck === "non-null" && value != null) {
      return exact.blockReason;
    }
    if (
      exact.blockCheck === "non-empty-array" &&
      Array.isArray(value) &&
      value.length > 0
    ) {
      return exact.blockReason;
    }
    if (
      exact.blockCheck === "bulk-restore" &&
      bulkRestorePathCount(value) > 0
    ) {
      return exact.blockReason;
    }
  }
  for (const p of META_PREFIX_REGISTRY) {
    if (p.blockReason && key.startsWith(p.prefix)) {
      return p.blockReason;
    }
  }
  return undefined;
}
