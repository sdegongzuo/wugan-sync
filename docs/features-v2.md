# 无感同步 v2 功能设计：云端回收站、同步范围控制、设备管理与安全 GC

> 本文是 v1 基线（`docs/design.md`）之上的增量设计。与 `docs/design.md` 冲突时，以本文对 v2 新增能力的描述为准；原有加密信封、多 Vault 隔离、凭据隔离、无 Node/Electron 依赖、无 lookbehind、最小必要且编号注释等红线全部继续生效。

## 1. 目标与边界

本轮新增三个能力，且不破坏 v1 协议兼容性：

1. **云端回收站与历史版本增强**：跨设备浏览已删除笔记，按路径/时间筛选，解密预览并恢复原路径或副本；历史弹窗支持全文预览、与当前版对比、与上一版对比；路径历史按 `rename` 链跨重命名溯源。
2. **同步范围控制**：自定义目录前缀/后缀忽略规则；本机级单文件体积上限与移动端文本/小附件限制；可选白名单式 `.obsidian` 同步（默认关闭）。
3. **设备管理与清理预览**。显示设备昵称、平台、最后活跃时间与状态，允许把遗失或淘汰设备标记为 `retired`。桌面端提供空间分析与候选预览，真实清扫尚未开放。

不在本轮范围：云端全文搜索索引、跨设备同名的设备昵称冲突合并、自动后台 GC 定时器。

## 2. 功能一：云端回收站与历史版本增强

### 2.1 删除记录与恢复

- `src/sync/history.ts` 复用统一的全量 commit 索引缓存（按远端对象 key + ETag 缓存已解密的 commit），新增：
  - `deletedHistory(engine, query?, signal?): Promise<DeletedRecord[]>`
    - 扫描全部 `commits/`，收集 `kind === "delete"` 的 op；记录 `{ path, deviceId, seq, createdAtMs, blob: op.baseBlob, size?, mtimeMs? }`。
    - 若 `baseBlob` 缺失，回退为该路径在因果历史上最后一次 `put` 的 blob；仍缺失则标记 `restorable: false`。
    - 查询条件：`path`（大小写不敏感的路径子串）、`fromMs` / `toMs`（删除时间范围）、`offset` / `limit`；结果按 `(createdAtMs DESC, deviceId ASC, seq DESC)` 排序。
  - 恢复仍复用 `restoreVersion`：原路径写入使用 `mode: "overwrite"`（带磁盘基线校验），副本使用 `mode: "copy"`（`-恢复-<时间>` 后缀并自动避让重名）。
- 恢复门禁：下载 blob 前先检查未完成冲突解决、当前范围忽略规则与体积上限，并绑定目标基线（overwrite 为当前磁盘哈希，copy 为目标不存在）；下载后、写盘前再次复核，期间目标被修改或创建则取消恢复并报错。
- 新增命令「查看云端已删除文件」，打开 `RecycleModal`：
  - 顶部路径搜索框与起止日期筛选；列表最多渲染 200 条，提示总数。
  - 点击一条展示元数据并解密预览（文本预览截断 50,000 字符；二进制显示字节数），提供「恢复为原路径」「恢复为副本」；原路径若当前存在文件，需二次点击确认覆盖。
- 解密预览/恢复继续走 `unpackFile` + 解密 envelope，损坏或缺失对象只报错，不覆盖本地文件。

### 2.2 历史版本对比

- `HistoryModal` 每条记录详情新增三个视图切换：
  1. **全文预览**：现有解密预览；
  2. **与当前版对比**：当前选中版本 vs 当前磁盘文件（若无当前文件则与最新版本比较并提示）；
  3. **与上一版对比**：当前选中版本 vs 时间上相邻的上一版本。
- Diff 直接复用 `conflict-modal.ts` 的 `diffLines` 与 `wugan-diff-*` 样式，仅渲染文本（二进制/解码失败回退提示）；最多渲染 800 行并提示已截断。
- 对比所需的版本内容按需解密获取；同一弹窗内按 `blobId` 缓存已解密文本，避免重复下载。

### 2.3 rename 链跨重命名溯源

- 为保持“重命名零正文流量”语义，历史归属按路径身份追踪：
  - 读取全量 commit 后，按因果顺序（同设备 `seq` 与 `commit.seen` 依赖做拓扑排序，`createdAtMs/deviceId/seq` 仅作并发 tie-breaker）处理所有 op，时钟回拨不破坏路径身份链；
  - 维护 `owner: Map<path, identity>` 与 `lastOwner: Map<path, identity>`：`put` 保留当前 identity（无则新建），`rename` 将 `from` 的 identity 移到 `to`，`delete` 结束当前占用但保留 `lastOwner`；
  - 查询某路径时，以 `lastOwner.get(target)` 为身份（目标从未出现则空），收集该 identity 在所有路径名上的 `put / rename / delete` 事件，输出时附带 `from`/`to` 与当时路径。
- 该方式自然支持 A→B→C 链，并避免“a.md 改名为 b.md 后又新建 a.md”把两个不同文件生命周期混在一起。

## 3. 功能二：同步范围控制

### 3.1 配置项（写入 `data.json`，非敏感）

在 `Settings` / `publicSettings` 增加并持久化：

- `ignorePrefixes: string[]`：路径前缀（按 NFC、`/` 分隔规范化；目录可带或不带末尾 `/`）；
- `ignoreSuffixes: string[]`：路径后缀（大小写不敏感，如 `.psd`）；
- `maxFileSizeMb: number`：桌面端单文件上限，默认 `100`，范围 1–4096；
- `mobileMaxTextKb: number`：移动端文本文件上限，默认 `512`，范围 16–10240；
- `mobileMaxAttachmentMb: number`：移动端附件上限，默认 `5`，范围 1–2048；
- `syncObsidianConfig: boolean`：是否启用 `.obsidian` 白名单同步，默认 `false`。

设置页「同步范围」还支持 `allowPaths: string[]`，每行填写一条完整文件路径。导出配置通过可选 `scope` 块迁移范围规则、大小限制和配置白名单开关。导入时优先使用文件中提供的字段，缺失字段沿用本机值。入站批量删除确认开关保留本机设置。

### 3.2 强制忽略与白名单规则

`VaultAdapter` 接受可选的忽略/限额策略（`ScopePolicy`），规则按顺序判定：

1. **永久强制忽略（不可关闭）**：`.git/**`、`.trash/**`、`.DS_Store`、`Thumbs.db`、`desktop.ini`、`~$*`、`*.tmp`、`*.__wugan_case_tmp__`；任意路径段包含 `plugins/wugan-sync`（含 `data.json`，保持凭据隔离红线）；除当前 `configDir` 外的所有 `.obsidian*` 顶层目录；`.obsidian/workspace*.json`（含 `workspace.json` / `workspace-mobile.json`）。
2. **`.obsidian` 其他路径**：默认全部忽略；仅当 `syncObsidianConfig === true` 且命中白名单时放行：
   - 精确文件：`.obsidian/app.json`、`.obsidian/appearance.json`、`.obsidian/hotkeys.json`、`.obsidian/community-plugins.json`、`.obsidian/core-plugins.json`；
   - 目录前缀：`.obsidian/snippets/`、`.obsidian/themes/`。
     命中白名单但又被第 1 条强制排除的路径始终拒绝。
3. **用户忽略规则**。精确匹配 `allowPaths` 的路径跳过用户忽略规则。其余路径命中 `ignorePrefixes` 路径前缀或 `ignoreSuffixes` 后缀则忽略。
4. **体积上限（本机）**：`effectiveLimit(path, size?)` 按平台计算——桌面端 `maxFileSizeMb`；移动端文本扩展名（`.md/.txt/.canvas` 等）用 `mobileMaxTextKb`，其余附件用 `mobileMaxAttachmentMb`。入站 put 可直接按 `blob.plainSize` 判断，出站按磁盘文件 `size`/`read().data.length` 判断。

### 3.3 同步语义与安全

- **出站**：`VaultAdapter.list()`、`watch()` 与 `publishChunk` 使用同一 `ignored(path)` / 限额判断；被排除路径不产生 commit。
- **入站**：`applyCommit` 对命中忽略或超过本机限额的路径**不写磁盘**，但仍把该 op 记入本地状态表（保持因果折叠、rename、快照与未来取消忽略后可物化）。此判断通过 `Disk` 可选方法 `ignored(path)` / `exceedsLimit(size, path?)` 完成，纯内存测试 Disk 未实现时保持原行为。对 `.obsidian` 路径不再一律抛错，而是依据 `Disk.ignored` 决定；若 Disk 未提供 `ignored` 则继续按旧安全行为拒绝。入站 put/delete/rename 在读取本地内容前先通过 `disk.size(path)` 检查本地已有文件是否超过本机限额；超限时直接接受 op 状态更新、不读取也不覆盖该本地文件。
- **避免误删**：开启新忽略规则后，`Cycle` 的初始/增量扫描不得把“因忽略而看不到”的已同步路径当作本地删除来推送；只有允许范围内的磁盘文件缺失才产生 delete。
- **重新放行**：设置变更后调用 `engine.reconcileScope(signal)`，`reconcileScope` 只处理带持久化跳过/重新放行标记的路径，不再遍历物化或推送普通 `state.files`（因此不会复活用户正常删除的本地文件）。启动时普通 `Cycle.run` 在 `pull` 后若检测到持久化 `ScopeSkipped` 非空，会先执行 `reconcileScope`，再扫描脏路径/删除，避免崩溃重启绕过同步顺序。物化下载前固定预期哈希（缺失文件为 `null`），下载后重新读盘复核；不一致（下载期间出现新编辑/删除）则保留跳过标记并返回，不覆盖用户内容，后续 reconcile 按 local-held 冲突处理；需要发布的本地改动只保存路径/大小/mtime，由 `publishMany` 按需读取分批发布，不一次性持有全部文件字节。
- `VaultAdapter.apply` 仍拒绝向被排除路径写入（本地保护），避免远端历史中的旧路径绕过当前范围；本地冲突隔离重命名后，通过映射回查原路径继续套用忽略规则，避免隔离副本泄露已排除内容。隔离映射持久化到 `meta` 表的 `isolations` 键，启动时在监听事件与扫描前通过 `VaultAdapter.load()` 加载；映射值始终保存递归解析后的最终原始路径（旧持久化链在加载时扁平化），多次自动隔离也不会解除最初来源的忽略保护；隔离重命名前先落盘保护记录，重命名失败则回滚映射；目录/文件 rename 事件同步迁移自身与前缀子映射，delete 事件清理自身与前缀映射；映射持久化失败时保守禁止出站（`list()` 抛错且 `watch()` 不再发送通知）；启动加载时若持久化映射指向的隔离路径已不存在（例如目录移动已完成但映射写盘失败后重启），视为无法确认旧映射并置独立的完整性阻断标记保持出站关闭，该标记不会被无关映射的写入成功解除；`Cycle` 入口在恢复与拉取前先检查出站阻断；关闭 Obsidian 重开后隔离副本仍受原忽略规则保护。
- **跳过记录**：被忽略或超限的入站 op 将 `ScopeSkipped`（含 `kind`/`target`/`materializedSha256`）记录在 `meta` 表；入站 apply 在读取本地文件前先通过 `disk.size` 检查本地已有文件是否超限，超限时保留/记录原物化基线与跳过状态并接受 op 状态更新，不读取也不覆盖本地文件；`reconcileScope` 做三方比较，正确处理重放、远端删除、本地编辑冲突（`local-held`）与本地分叉发布，不读取排除文件。`Cycle` 每轮 `reconcileScope` 后重新读取剩余 `ScopeSkipped`，并在 `flushPending`、rename、dirty、删除扫描与 `sweepUnchanged` 中统一跳过，避免物化下载期间出现的新编辑被当轮当作普通本地变更直接发布。
- **出站与崩溃恢复**：`pending`、`flushPending`、`dirty`、`rename`、`list`、`cycle` 与 outbox 恢复均按忽略/体积规则过滤且不读取排除文件。`OutboxEntry` 新增可选字段 `commitSent`：新任务显式初始化为 `false`，在发送 commit PUT 前持久化发布意图为 `true`；恢复时只有明确 `commitSent === false`（新任务尚未发出）或旧 schema 且没有冻结 `commitBytes` 的 `Preparing` 行才允许因路径被排除而取消并重建非排除本地变更；旧 schema 的 `BlobsUploaded` 等已过准备阶段但缺字段的行以及携带冻结 `commitBytes` 的旧 `Preparing` 行保守视作发送结果不确定，与 `commitSent === true` 一样保留原 seq 与冻结 commit 字节按原身份继续完成，避免升级后复用仍在途的提交序号；30 天重置 Preparing 同样受该保守规则保护。冲突解决恢复期间 frozen commit 源变化仍中止并保留任务。
- **设备退休轮换**：墓碑读取失败时拒绝发布，但先保留 Preparing outbox 供重试；commit 与 head 上传前均复核本机是否已被标记退休，已退休则轮换新身份后重新发布。退休检查不是跨对象原子操作：墓碑仍可能发生在最后一次检查与 head PUT 之间；1.0 不删除远端数据、墓碑也不是强制吊销凭据机制，因此接受“在途操作可能完成，后续检查再轮换身份”的非阻断取舍。

## 4. 功能三：设备管理与 v2 安全 GC

### 4.1 设备档案与退休墓碑（新加密元数据对象）

为避免改变既有 `DeviceHead` 的 JSON 结构与破坏旧客户端，新增两个元数据对象（18B 信封 + `metaKey` 加密）：

- 设备档案：`wugan/devices/<deviceId>.json.gz.enc`（objectType `6`）
  `{ formatVersion: 1, vaultId, deviceId, name?: string(≤64), platform?: string(≤32), lastSeenAtMs?: number, updatedAtMs }`
  仅由设备自己写入（覆盖更新），每次写入/刷新档案时更新 `lastSeenAtMs`。
- 退休墓碑：`wugan/retired/<deviceId>.json.gz.enc`（objectType `7`）
  `{ formatVersion: 1, vaultId, deviceId, retiredAtMs, retiredBy }`
  任意已解锁设备可写入（createOnly 幂等；已存在则校验后复用）。`retiredBy` 不做信任授权，仅审计展示。

设备列表（跨设备聚合 `heads/` + `devices/` + `retired/`）：

- `lastActiveAtMs = head.updatedAtMs`（最后一次发布）；`lastSeenAtMs` 来自设备档案（最后一次登记在线写入，不是持续心跳：会话初始化与同步成功后每 5 分钟最多刷新一次）；`status` 为 `retired`（存在墓碑或 head.status === "retired"）否则 `active`；
- 展示标签：`本机` / 用户昵称 / 平台可读名（windows→Windows 桌面、macos→macOS 桌面、linux→Linux 桌面、ios→iOS、android→Android），附加 `#xxxxxxxx` 短 ID；未知时显示「未知设备 #xxxxxxxx」，彻底替换 `设备 xxxxxxxx`。
- 新增 `DeviceModal` 命令「管理同步设备」与状态弹窗入口：显示设备列表、昵称（本机可编辑）、平台、「最后发布」「最后登记在线 / 尚无在线登记」时间与状态；对非本机活跃设备提供两段确认「标记为遗失/淘汰（retired）」。
- **退休设备重新上线**：设备在恢复/拉取阶段检查自身墓碑（读取墓碑失败不吞错），若存在则走 retired 轮换流程（必要时先生成快照，再 `SNAPSHOT_CATCHUP`，清理旧 outbox/salvage，签发新 `deviceId` 并刷新档案元数据后继续）；commit 与 head 上传前都会复核是否被标记退休，旧流不再复活。
- 历史/冲突/状态弹窗统一接收设备标签解析器，不再直接输出裸 `设备 xxxxxxxx`。

### 4.2 v2 GC 并发安全协议

v1 的 `PreSweepRecheck` 只检查 heads ETag，无法覆盖“blob 已上传、commit 尚未上传”的窗口，也可能与重传同名 blob 竞态。v2 增加**代际 + 屏障对象**：

- 新增加密元数据对象 `wugan/gc/state.json.gz.enc`（objectType `8`）：
  `{ formatVersion: 1, vaultId, epoch: number, sweep?: { token, owner, startedAtMs, expiresAtMs } }`
  读写均带 ETag CAS（`ifMatch` / `createOnly`），冲突重试；无对象视为 `epoch = 0`、无清扫。
- **发布端（Outbox）**：
  1. 创建 outbox 行时读取当前 GC 状态，把 `gcEpoch` 写入 `OutboxEntry`（schema 新增可选字段，旧条目视为 0）；
  2. 上传完 blob/分片/manifest 与 commit 之后、写 head 之前调用 `settleGcBarrier`：若存在未过期 `sweep`，轮询等待（尊重 AbortSignal，到期视为失效）；随后读取状态；
  3. 若状态 `epoch > row.gcEpoch`（期间发生过清扫）或发现任一目标 blob 缺失：利用 `fileSeedBase64` 确定性重打包并仅补传缺失对象（所有 blob 必须与冻结 commit 引用严格一致）；必要时从磁盘读取内容并校验 `draft.plainSha256`；补传成功后持久化 `gcEpoch`；
  4. 完成后再写 head。此后新启动的清扫会从已存在的 commit 重建可达集，不会删除已引用对象。
- **GC 端（桌面端手动执行）**：
  1. **1.0 范围**：只开放 Dry-run 预览，不写 GC 状态、不删除任何远端对象；`execute: true` 明确报「当前版本仅提供清理预览（Dry-run），真实远端删除尚未开放」，真实清扫协议与批量删除延期到后续版本。移动端拒绝执行；
  2. 扫描 `heads/`、`snapshots/`、`commits/`、`blobs/`、`retired/` 及本地 `outbox`，重建可达集；`chunked` 必须展开 manifest 与全部 chunk；
  3. 候选（Dry-run 预览）：
     - 未被引用的 blob，且对象年龄 > 37 天；
     - 僵尸设备（`max(head.updatedAtMs, profile.lastSeenAtMs) > 90 天`，且被最近 3 个有效快照全部覆盖）与退休设备（墓碑后 >7 天且被同一个有效覆盖快照覆盖）的 head/commits；所有设备移除与活跃设备裁剪共用同一个 `selectSnapshot(valid)` 覆盖结果；
     - 活跃/本机设备的过旧 commit：仅预览同时满足“早于 30 天”且“不在最近 1000 个 seq 内”的提交，并且要求有效快照覆盖到裁剪边界，附 `minRetainedSeq` 更新建议；
  4. 发布端已实现的屏障（读取 `gc/state`、等待未过期 `sweep`、`epoch` 前进或目标 blob 缺失时确定性补传并更新 `gcEpoch`）继续保留，用于兼容未来开启真实清扫；
  5. 提供测试用阈值覆盖参数（默认 30 天 / 1000 条 / 37 天 / 90 天 / 7 天），不暴露到 UI。
- 桌面端「云端存储分析与清理预览」按密文字节展示当前内容、历史和待提交引用、孤立对象的占比，并按明文大小列出最大的 10 个文件。清理候选独立统计，预览不删除远端对象。移动端不提供该入口。

## 5. 测试与验收

- 功能一：删除记录按路径/时间筛选与恢复（原路径/副本）；历史 Diff 数据与 rename 链（A→B→C 及路径复用不串身份）；时钟回拨下同设备与跨设备因果排序；恢复前门禁与下载期间目标变化取消；旧测试保持通过。
- 功能二：忽略前缀/后缀；`.obsidian` 默认关闭、开启后白名单放行且强制排除 `workspace*.json`、任意 `plugins/wugan-sync` 段与其他 `.obsidian*` 根；移动端/桌面端体积上限；忽略不触发误删；取消忽略可物化（下载期间新编辑保留标记并转为 local-held、不复活正常本地删除、重启后 Cycle 先 reconcile 并跳过剩余跳过路径、入站小更新不读取本地超大文件且本地超限时保留原物化基线）；跳过记录处理重放/删除/local-held 冲突；未发布 outbox 取消排除路径而延迟在途 commit PUT 保持原 seq 身份，旧 schema 缺失 `commitSent` 的已发送任务及携带冻结 `commitBytes` 的旧 `Preparing` 行保守按原身份恢复；隔离重命名路径隐私且关闭重开后仍受保护、二次隔离映射保留最终原始路径、目录 rename/delete 迁移与清理映射、持久化失败保守禁止出站、重启校验映射目标存在且缺失时保持出站关闭、启动完整性异常与普通持久化失败独立记录且不被无关映射写入成功解除、Cycle 入口先检查阻断再恢复/拉取、隔离重命名失败回滚持久化映射；旧测试保持通过。
- 功能三：设备档案（昵称/平台/最后在线）与墓碑读写及标签；退休标记幂等、本机拒绝；墓碑读取失败保留 Preparing outbox；commit/head 前退休阻断与恢复轮换；GC Dry-run 只读且真实删除拒绝、共用一个覆盖快照、僵尸判断计入最后在线；屏障期间发布端等待/代际变化后补传缺失 blob 并成功发布（模拟 GC 与 commit 上传竞态）。
- 全仓门禁：`pnpm typecheck && pnpm check && pnpm test && pnpm build` 全绿；`pnpm check` 仅允许既有 `tests/history.test.ts` 两条 `useTemplate` info。

## 6. 兼容与安全说明

- 新元数据对象使用独立 objectType（6/7/8）与加密载荷，旧客户端会忽略这些前缀，不读取也不会误删；新客户端读取旧仓库时缺失对象按空处理。
- 墓碑、设备档案、GC 状态均不含文件路径或正文；`data.json` 仍只存非敏感偏好，`deviceId`、云凭据与不可导出子密钥不进 `data.json`。
- 所有新增正则不含 lookbehind；`src/` 不引入 Node/Electron 模块；注释保持最小必要并编号。
