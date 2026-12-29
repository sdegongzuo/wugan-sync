# AGENTS.md

面向 AI 编程代理与开发者的仓库协作规范与任务清单。架构与协议细节以 `docs/design.md` 为唯一事实来源。

## 1. 项目概览

- **项目**：`wugan-sync`（「无感同步」）——跨桌面 Electron 与移动端 WebView 的 Obsidian 端到端加密同步插件。
- **运行环境**：Node.js 22+、`pnpm`；目标插件环境 Obsidian `>= 1.5.0`（`isDesktopOnly: false`）。
- **技术栈**：TypeScript 7（`strict`）、esbuild 0.28（输出单文件 CJS `main.js`）、Biome 2、Vitest + `fake-indexeddb`。

## 2. 强制工程红线（不可违背）

1. **零 Node.js / Electron 专属依赖**：`src/` 严禁引入 `fs`、`path`、`crypto`、`buffer` 等 Node 内置模块或 Electron API，仅使用标准 Web API 与 Obsidian API。
2. **严格模块边界**：
   - `src/core/`：纯类型、错误、路径规范化、因果向量与编解码，**严禁导入 `obsidian`**。
   - `src/crypto/`：仅做 Web Crypto 加密/解密与分片编解码，**严禁接触网络或 Obsidian API**。
   - `src/remote/`：仅实现 `RemoteStore` 与 S3/OSS 适配，不包含同步业务逻辑。
   - `src/main.ts`：仅做依赖组装与 Obsidian 生命周期注册。
3. **凭据与身份隔离**：`deviceId`、S3 `accessKeyId`/`secretAccessKey`、以及 `extractable: false` 的 `CryptoKey` **绝不能写入 `.obsidian/plugins/wugan-sync/data.json`**（只存设备本地 IndexedDB / `localStorage`）。
4. **加密协议约束**：
   - 采用信封加密（随机 32B `vaultMasterKey` + `PBKDF2-SHA256` 600,000 次派生 `kek` 包裹 `wrappedMasterKey` + `keyCheck` 校验块 + `HKDF-SHA256` 派生 `contentKey`/`metaKey`）。
   - v1 不引入 Argon2id WASM Worker；所有对象使用标准 `AES-256-GCM` + 随机 96-bit nonce + 严格 AAD 绑定。
   - 空桶初始化 `vault.json` 必须使用 `If-None-Match: *`（不支持时回读校验 `vaultId` 防脑裂）。
5. **大文件独立分片**：明文 `> 4 MiB` 必须拆分为独立 4 MiB 加密分片对象 + 加密 `ChunkManifest`；单次 `requestUrl` 负载严格 `<= 4 MiB + 28 B`，**不使用 S3 Multipart Upload**。
6. **本地状态约束**：IndexedDB 数据库 `wugan-sync` 仅保留 5 张表（`meta`、`files`、`pending`、`outbox`、`textBaseCache`）；`textBaseCache` 仅 gzip 缓存 Markdown 文本（20–50 MiB LRU），**不缓存二进制附件，不建 `blobsMeta` 表，不维护独立 Lamport 时钟**。
7. **冲突与编辑器安全**：
   - 路径强制 NFC 规范化并维护 `foldPath` 索引；支持 0 篇笔记（空库）起步；v1 不同步空文件夹、默认忽略 `.obsidian/**`。
   - 并发删除与修改遵循 **Modify > Delete**；**绝不向活跃编辑器插入 `<<<<<<<`**；输入法组合（IME）期间绝不覆盖文档。
8. **v1 只增不删**：v1 严禁开启自动后台 GC；仅在 M3 实现桌面端手动 Dry-run 与带 `PreSweepRecheck` 屏障的清理命令。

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

- [ ] **M0.1 脚手架与测试基建**
  - 更新 `manifest.json`（`minAppVersion` 提升至 `"1.5.0"`，补全作者信息）与 `LICENSE`。
  - 安装 `vitest`、`fake-indexeddb`（devDependencies），在 `package.json` 增加 `"test": "vitest run"` 并配置 `vitest.config.ts`。
- [ ] **M0.2 核心类型、路径规范化与因果向量（`src/core/`）**
  - 定义 `VaultMeta`、`DeviceHead`、`Commit`、`BlobRef`（`single | chunked`）、`ChunkManifest`、`Op`、`OutboxEntry` schema 与运行时校验。
  - 实现 `normalizeSyncPath()`（`/` 分隔、拒绝 `..` 与控制字符、Unicode NFC、`foldPath`）。
  - 实现 `seen` 因果向量比较（`happensBefore`、`isConcurrent`、`mergeMax`）与 `(createdAtMs, deviceId)` tie-breaker。
  - 验收：补齐边界单测（空库、macOS NFD 路径、非法路径、并发向量）。
- [ ] **M0.3 信封加密与分片 AEAD（`src/crypto/`）**
  - 实现 `PBKDF2-SHA256`（600k）、`HKDF-SHA256`、`wrappedMasterKey` 加解包、`keyCheck` 校验与零迁移改密（`rekeyMasterKey`）。
  - 实现 `AES-256-GCM` 单对象（`<= 4 MiB`）与 4 MiB 独立分片 + `ChunkManifest` 加解密，严格绑定 `formatVersion + vaultId + nonce + chunkIndex + totalChunks` AAD。
  - 实现 `CompressionStream("gzip")` / `DecompressionStream("gzip")` 元数据编解码。
  - 验收：固定测试向量单测、错误口令立即识别、篡改分片序号/长度/AAD 必报错、改密不重传数据验证。
- [ ] **M0.4 IndexedDB 状态存储与凭据隔离（`src/local/state-store.ts`）**
  - 实现 `wugan-sync` 数据库 5 张表（`meta`、`files` 含 `foldPath` 索引、`pending`、`outbox`、`textBaseCache` 有界 LRU）。
  - 实现启动加载 `files` 到内存 Map、运行期 write-through 与单 `readwrite` 事务批量提交。
  - 实现设备本地私有凭据与 `deviceId` / `extractable: false` `CryptoKey` 存储层（与 `data.json` 彻底隔离）。
  - 验收：`fake-indexeddb` 单测覆盖事务提交、LRU 淘汰、schema 迁移与凭据隔离。

### M1：S3 适配器与最小端到端同步

- [ ] **M1.1 `RemoteStore` 接口与内存假远端（`src/remote/`）**
  - 定义 `RemoteStore`（`list` 含 `startAfter`、`head`、`get` 含 `etag`、`put` 含 `ifNoneMatch: "*"`、`delete`，均支持 `AbortSignal`）。
  - 实现 `FakeRemoteStore`（支持模拟并发初始化、ETag、分片中断、429/503 重试与故障注入）。
- [ ] **M1.2 S3 / OSS 兼容适配器（`src/remote/s3-store.ts`）**
  - 基于 Obsidian `requestUrl` 实现 SigV4 签名（HTTPS 支持 `UNSIGNED-PAYLOAD` 自动回退）、Virtual-Hosted Style（阿里云 OSS）、`Cache-Control: no-cache`（heads/snapshots/vault.json）、`DeleteObjects` 带 `Content-MD5`。
  - 指数退避 + 抖动重试；上传并发双车道（小文件 16，大文件分片桌面 4 / 移动 2）。
- [ ] **M1.3 空库初始化与基础推送/拉取闭环（`src/sync/`）**
  - 实现 `vault.json` 防脑裂初始化（`If-None-Match: *` + 回读 `vaultId` 兜底），支持 0 篇笔记空库冷启动。
  - 实现推送（blob/分片 → manifest → commit → head）与拉取（List `heads/` ETag 比对 → `StartAfter` 连续拉取 commit → 落盘后推进 `seen`）。
  - 验收：基于 `FakeRemoteStore` 跑通空库起步、小文件与 `> 4 MiB` 大文件双端同步、无变更探针 0 次 IDB 写入。

### M2：冲突合并、崩溃恢复与活跃编辑器保护

- [ ] **M2.1 Outbox 确定性崩溃恢复（`src/sync/outbox.ts`）**
  - 实现 `Preparing -> BlobsUploaded -> CommitUploaded -> HeadUploaded -> Ack` 状态机。
  - 在 `Preparing` 落盘 `nonceBase64`、`targetBlobIds` 与 `uploadedIndices`，崩溃重启复用同一 `nonce` 保证 `blobId` 比特级幂等与分片断点续传；远端同 `seq` hash 不一致时停机报错。
- [ ] **M2.2 分层冲突合并与跨平台裁决（`src/sync/conflict-resolver.ts`）**
  - 安装 `node-diff3`，实现 L0（快进）→ L1（行级）→ L2（中英文句读标点 + `Intl.Segmenter` 词级二次合并，附 Frontmatter/代码围栏/表格列数安全护栏）→ L3（硬冲突双保留 `.conflict-<deviceId>-<时间>.md`）。
  - 实现 **Modify > Delete** 裁决、`rename` vs `modify` 裁决、以及大小写不敏感 FS 的两步大小写重命名与并发大小写碰撞裁决。
- [ ] **M2.3 活跃编辑器保护与 Vault 适配（`src/local/vault-adapter.ts`）**
  - 接入 Obsidian Vault 事件与 `.obsidian/**` 默认忽略规则。
  - 实现 2 秒打字冷却、IME 组合期间禁止覆写、`vault.process()` 保留光标位置。
  - 验收：3 设备并发仿真测试 0 丢字、中文长段落无感合并、各阶段注入崩溃均可幂等续传。

### M3：因果快照、超窗口降级追赶与手动安全 GC

- [ ] **M3.1 因果快照与 `SNAPSHOT_CATCHUP`（`src/sync/snapshot-manager.ts`）**
  - 实现每 200 commit 或 24 小时后台生成全量快照，按因果 `seen` 覆盖度选择有效快照。
  - 实现 `localSeen[d] < remoteHead[d].minRetainedSeq - 1` 触发的 `SNAPSHOT_CATCHUP` 状态机（`SelectSnapshot -> ReconcileVault -> CommitCatchupState -> ResumeIncremental`）。
- [ ] **M3.2 僵尸 Head 清理与手动安全 GC（`src/sync/gc-manager.ts`）**
  - 实现无锁安全 GC 状态机（`SnapshotHeadsT0 -> BuildReachableSet` 展开 `ChunkManifest` `-> ScanCandidates >37天 -> PreSweepRecheck` 发现任意 head 变更立即中止 `-> ExecuteSweep`），默认仅支持 Dry-run 与桌面端手动触发。
  - 实现超 90 天且已被最新 3 个有效快照覆盖的僵尸设备 Head 清理及超期复活兜底。
  - 验收：仿真超 30 天离线设备复活、僵尸设备重连、GC 期间并发写入触发 `PreSweepRecheck` 安全中止。

### M4：调度器、UI 与完整交付

- [ ] **M4.1 单机互斥调度与移动端生命周期（`src/sync/scheduler.ts`）**
  - 接入 `navigator.locks` 防止多窗口/重入并发；实现 `modify` 1.2s（最长 15s）与结构变更 500ms 防抖。
  - 实现前台墙钟差探针（3s 冷却）、移动端 `visibilitychange(hidden)`/`pagehide` 触发 `AbortController` 温和中止、`online` 延迟 1s 重放与后台指数退避（60s → 3m → 10m）。
- [ ] **M4.2 设置页、状态栏与改密流程（`src/ui/` & `src/main.ts`）**
  - 实现 S3/OSS 配置页（凭据走本地隔离存储）、密码解锁/信封改密弹窗、状态栏（`✓ 已同步` / `☁ 待同步 N` / `⟳ 同步中` / `⚠ 需处理`）及命令面板（立即同步、全量校验快照、手动清理 Dry-run）。
  - 验收：桌面 + 移动端实机验证切前台 < 1s 对齐、打字不卡顿、`data.json` 零敏感字段。

### M5（可选后续）

- [ ] WebDAV 适配器（实现同一 `RemoteStore` 接口）
- [ ] 独立只读导出工具（将远端加密仓库导出为本地明文目录）
- [ ] v2 自动后台 GC（在 v1 稳定运行后按需启用）
