# 无感同步 v2 功能设计：云端回收站、同步范围控制、设备管理与安全 GC

> 本文是 v1 基线（`docs/design.md`）之上的增量设计。与 `docs/design.md` 冲突时，以本文对 v2 新增能力的描述为准；原有加密信封、多 Vault 隔离、凭据隔离、无 Node/Electron 依赖、无 lookbehind、最小必要且编号注释等红线全部继续生效。

## 1. 目标与边界

本轮新增三个能力，且不破坏 v1 协议兼容性：

1. **云端回收站与历史版本增强**：跨设备浏览已删除笔记，按路径/时间筛选，解密预览并恢复原路径或副本；历史弹窗支持全文预览、与当前版对比、与上一版对比；路径历史按 `rename` 链跨重命名溯源。
2. **同步范围控制**：自定义目录前缀/后缀忽略规则；本机级单文件体积上限与移动端文本/小附件限制；可选白名单式 `.obsidian` 同步（默认关闭）。
3. **设备管理与 v2 安全 GC**：设备昵称、平台、最后活跃时间、状态展示，替换所有裸 `设备 xxxxxxxx` 展示；允许把遗失/淘汰设备标记为 `retired`；桌面端可在并发安全屏障下回收过期孤立 blob、僵尸/退休设备对象与过旧 commit。

不在本轮范围：云端全文搜索索引、跨设备同名的设备昵称冲突合并、自动后台 GC 定时器。

## 2. 功能一：云端回收站与历史版本增强

### 2.1 删除记录与恢复

- `src/sync/history.ts` 复用统一的全量 commit 索引缓存（按远端对象 key + ETag 缓存已解密的 commit），新增：
  - `deletedHistory(engine, query?, signal?): Promise<DeletedRecord[]>`
    - 扫描全部 `commits/`，收集 `kind === "delete"` 的 op；记录 `{ path, deviceId, seq, createdAtMs, blob: op.baseBlob, size?, mtimeMs? }`。
    - 若 `baseBlob` 缺失，回退为该路径在因果历史上最后一次 `put` 的 blob；仍缺失则标记 `restorable: false`。
    - 查询条件：`path`（大小写不敏感的路径子串）、`fromMs` / `toMs`（删除时间范围）、`offset` / `limit`；结果按 `(createdAtMs DESC, deviceId ASC, seq DESC)` 排序。
  - 恢复仍复用 `restoreVersion`：原路径写入使用 `mode: "overwrite"`（带磁盘基线校验），副本使用 `mode: "copy"`（`-恢复-<时间>` 后缀并自动避让重名）。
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
  - 读取全量 commit 后，按 `(createdAtMs, deviceId, seq)` 稳定排序所有 op；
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

设置页新增「同步范围」分组，提供多行文本（每行一条前缀/后缀）与数值/开关输入；导出/导入配置保持原字段不变（范围与体积限制属于本机偏好，不随配置迁移强制覆盖）。`.obsidian` 白名单开关只同步白名单文件，不暴露任何凭据。

### 3.2 强制忽略与白名单规则

`VaultAdapter` 接受可选的忽略/限额策略（`ScopePolicy`），规则按顺序判定：

1. **永久强制忽略（不可关闭）**：`.git/**`、`.trash/**`、`.DS_Store`、`Thumbs.db`、`desktop.ini`、`~$*`、`*.tmp`、`*.__wugan_case_tmp__`；`.obsidian/workspace*.json`（含 `workspace.json` / `workspace-mobile.json`）；`.obsidian/plugins/wugan-sync/**`（整个插件目录，含 `data.json`，保持凭据隔离红线）。
2. **`.obsidian` 其他路径**：默认全部忽略；仅当 `syncObsidianConfig === true` 且命中白名单时放行：
   - 精确文件：`.obsidian/app.json`、`.obsidian/appearance.json`、`.obsidian/hotkeys.json`、`.obsidian/community-plugins.json`、`.obsidian/core-plugins.json`；
   - 目录前缀：`.obsidian/snippets/`、`.obsidian/themes/`。
     命中白名单但又被第 1 条强制排除的路径始终拒绝。
3. **用户忽略规则**：规范化路径命中 `ignorePrefixes` 前缀（大小写不敏感）或 `ignoreSuffixes` 后缀则忽略。
4. **体积上限（本机）**：`effectiveLimit(path, size?)` 按平台计算——桌面端 `maxFileSizeMb`；移动端文本扩展名（`.md/.txt/.canvas` 等）用 `mobileMaxTextKb`，其余附件用 `mobileMaxAttachmentMb`。入站 put 可直接按 `blob.plainSize` 判断，出站按磁盘文件 `size`/`read().data.length` 判断。

### 3.3 同步语义与安全

- **出站**：`VaultAdapter.list()`、`watch()` 与 `publishChunk` 使用同一 `ignored(path)` / 限额判断；被排除路径不产生 commit。
- **入站**：`applyCommit` 对命中忽略或超过本机限额的路径**不写磁盘**，但仍把该 op 记入本地状态表（保持因果折叠、rename、快照与未来取消忽略后可物化）。此判断通过 `Disk` 可选方法 `ignored(path)` / `exceedsLimit(size, path?)` 完成，纯内存测试 Disk 未实现时保持原行为。对 `.obsidian` 路径不再一律抛错，而是依据 `Disk.ignored` 决定；若 Disk 未提供 `ignored` 则继续按旧安全行为拒绝。
- **避免误删**：开启新忽略规则后，`Cycle` 的初始/增量扫描不得把“因忽略而看不到”的已同步路径当作本地删除来推送；只有允许范围内的磁盘文件缺失才产生 delete。
- **重新放行**：设置变更后调用 `engine.reconcileScope(signal)`，对现在允许但磁盘不存在、且无未解决 local-held 冲突的 `state.files` 条目按需拉取并写回磁盘。
- `VaultAdapter.apply` 仍拒绝向被排除路径写入（本地保护），避免远端历史中的旧路径绕过当前范围。

## 4. 功能三：设备管理与 v2 安全 GC

### 4.1 设备档案与退休墓碑（新加密元数据对象）

为避免改变既有 `DeviceHead` 的 JSON 结构与破坏旧客户端，新增两个元数据对象（18B 信封 + `metaKey` 加密）：

- 设备档案：`wugan/devices/<deviceId>.json.gz.enc`（objectType `6`）
  `{ formatVersion: 1, vaultId, deviceId, name?: string(≤64), platform?: string(≤32), updatedAtMs }`
  仅由设备自己写入（覆盖更新）。
- 退休墓碑：`wugan/retired/<deviceId>.json.gz.enc`（objectType `7`）
  `{ formatVersion: 1, vaultId, deviceId, retiredAtMs, retiredBy }`
  任意已解锁设备可写入（createOnly 幂等；已存在则校验后复用）。`retiredBy` 不做信任授权，仅审计展示。

设备列表（跨设备聚合 `heads/` + `devices/` + `retired/`）：

- `lastActiveAtMs = head.updatedAtMs`；`status` 为 `retired`（存在墓碑或 head.status === "retired"）否则 `active`；
- 展示标签：`本机` / 用户昵称 / 平台可读名（windows→Windows 桌面、macos→macOS 桌面、linux→Linux 桌面、ios→iOS、android→Android），附加 `#xxxxxxxx` 短 ID；未知时显示「未知设备 #xxxxxxxx」，彻底替换 `设备 xxxxxxxx`。
- 新增 `DeviceModal` 命令「管理同步设备」与状态弹窗入口：显示设备列表、昵称（本机可编辑）、平台、最后活跃相对时间、状态；对非本机活跃设备提供两段确认「标记为遗失/淘汰（retired）」。
- **退休设备重新上线**：设备在推送前/初始化时检查自身墓碑；若存在则走已有 retired 轮换流程（必要时先生成快照，再 `SNAPSHOT_CATCHUP`，清理旧 outbox/salvage，签发新 `deviceId` 后继续），旧流不再复活。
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
  1. 通过 CAS 写入 `sweep` 并自增 `epoch`，同时持有本机同步锁；若已有未过期其他清扫则拒绝并提示稍后重试；清扫标记 TTL 默认 5 分钟、批间续期，结束/异常都 CAS 清除自身标记；
  2. 扫描 `heads/`、`snapshots/`、`commits/`、`blobs/`、`retired/` 及本地 `outbox`，重建可达集；`chunked` 必须展开 manifest 与全部 chunk；
  3. 候选：
     - 未被引用的 blob，且对象年龄 > 37 天；
     - 僵尸设备（>90 天且被最近 3 个有效快照覆盖）与退休设备（墓碑后 >7 天且被有效快照覆盖）的 head/commits；
     - 活跃/本机设备的过旧 commit：仅删除同时满足“早于 30 天”且“不在最近 1000 个 seq 内”的提交，并且要求存在有效快照覆盖到裁剪边界；裁剪后通过 CAS 更新该设备 head 的 `minRetainedSeq`（保留 `latestSeq`/`updatedAtMs`/状态字段；CAS 失败则放弃该设备的提交裁剪）；删除前仍需 `PreSweepRecheck`（heads ETag 变化或出现新设备立即中止）；
  4. 执行按批删除（单批 ≤500），遇错立即停止并由 `finally` 清除屏障；Dry-run 只读预览，不写状态、不删除；
  5. 提供测试用阈值覆盖参数（默认 30 天 / 1000 条 / 37 天 / 90 天 / 7 天），不暴露到 UI。
- 能力开关：设置页桌面端「手动清理」先 Dry-run 展示候选与字节数，二次确认后执行；移动端仍拒绝执行。

## 5. 测试与验收

- 功能一：删除记录按路径/时间筛选与恢复（原路径/副本）；历史 Diff 数据与 rename 链（A→B→C 及路径复用不串身份）；旧测试保持通过。
- 功能二：忽略前缀/后缀；`.obsidian` 默认关闭、开启后白名单放行且强制排除 `workspace*.json` 与 `plugins/wugan-sync/**`；移动端/桌面端体积上限；忽略不触发误删；取消忽略可物化；旧测试保持通过。
- 功能三：设备档案/墓碑读写与标签；退休标记幂等、本机拒绝；退休设备重连轮换；GC Dry-run 只读；执行删除 37 天孤立 blob、退休/僵尸设备、过旧 commit 与 `minRetainedSeq` 更新；`PreSweepRecheck` 并发写入中止；屏障期间发布端等待/代际变化后补传缺失 blob 并成功发布（模拟 GC 与 commit 上传竞态）。
- 全仓门禁：`pnpm typecheck && pnpm check && pnpm test && pnpm build` 全绿；`pnpm check` 仅允许既有 `tests/history.test.ts` 两条 `useTemplate` info。

## 6. 兼容与安全说明

- 新元数据对象使用独立 objectType（6/7/8）与加密载荷，旧客户端会忽略这些前缀，不读取也不会误删；新客户端读取旧仓库时缺失对象按空处理。
- 墓碑、设备档案、GC 状态均不含文件路径或正文；`data.json` 仍只存非敏感偏好，`deviceId`、云凭据与不可导出子密钥不进 `data.json`。
- 所有新增正则不含 lookbehind；`src/` 不引入 Node/Electron 模块；注释保持最小必要并编号。
