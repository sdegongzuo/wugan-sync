# AGENTS.md

# 区分目标和手段，永远以目标最最高核心

面向 AI 编程代理与开发者的仓库协作规范与任务清单。架构与协议细节以 `docs/design.md` 为唯一事实来源。

## 1. 项目概览

- **项目**：`wugan-sync`（「无感同步」）——跨桌面 Electron 与移动端 WebView 的 Obsidian 端到端加密同步插件。
- **运行环境**：Node.js 22+、`pnpm`；当前插件要求 Obsidian `>= 1.7.2`（`isDesktopOnly: false`）。
- **技术栈**：TypeScript 7（`strict`）、esbuild 0.28（输出单文件 CJS `main.js`）、Biome 2、Vitest + `fake-indexeddb`。

## 2. 强制工程红线（不可违背）

1. **零 Node.js / Electron 专属依赖**：`src/` 严禁引入 `fs`、`path`、`crypto`、`buffer` 等 Node 内置模块或 Electron API，仅使用标准 Web API 与 Obsidian API。路径 NFC 规范化必须调用 `canonicalPath.normalize("NFC")`（`String.prototype.normalize`），严禁引入 Node `path`。
2. **严格模块边界**：
   - `src/core/`：纯类型、错误、路径规范化、因果向量与编解码，**严禁导入 `obsidian`**。
   - `src/crypto/`：仅做 Web Crypto 加密/解密与分片编解码，**严禁接触网络或 Obsidian API**。
   - `src/remote/`：仅实现 `RemoteStore` 与 S3/OSS 适配，不包含同步业务逻辑。
   - `src/main.ts`：仅做依赖组装与 Obsidian 生命周期注册。
3. **多 Vault 隔离与凭据隔离**：
   - 所有本地存储与锁必须按 Obsidian `app.appId` 隔离（IndexedDB 库名 `wugan-sync-${app.appId}`、锁名 `wugan-sync:${app.appId}`、`localStorage` 降级前缀 `wugan-sync:${app.appId}:*`），严禁全局单库导致多 Vault 串台。
   - `deviceId`、S3 `accessKeyId`/`secretAccessKey`、以及 `extractable: false` 的派生子密钥 `contentKey`/`metaKey` **绝不能写入 `.obsidian/plugins/wugan-sync/data.json`**。
4. **加密信封与改密约束**：
   - 所有加密对象统一采用 **18B 明文头二进制信封**（`magic(4B: "WGN1") || objectType(1B) || flags(1B) || nonce(12B) || ciphertext || tag(16B)`），所有 AEAD nonce 统一 96-bit（12B），`blobId = SHA-256(完整存储对象字节)`。
   - 信封加密使用随机 32B `vaultMasterKey` + `PBKDF2-SHA256`（600k）包裹 `wrappedMasterKey` + `keyCheck`；日常仅存不可导出子密钥（老 WebView 不支持 IDB 存 `CryptoKey` 时降级内存驻留），**改密强制要求输入旧口令 + 新口令**临时解包重包后立即清零原字节。
   - v1 不引入 Argon2id WASM Worker；空桶初始化 `vault.json` 通过 `put(..., { createOnly: true })` 按 provider 映射（S3/R2 `If-None-Match: *`，阿里云 OSS `x-oss-forbid-overwrite: true`），不支持时回读校验 `vaultId` 兜底。
5. **大文件独立分片与 Outbox 幂等**：
   - 明文 `> 4 MiB` 必须拆分为独立 4 MiB 加密分片对象 + 加密 `ChunkManifest`；单次 `requestUrl` 负载严格 `<= 4 MiB + 34 B`，**不使用 S3 Multipart Upload**。
   - `OutboxEntry` 持久化 16B `fileSeedBase64`，通过 `HKDF-SHA256` 确定性派生 12B `manifestNonce` 与各 `chunkNonce(i)`，确保崩溃重启后 `blobId` 比特级一致。
6. **本地状态与兼容约束**：
   - 每个 Vault 的 IndexedDB 仅保留 5 张表（`meta`、`files`、`pending`、`outbox`、`textBaseCache`）；`textBaseCache` 仅 gzip 缓存本机 Markdown 文本基线（20–50 MiB LRU），**不缓存二进制附件，不建 `blobsMeta` 表，不维护独立 Lamport 时钟**。
   - 严禁使用正则 lookbehind（`(?<=...)`，iOS < 16.4 报错）；`Intl.Segmenter` 与 `navigator.locks` 必须做特性检测并提供降级路径（TTL 租约锁 / 标点切分）。
7. **冲突与编辑器安全**：
   - 路径强制 NFC 规范化并维护 `foldPath` 索引；支持 0 篇笔记（空库）起步；v1 不同步空文件夹、默认忽略 `.obsidian/**`。
   - 并发删除与修改遵循 **Modify > Delete**；**绝不向活跃编辑器插入 `<<<<<<<`**；输入法组合（IME）期间绝不覆盖文档。
8. **v1 只增不删**：v1 严禁开启自动后台 GC；仅在 M3 实现桌面端手动 Dry-run 与带「全量现存 commit 扫描 + `PreSweepRecheck` 屏障」的清理命令。
9. 代码注释最小必要原则，并且要编号，如无必要，不准注释

## 3. 常用命令与验收门禁

```bash
pnpm typecheck   # TypeScript 严格类型检查
pnpm check       # Biome lint + format 检查
pnpm test        # Vitest 单元测试与多设备仿真
pnpm build       # 生产构建输出 main.js
```

**任务完成标准**：每完成一个子任务，必须保证 `pnpm typecheck && pnpm check && pnpm test && pnpm build` 全绿，并同步勾选下方任务状态。

## 4. 实施任务清单（按顺序推进）

### M0：脚手架与纯核心底座（不依赖 Obsidian 运行时）

- [x] **M0.1 脚手架、版本对齐与测试基建**
  - 统一 `manifest.json`（`minAppVersion: "1.5.0"`）与 `versions.json`（`{"0.1.0": "1.5.0"}`），补齐 `LICENSE` 版权人并清理 `README.md` 过期作者待办。
  - 安装 `vitest`、`fake-indexeddb`（devDependencies），在 `package.json` 增加 `"test": "vitest run"` 并配置 `vitest.config.ts`。
- [x] **M0.2 核心类型、路径规范化与因果向量（`src/core/`）**
  - 定义 `VaultMeta`、`DeviceHead`、`Commit`、`BlobRef`（`single | chunked`）、`ChunkManifest`、`Op`、`OutboxEntry` schema 与运行时校验。
  - 实现 `normalizeSyncPath()`（`/` 分隔、拒绝 `..` 与控制字符、`canonicalPath.normalize("NFC")`、`foldPath`）。
  - 实现 `seen` 因果向量比较（`happensBefore`、`isConcurrent`、`mergeMax`）与 `(createdAtMs, deviceId)` tie-breaker。
  - 验收：补齐边界单测（空库、macOS NFD 路径、非法路径、并发向量）。
- [x] **M0.3 信封加密、18B 二进制信封与 HKDF 分片 AEAD（`src/crypto/`）**
  - 实现 `PBKDF2-SHA256`（600k）、`HKDF-SHA256`、`wrappedMasterKey` 加解包、`keyCheck` 校验与「旧口令 + 新口令」零迁移改密（`rekeyMasterKey`，用完清零原始字节）。
  - 实现 18B 明文头二进制信封（`WGN1` + `objectType` + `flags` + 12B `nonce`）、16B `fileSeed` HKDF 派生确定性 12B `manifestNonce`/`chunkNonce(i)`，以及单对象（`<= 4 MiB`）与 4 MiB 独立分片 + `ChunkManifest` 严格 AAD 编解码。
  - 实现 `CompressionStream("gzip")` / `DecompressionStream("gzip")` 元数据编解码。
  - 验收：固定测试向量单测覆盖 18B 信封/12B nonce/AAD、错误口令立即识别、篡改分片序号/长度/AAD 必报错、旧/新口令改密不重传数据。
- [x] **M0.4 按 `app.appId` 隔离的 IndexedDB 状态存储与凭据隔离（`src/local/state-store.ts`）**
  - 实现 `wugan-sync-${app.appId}` 5 张表（`meta`、`files` 含 `foldPath` 索引、`pending`、`outbox`、`textBaseCache` 本机有界 LRU）。
  - 实现启动加载 `files` 到内存 Map、运行期 write-through 与单 `readwrite` 事务批量提交。
  - 实现设备本地私有凭据、`deviceId` 与 `extractable: false` 子密钥存储（老 WebView 不支持 IDB 存 `CryptoKey` 时降级内存驻留），与 `data.json` 彻底隔离。
  - 验收：`fake-indexeddb` 单测覆盖多 Vault（不同 `app.appId`）隔离、事务提交、LRU 淘汰、schema 迁移与凭据隔离。

### M1：S3/OSS 适配器与最小端到端同步

- [x] **M1.1 `RemoteStore` 接口与内存假远端（`src/remote/`）**
  - 定义 `RemoteStore`（`list` 含 `startAfter`、`head`、`get` 含 `etag`、`put` 含 `createOnly`、`delete`，均支持 `AbortSignal`）。
  - 实现 `FakeRemoteStore`（支持模拟 `createOnly` 并发竞争、ETag、分片中断、429/503 重试与故障注入）。
- [x] **M1.2 S3 / OSS 兼容适配器（`src/remote/s3-store.ts`）**
  - 基于 Obsidian `requestUrl` 实现 SigV4 签名（HTTPS 支持 `UNSIGNED-PAYLOAD` 自动回退）、Virtual-Hosted Style（阿里云 OSS）、`createOnly` 按 provider 映射（S3/R2 `If-None-Match: *`，OSS `x-oss-forbid-overwrite: true`）、`Cache-Control: no-cache`（heads/snapshots/vault.json）、`DeleteObjects` 带 `Content-MD5`。
  - 指数退避 + 抖动重试；上传并发双车道（小文件 16，大文件分片桌面 4 / 移动 2）。
- [x] **M1.3 空库初始化与基础推送/拉取闭环（`src/sync/`）**
  - 实现 `vault.json` 防脑裂初始化（`createOnly: true` + 回读 `vaultId` 兜底），支持 0 篇笔记空库冷启动。
  - 实现推送（blob/分片 → manifest → commit → head）与拉取（List `heads/` ETag 比对 → `StartAfter` 连续拉取 commit → 落盘后推进 `seen`）。
  - 验收：基于 `FakeRemoteStore` 跑通空库起步、小文件与 `> 4 MiB` 大文件双端同步、无变更探针 0 次 IDB 写入。

### M2：冲突合并、崩溃恢复与活跃编辑器保护

- [x] **M2.1 Outbox 确定性崩溃恢复（`src/sync/outbox.ts`）**
  - 实现 `Preparing -> BlobsUploaded -> CommitUploaded -> HeadUploaded -> Ack` 状态机。
  - 在 `Preparing` 落盘 `fileSeedBase64`、`targetBlobIds` 与 `uploadedIndices`，崩溃重启复用 `fileSeedBase64` 经 HKDF 派生相同 nonce，保证分片与 manifest `blobId` 比特级幂等续传；远端同 `seq` hash 不一致时停机报错。
- [x] **M2.2 分层冲突合并与跨平台裁决（`src/sync/conflict-resolver.ts`）**
  - 安装 `node-diff3`，实现 L0（快进）→ L1（行级）→ L2（无 lookbehind 捕获组 `split(/([。！？；.!?;，,\n])/)` + `Intl.Segmenter` 特性检测二次合并，附 Frontmatter/代码围栏/表格列数安全护栏）→ L3（硬冲突双保留 `.conflict-<deviceId>-<时间>.md`）。
  - 实现 **Modify > Delete** 裁决、`rename` vs `modify` 裁决、以及大小写不敏感 FS 的两步大小写重命名与并发大小写碰撞裁决。
- [x] **M2.3 活跃编辑器保护与 Vault 适配（`src/local/vault-adapter.ts`）**
  - 接入 Obsidian Vault 事件与 `.obsidian/**` 默认忽略规则。
  - 实现 2 秒打字冷却、IME 组合期间禁止覆写、`vault.process()` 保留光标位置。
  - 验收：3 设备并发仿真测试 0 丢字、无 lookbehind 正则静态/单测验证、中文长段落无感合并、分片各阶段注入崩溃均可保证 `blobId` 比特级幂等续传。

### M3：因果快照、超窗口降级追赶与手动安全 GC

- [x] **M3.1 因果快照与 `SNAPSHOT_CATCHUP`（`src/sync/snapshot-manager.ts`）**
  - 实现每 200 commit 或 24 小时后台生成全量快照，按因果 `seen` 覆盖度 + 确定性 tie-breaker `(createdAtMs DESC, deviceId ASC, contentHash ASC)` 选择有效快照。
  - 实现 `localSeen[d] < remoteHead[d].minRetainedSeq - 1` 触发的 `SNAPSHOT_CATCHUP` 状态机（`SelectSnapshot -> ReconcileVault -> CommitCatchupState -> ResumeIncremental`）。
- [x] **M3.2 僵尸 Head 清理与手动安全 GC（`src/sync/gc-manager.ts`）**
  - 实现无锁安全 GC 状态机（`SnapshotHeadsT0 -> BuildReachableSet` 遍历**全部现存 commit** 并展开 `ChunkManifest` `-> ScanCandidates >37天 -> PreSweepRecheck` 发现任意 head 变更立即中止 `-> ExecuteSweep`），默认仅支持 Dry-run 与桌面端手动触发。
  - 实现超 90 天且已被最新 3 个有效快照覆盖的僵尸设备 Head 清理及超期复活兜底。
  - 验收：仿真超 30 天离线设备复活、僵尸设备重连、GC 期间并发写入触发 `PreSweepRecheck` 安全中止。

### M4：调度器、UI 与完整交付

- [x] **M4.1 单机互斥调度与移动端生命周期（`src/sync/scheduler.ts`）**
  - 实现 `navigator.locks?.request("wugan-sync:" + app.appId, ...)` + 不支持时的 IndexedDB/`localStorage` TTL 租约锁降级；可见时 `modify` 600ms（最长 10s）与结构变更 400ms 防抖。
  - [x] 桌面窗口隐藏后本地变更触发同步，防抖 3s（最长 15s），网络故障或锁忙退避重试，无变更不轮询。
  - 实现前台墙钟差探针（3s 冷却）、移动端 `visibilitychange(hidden)`/`pagehide` 触发 `AbortController` 温和中止、`online` 延迟 1s 重放与后台指数退避（60s → 3m → 10m）。
- [x] **M4.2 设置页、状态栏与改密流程（`src/ui/` & `src/main.ts`）**
  - 实现 S3/OSS 配置页（含 provider 选项与本地隔离凭据存储）、密码解锁与「旧口令 + 新口令」信封改密弹窗、状态栏（`✓ 已同步` / `☁ 待同步 N` / `⟳ 同步中` / `⚠ 需处理`）及命令面板（立即同步、全量校验快照、云端存储分析与手动清理（先预览））。
  - [x] 桌面端隔离双库自动化 E2E 实测固化（`pnpm test:e2e:obsidian`）：同步、分片大文件、切窗焦点对齐、连续打字与中文 IME 保护、硬冲突收件箱解决、在线改密、历史/回收站/设备/清理预览与隔离桶确认删除、WebDAV 双库、`dist/export.mjs` 三方 SHA-256 一致及 `data.json` 零敏感字段。
  - [x] 一键视觉截图验收（`pnpm test:e2e:visual`），桌面与手机竖屏模拟见 [E2E 指南](docs/e2e.md#4-一键视觉截图-e2e-验收)。
  - [ ] 补验移动端实机切前台 < 1s 对齐、打字不卡顿、iOS 切后台无挂死及 `data.json` 零敏感字段。
- [x] **M4.3 云端历史版本浏览与恢复（只读扫描）**
  - 命令面板「查看当前笔记云端历史版本」扫描全部 `commits/` 中该路径的 put/rename/delete 记录，按时间倒序解密预览，可恢复为副本或覆盖当前文件（复用现有 `put` 提交，不改变同步协议）。

### M5（可选后续）

- [x] WebDAV 适配器（实现同一 `RemoteStore` 接口）
- [x] 独立只读导出工具（将远端加密仓库导出为本地明文目录）
- [x] v2 自动后台 GC（独立实验构建，默认关闭，v1 稳定运行后按需启用）

### M6：v2 功能（云端回收站、同步范围控制、设备管理与安全 GC）

- [x] 云端回收站与历史版本增强（删除记录筛选与恢复门禁、时钟回拨因果排序、rename 链溯源）
- [x] 同步范围控制（前缀/后缀忽略、`.obsidian` 白名单与永久保护、体积上限、跳过记录与 reconcile；Cycle 每轮 reconcile 后统一跳过剩余 skip；入站本地超限保留物化基线；持久化隔离映射扁平化到最终原始路径、目录 rename/delete 迁移、持久化失败禁止出站且重启校验映射目标存在（完整性阻断独立且不由无关写入解除、Cycle 入口先检查阻断）；下载前后哈希复核；`commitSent` 冻结 outbox 序号保护与旧 schema 行/旧 Preparing 冻结字节保守恢复）
- [x] 设备管理（档案/墓碑、最后在线与最后发布区分、墓碑失败保留 outbox、发布前退休复核与轮换；在线状态低频登记刷新）
- [x] v2 安全 GC 协议与桌面端只读预览，真实清扫见 #03 B。

### v2.x 前置任务

- [x] E01 隐藏文件扫描失败保护、写入版本校验及并发变更补扫。
- [x] E02 本地索引重置、解绑远端及解除隔离阻断。
- [x] E03 配置迁移兼容同步范围规则，清理入口默认先预览。
- [x] E04 实现分片和多文件有界并发，移动端实机验收仍见 M4.2。
- [x] E05 协议演进与过渡版本规则见 `docs/design.md` 第 5 节。

### v3.0

- [x] #01 批量删除及修改确认、本地恢复、入站删除确认与提醒开关。
- [x] #02 未同步与跳过诊断、单文件放行和文件右键快捷操作。
- [x] #03 A 云端文件对象占用分析与大文件排名，仅预览。
- [x] #03 B 桌面端手动远端清理底层状态机（预览绑定、输入确认、租约复核、归档追赶和中止保护）；0.2.1 起对外仅开放 Dry-run 只读预览与存储分析，真实删除待迟到请求竞态闭环后开放。后续规划见 [开发进度与候选功能](docs/feature-backlog.md)。
- [x] #07 分平台选择基础配置与社区插件 data.json，逐插件授权和凭据风险提示。
