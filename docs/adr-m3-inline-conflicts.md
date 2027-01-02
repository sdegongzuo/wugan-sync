# ADR：M3 内联二进制冲突存储格式

- **状态**：Accepted & Implemented（2027-01-02 已按 **方案 A1** 落地：分键 + 原始 `Uint8Array` 旁键 + 一次性原子迁移删旧键）
- **日期**：2027-01-02
- **关联文档**：[`docs/perf-benchmark-plan.md`](perf-benchmark-plan.md) §4.2、[`docs/perf-baseline-0.4.4.md`](perf-baseline-0.4.4.md) §2.3 & §3、[`docs/design.md`](design.md) §L4（`:357`）与 `:766-767`
- **硬约束**：IndexedDB 维持 **恰好 5 张表**（`meta`、`files`、`pending`、`outbox`、`textBaseCache`）；`src/` 零 Node/Electron 依赖；离线与冻结纪元下不得丢失唯一副本。

## 1. 背景与实测问题

当前 `ConflictEntry` 全部打包在单一键 `meta["conflicts"]` 数组中，未上传/本地独有版本的二进制内容通过 `encodeBytesBase64()` 编成 `ConflictVersion.inlineBase64` 字符存入同一个对象。

M1 基线（`docs/perf-baseline-0.4.4.md`，Node + `fake-indexeddb`）实测出三个问题：

| 问题                     | M1 实测数据                                                                                                        | 影响                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| **整数组重写写放大**     | `K=500` 条 4 KiB 冲突时，增删/修改 1 条触发 `3,076,923 B` 重写（**751.20×**）；`K=50` 为 `313,121 B`（**76.45×**） | 冲突较多时单次保存/解决成本随总数 `O(K)` 放大 |
| **同步 base64 编码阻塞** | 单个 4 MiB 二进制 `encodeBytesBase64 + JSON.stringify` 耗时 **95.4–97.2 ms**；12 MiB 达 **299.4 ms**               | 主线程出现 >50 ms 长任务，且 +33.3% 体积膨胀  |
| **启动全量载入内存**     | 20 × 1 MiB 叠放占 **26.7 MiB**（`27,975,641 B`），每次 `StateStore.open()` 全量读入 `this.conflictRows`            | 平时未打开冲突收件箱也常驻大块堆内存          |

## 2. 源码影响面核查

直接读写 `meta["conflicts"]` 的位置**已完全收敛在 `src/local/state-store.ts` 7 处**：

- `clearBlockReason()`（`:611`）
- `StateStore.open()`（`:793`）
- `StateStore.assertResettable()`（`:1353`）
- `writeEpochJoinBoxMarker()`（`:2253`）
- `commitEpochJoin()`（`:2334`）
- `completeEpochJoin()`（`:2408`）
- `commit()`（`:2495`）

以及 `clearLocalState()`（`:1292`）全量游标检查。上层调用方（`src/sync/conflicts.ts`、`apply.ts`、`engine.ts`、`pull-writes.ts`、`engine-join.ts`、`ui/controller.ts`、`ui/status-modal.ts`）均通过 `StateStore` 访问冲突集合；直接读取 `inlineBase64` 的消费者仅集中在 `conflicts.ts:204`、`pull-writes.ts:456-466,658`、`engine-join.ts:670`。

## 3. 候选方案对比

| 维度                                         | **方案 A（推荐）：`meta` 表内分键 + 原始 `Uint8Array` 旁键**                    | **方案 B：本地 Vault 冲突副本文件**         | **方案 C：在线远端 `BlobRef` + 离线兜底**          |
| -------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------- |
| 符合 `docs/design.md:357` L4 零污染原则      | **是**（不污染库目录、不发远端写）                                              | **否**（直接违反“绝不写 `.conflict-*.md`”） | **否**（直接违反“绝不把冲突副本推回云端”）         |
| 保持 5 张 IDB 表                             | **是**                                                                          | 是                                          | 是                                                 |
| 消除 `K=500` **751×** 写放大                 | **是**（单条写/删，`O(1)`）                                                     | 是                                          | 仅在线时减轻，离线退回现况                         |
| 消除 4 MiB **95 ms** base64 编码与 +33% 膨胀 | **是**（IDB 结构化克隆存 `Uint8Array`，同 `meta["resolution"]`）                | 是                                          | 仅在线时消除                                       |
| 消除 `open()` 全量加载大二进制进内存         | **是**（`open()` 只读轻量元数据，字节按需懒读）                                 | 是                                          | 仅在线时消除                                       |
| 离线 / `EpochFrozenError` / 跨纪元安全       | **是**（完全自包含、同事务原子落盘）                                            | 需处理移动端文件监控、忽略规则与误删        | **差**（需新 GC Pin 协议、防孤儿清理、跨纪元隔离） |
| 改动复杂度与回滚风险                         | 中低（集中在 `StateStore` + `conflicts.ts` + `pull-writes`/`engine-join` 读口） | 高（牵动 watcher/ignore/移动端/join）       | 极高（牵动协议/GC/admission/冻结语义）             |

### 淘汰理由

- **不选方案 B**：直接违背产品核心设计“L4 零污染冲突收件箱”，且会引入文件监控回环、用户误编辑、跨端同步忽略与 `epoch-join` 回收复杂性。
- **不选方案 C**：直接违背“绝不把冲突副本推回云端”，离线与冻结纪元仍须兜底，还需额外设计 GC 可达性固定（防止未提交 blob 被清扫）和跨纪元自包含转换。

## 4. 方案 A 详细设计（供实现遵循）

### 4.1 键布局（仍在 `meta` 表内，不增表）

- 冲突元数据键：`conflict:<id>` → 轻量 `ConflictEntry`（通常 300–600 B）。
- 二进制载荷键：`conflict-bytes:<id>:<role>`（`role ∈ {"current", "other", "base"}`）→ 原始 `Uint8Array`（IndexedDB 原生结构化克隆；`meta["resolution"]`、`textBaseCache`、`epochJoinTxBox.data` 已在生产中使用同类存储）。
- `ConflictVersion` 扩展可选字段（不删旧 `inlineBase64` 以保兼容读）：
  - `inlineBytesRef?: string`（指向对应 `conflict-bytes:<id>:<role>`）
  - 保留 `inlineBase64?: string` 仅作旧格式读取与外部/迁移过渡。

### 4.2 读写与生命周期不变量

1. **`StateStore.open()`**：使用 `IDBKeyRange.bound("conflict:", "conflict:\uffff")` 扫描轻量元数据，同时兼容读取旧键 `meta["conflicts"]`；**绝不加载 `conflict-bytes:*`**。
2. **按需读取载荷**：新增 `state.readConflictInlineBytes(id, role)`，供 `loadVersionBytes()`、`pull-writes.ts`、`engine-join.ts` 在需要真实字节（打开冲突弹窗、解决冲突、执行 join）时懒读。
3. **原子增删与防孤儿**：
   - `commit()`、`writeEpochJoinBoxMarker()`、`commitEpochJoin()`、`completeEpochJoin()` 在**同一 IDB 事务**内：更新/写入 `conflict:<id>` 与其 `conflict-bytes:<id>:<role>`；删除或替换冲突时同步清理旧 `conflict-bytes:<id>:*`（保证零孤儿大字节残留）。
   - 无冲突增删时仍严格保持 **0 次**冲突键写入（Tier 0 门禁继续守护）。
4. **安全拦截与清理**：
   - `clearBlockReason()` 同时拦截 `"conflicts"`、`key.startsWith("conflict:")`、`key.startsWith("conflict-bytes:")`。
   - `assertResettable()` 同时检查 `meta["conflicts"]` 与 `conflict:` 前缀计数（非零拒绝重置/解绑）。
5. **平滑迁移与不可逆降级阻断（IDB v3 门禁）**：
   - 读取端永久兼容旧 `meta["conflicts"]` 与 `inlineBase64`。
   - 写入端在一次原子事务里将旧数组迁为分键并删除旧键 `meta["conflicts"]`（仅在逐条校验无丢字后删除）。
   - **降级阻断**：IndexedDB schema 版本已升级至 `version = 3`（仍严格维持原有 5 张表：`meta`、`files`、`pending`、`outbox`、`textBaseCache`），不支持原地降级回 `< 0.4.5`（旧版尝试以 `version = 2` 打开将被 IndexedDB 原生 `VersionError` 拒绝，避免静默忽略分键冲突与 held 保护；本版若遇更高版本库也会抛出明确升级提示）。

### 4.3 Phase 2：`meta["retainedUnrecoveredConflicts"]`（已落地）

- 已按同一方案 A1 模式落地 `retained:<id>`（轻量元数据 + 持久化 `contentDigest` / `inlineDigest` / `copyDigest` / `inlineByteLength` / `copyByteLength`）+ `retained-bytes:<id>:<inline|copy>`（原始 `Uint8Array` 结构化克隆旁键）。
- `retainedRecordDigest()` 在 `inlineBytesBase64`/`copyInlineBase64` 被剥离后回退持久化 `contentDigest`，保持与原始记录的确认摘要比特级一致；`RetainedMaterialModal` 在打开时按需懒读字节（无旁键时保持同步零闪烁渲染）。
- `open()` 仅扫描 `retained:*` 元数据游标，不加载 `retained-bytes:*`；遇旧 `meta["retainedUnrecoveredConflicts"]` 仅在全部合法且写事务成功后删除旧键（含损坏项时 fail-safe 保留）。
- `resetSyncIndex()` 保留 `retained:*` 与 `retained-bytes:*`（不删唯一保全材料）；`unbindRemote()` 在存在未处理的 `retained` / `retained:*` / `retained-bytes:*` 时强制拦截拒绝清理，防止静默丢弃唯一材料。

## 5. 验证计划（批准后执行）

1. **Tier 0 门禁（`tests/perf/invariants-budget.test.ts`）**：
   - `K=500` 增删 1 条冲突时，`meta.put` 次数与写入字节为 `O(1)`（不再重写 3.08 MB）。
   - 无关提交冲突键写入仍为 `0`。
   - 4 MiB 二进制冲突走 `Uint8Array` 旁键写入，无 `inlineBase64` 膨胀，`open()` 后内存不载入载荷字节。
   - 删除/覆盖冲突后 `conflict-bytes:*` 零孤儿残留；旧 `meta["conflicts"]` 迁移后逐字节一致。
2. **全量回归**：`conflicts` / `conflict-modal` / `pull-writes` / `epoch-join` / `engine` / `state-store` 全绿，另跑 `pnpm bench:m1` 在 `docs/perf-baseline-0.4.4.md` 追加 M3 前后对照表。
3. **真实环境**：在隔离真实 Obsidian Electron Vault（Tier 2）验证 `open()` 长任务与大二进制冲突弹窗读取。
