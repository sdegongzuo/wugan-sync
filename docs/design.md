# 无感同步：全新同步架构设计（v1）

> 本文是「无感同步」Obsidian 插件的 v1 同步架构与协议设计。

## 1. 目标与边界

面向个人 Obsidian 知识库（0–30,000+ 篇笔记，从空库起步到大型知识库，2–5 台设备），运行在桌面 Electron 与移动端 WebView。当前插件要求 Obsidian 1.7.2 及以上，最低版本由 `manifest.json` 和 `versions.json` 记录。

| 场景               | 目标体验                          | 设计手段                                          |
| :----------------- | :-------------------------------- | :------------------------------------------------ |
| 空库冷启动         | 0 篇笔记即可初始化，秒级就绪      | 幂等 `vault.json` 初始化 + 空快照/空流支持        |
| 保存一篇笔记       | 约 150–300ms 内静默上传           | 停笔 600ms / 失焦即推 + 不可变 blob + 设备提交流  |
| 切回 Obsidian      | 约 500ms 内看到其他设备的最新改动 | 切回零冷却探针 + 活跃期 10s 轻量 `heads/` 探针    |
| 没有变化时         | 1 次轻量 List，不下载正文         | 只比较每台设备 `head.json` 的 ETag                |
| 打字               | 不卡顿、不跳光标                  | 仅文字输入触发短保护 + `vault.process()` 原子写回 |
| 断网写作           | 不弹错，联网后自动补齐            | 持久化 pending 队列 + `online` 重放               |
| 两端同时改同一文件 | 不丢字、不污染目录、一键解决      | 源头避撞 + 语义分层合并 + 零污染冲突收件箱与 Diff |

物理边界：对象存储没有服务端推送。单人跨设备切换可以做到无感；两台设备同时亮屏时，最低只能做到活跃期 10–15 秒的轻量探针。

## 2. 设计原则

1. **本地优先**：Obsidian 里的文件是唯一事实来源，远端只是可合并的副本。
2. **私有对象仓库**：远端不将笔记原样散落在桶根目录，而是采用插件自管理的私有对象仓库（内容寻址 blob/分片 + 设备提交流 + 快照）；如需人工浏览远端内容，后续可提供独立只读导出工具。
3. **不可变对象**：blob、分片、manifest、commit、snapshot 一旦写入就不修改；每台设备只覆盖自己的 `head.json`。
4. **单写者流**：每台设备只写自己的提交流，天然避开对象存储普遍缺少通用 `If-Match` 条件写的问题。
5. **内容寻址**：重命名/移动只改元数据，不传输正文。
6. **浏览器优先**：只使用 Web API 与 Obsidian API，不依赖 Node.js 内置模块，默认兼容移动端。
7. **失败可恢复**：先写分片/blob，再写 commit，最后更新 head；任何一步中断都不会破坏已提交状态。
8. **核心纯函数化**：协议、合并、状态转换不依赖 Obsidian，便于单元测试和多设备模拟。
9. **零信任远端与凭据隔离**：文件名、路径、正文默认全部端到端加密；设备 ID 与云存储密钥绝不落入 Vault 目录的 `data.json`，本地状态严格按 `app.appId` 隔离。

## 3. 技术选型（最新稳定方案）

| 领域        | 选型                                                                               | 原因                                                      |
| :---------- | :--------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| 语言        | TypeScript 7，`strict`                                                             | 最新原生编译器，类型安全、检查快                          |
| 构建        | esbuild 0.28，CJS 单文件 `main.js`                                                 | Obsidian 插件标准产物，构建快                             |
| 规范/格式化 | Biome 2                                                                            | 一体化 lint + format，速度快                              |
| 单元测试    | Vitest + fake-indexeddb                                                            | ESM/TS 原生、快、适合纯核心与 IndexedDB 测试              |
| 本地状态    | 原生 IndexedDB（按 `app.appId` 分库）+ 内存 write-through 索引 + Web Locks/租约锁  | 多 Vault 严格隔离、单事务批量写、防多实例并发             |
| 加密        | Web Crypto 原生 `AES-256-GCM` + `PBKDF2-SHA256`（600k）+ 信封加密（`HKDF-SHA256`） | 零 WASM/Worker 打包负担、iOS 零 OOM；预留 `argon2id` 扩展 |
| 压缩        | 原生 `CompressionStream("gzip")`                                                   | 只压缩 commit/snapshot 元数据与本地文本基线，不压缩正文   |
| 网络        | Obsidian `requestUrl` 优先，`RemoteStore` 抽象                                     | 避免 CORS，不依赖 Node 内置模块                           |
| 三方合并    | `node-diff3` + 无 lookbehind 句/词级二次合并（封装在 `ConflictResolver`）          | 兼容老 iOS WebView，兼顾中文长段落无感合并                |
| UI          | Obsidian 原生 DOM/Setting API                                                      | 无额外框架、移动端一致                                    |

目标运行环境：桌面 Electron + 移动端 WebView；不引入 Node.js 内置模块、不依赖 Electron 专属 API。

## 4. 总体架构

```mermaid
flowchart TD
    UI["Obsidian 生命周期 / 设置页 / 状态栏"] --> SCH["Scheduler 调度器 (Web Locks / 租约锁)"]
    SCH --> ENG["SyncEngine 同步引擎"]
    ENG --> LOC["LocalVaultAdapter 本地文件适配"]
    ENG --> STATE["StateStore (wugan-sync-<appId>)"]
    ENG --> CRYPTO["CryptoProvider (Web Crypto)"]
    ENG --> REMOTE["RemoteStore 接口"]
    REMOTE --> S3["S3 / OSS 兼容适配器 (OSS/R2/AWS/COS/MinIO)"]
    REMOTE --> WD["WebDAV 适配器 (后续)"]
    ENG --> CONFLICT["ConflictResolver 分层冲突合并"]
    ENG --> SNAP["SnapshotManager 快照/断层恢复"]
```

模块边界：

- `src/core/`：纯类型、错误、ID、路径规范化与因果向量工具，不导入 Obsidian。
- `src/local/`：Vault 事件监听、活跃编辑器保护、按 `app.appId` 隔离的本地 IndexedDB 状态与私有凭据存储。
- `src/crypto/`：KDF、信封加密、18B 二进制信封 AEAD、独立分片与确定性 nonce 派生，不接触网络。
- `src/remote/`：`RemoteStore` 接口 + S3/OSS 适配器，后续可替换成 WebDAV。
- `src/sync/`：commit 编解码、拉取/推送、分层冲突合并、快照/断层追赶、同步状态机。
- `src/ui/`：设置页、状态栏、Notice。
- `src/main.ts`：只做组装和生命周期注册。

## 5. 远端仓库格式

### v3+ 协议演进规则

当前 `VaultMeta`、`DeviceHead`、`Commit` 和本地 `OutboxEntry` 使用严格校验。即便新增字段在新客户端可选，旧客户端仍会拒绝整个对象。

1. 不得直接向 `vault.json`、`heads/*.json` 或现有提交写入新字段。新增能力优先使用 `wugan/` 下独立的对象前缀，缺少该前缀时沿用旧行为。新对象不得混入已有的枚举目录。
2. 加密元数据沿用 18 B 信封。现有 `MetadataType` 为 4（提交）、5（快照）、6（设备档案）、7（设备墓碑）、8（清理状态）、9（设备归档进度）。从 10 起递增分配，禁止复用。新增时同步登记前缀、类型、读写版本、可达性和保留策略，验证跨类型解密被拒绝。
3. 必须扩展已有 JSON 时，先单独发布只改读取端的过渡版本。仅在目标层级忽略未知字段，继续校验必填字段、值域和版本。写入端仍输出旧格式，覆盖插件和独立导出工具的互读测试。确认所有受支持的读取端兼容后，后续版本才可写新字段。过渡客户端重写对象时可能丢弃未知字段，影响正确性的状态必须独立保存。
4. 本地 Outbox 单独验证旧记录恢复与回滚。不得因新增字段重排已冻结的提交、改变其字节或复用已发送的序号。

远端根目录下的布局（`<remoteRoot>` 可由用户配置前缀）：

```text
<remoteRoot>/
└── wugan/
    ├── vault.json                              # 仓库元数据（含信封加密 wrappedMasterKey 与 keyCheck，创建后不覆盖）
    ├── vault-meta.ndjson                       # OSS 改密追加日志（仅 AppendObject 后端）
    ├── heads/
    │   └── <deviceId>.json                     # 旧协议/非追加后端的每设备 Head（单写者）
    ├── heads-log/
    │   └── <deviceId>.<000001..999999>.ndjson  # OSS 分代只追加 Head 日志（每设备只认最大代）
    ├── commits/
    │   └── <deviceId>/<000000000123>.json.gz[.enc] # 不可变提交批次（seq 12 位补零）
    ├── blobs/
    │   └── <blobId>                            # 不可变单对象、独立分片或 ChunkManifest
    └── snapshots/
        └── <snapshotId>.json.gz[.enc]          # 不可变全量快照
```

为什么把 head 放在 `heads/` / `heads-log/` 而不是 `devices/<id>/head.json`：List 一次前缀就能拿到所有设备的 Head 引用，不需要为每台设备单独 List 前缀。S3/R2/WebDAV 继续使用 `heads/<deviceId>.json`；OSS 仅支持 AppendObject，因此使用 `heads-log/` 分代日志，避免 PutObject 迟到覆盖。完整协议见 [OSS AppendObject 协议](oss-append-protocol.md)。

**OSS Upload 元数据**：`wugan/vault.json` 创建后永不覆盖；改密时追加 `wugan/vault-meta.ndjson`（每行 `{v:1,keyVersion>=2,meta,opId,updatedAtMs,updatedByDeviceId}`，新行以 `\n` 结尾），读取时先读日志，404 回退 `vault.json`（`keyVersion=1`）。超时后按 `opId` / `keyVersion` 回读核验，不盲重放；超时不取消已发出的请求，迟到写入仍可能占用原 position，故回读未确认生效时报“原请求最终结果未知”而非“未写入可重试”；并发追加以 `position` CAS 裁决并提示冲突。

### 5.1 `vault.json` 与空桶防脑裂初始化

公开可读的仓库说明，采用**信封加密（Envelope Encryption）**结构：

```ts
interface VaultMeta {
  formatVersion: 1;
  vaultId: string;
  crypto: null | {
    algorithm: "AES-256-GCM";
    kdf: "pbkdf2-sha256" | "argon2id"; // v1 默认 "pbkdf2-sha256"
    params: Record<string, number>; // 如 { iterations: 600000 }
    salt: string; // base64(16B)
    wrappedMasterKey: string; // base64(12B nonce || ct || 16B tag)，由 KEK 包裹随机 32B vaultMasterKey
    keyCheck: string; // base64(12B nonce || ct || 16B tag)，由 metaKey 加密 "wugan-key-check-v1"（AAD=vaultId）
  };
}
```

不包含明文密码、原始密钥、文件名或正文。

**空桶并发初始化防脑裂规则（按 Provider 适配条件创建）**：

1. 首次初始化空桶写入 `wugan/vault.json` 时，调用 `put(..., { createOnly: true })`：
   - AWS S3 / Cloudflare R2 / MinIO 等标准 S3 后端：映射为 `If-None-Match: *`；
   - 阿里云 OSS：映射为 `x-oss-forbid-overwrite: true`（S3 兼容端点如不支持 `If-None-Match: *` 则走 OSS 专用头）。
2. 若后端返回 `412 Precondition Failed` 或 `409 Conflict`（对象已存在），说明另一台设备已抢先初始化，本机立即 `GET wugan/vault.json` 并按云端配置校验口令。
3. 若后端不支持条件创建头，则降级为「先 `GET` 确认不存在 → `PUT` → 延迟 500ms 再 `GET` 回读校验 `vaultId`」作为最后防线；回读 `vaultId` 与本地不一致时，放弃本地刚生成的密钥并改用云端 `vault.json`。

### 5.2 设备 Head 与 OSS AppendObject 日志

每台设备只写自己的 head，永远不写其他设备的 head：

```ts
interface DeviceHead {
  formatVersion: 1;
  deviceId: string;
  latestSeq: number;
  minRetainedSeq: number;
  updatedAtMs: number;
  status?: "active" | "retired";
}
```

非追加后端继续使用 `heads/<deviceId>.json`，每次发布写入前校验设备身份、序号与清理边界，并用 `If-Match` 防止覆盖；其他设备探活只需要 List `heads/` 并比较 ETag，不需要下载任何笔记或日志。

OSS 使用 `heads-log/<deviceId>.<000001..999999>.ndjson`：每行是 `{v:1,head,kind:"publish"|"heal"|"migrate",opId,actorDeviceId?}`，单行 ≤ 1024 B 且以 `\n` 结尾，对象类型 `application/octet-stream`、`Accept-Encoding: identity`。每台设备只认最大代，追加时以 `position` 条件写入，迟到旧请求返回 409 被忽略；当前代达到 4 MiB 时切到 `gen+1, position=0`。真实 GC 禁用期间不删除旧代。旧仓库的 `heads/` 不删除，迁移状态机在首次升级时验证候选提交链后追加 `kind:"migrate"` 种子；本地 `seen/files/outbox` 保持不动，不重建也不重传。只读模式（版本控制门禁或只读导出）仍可通过 `legacy:"when-empty"` / `"missing"` 回退读取旧 `heads/` 且不写入日志。Head 回退检测保留：OSS 发起设备向自己最新代追加 `heal` 并回读校验，其他设备拒绝回退；日志被删除或覆盖为非追加对象时保守报错。测试中 `FakeRemoteStore.supportsAppendObject` 默认关闭，仅 OSS 专项测试开启。

### 5.3 Commit、路径规范与操作

每个 commit 是不可变对象，一次同步写一个或多个 commit，每个 commit 限制在 256 条 op 或 512KB 以内：

```ts
interface Commit {
  formatVersion: 1;
  vaultId: string;
  deviceId: string;
  seq: number;
  seen: Record<string, number>; // 因果向量：提交时已知的各设备最大 seq
  createdAtMs: number; // 仅用于展示与不可合并冲突的 tie-breaker
  ops: Op[];
  blame?: CommitBlame; // 可选内嵌行级设备归属（v1，详见 docs/line-blame.md；不占新 MetadataType、不新增远端前缀）
}

type BlobRef =
  | {
      kind: "single";
      blobId: string; // 加密模式为完整存储对象字节 SHA-256；明文模式为明文 SHA-256
      plainSha256: string;
      plainSize: number;
      cipherSize: number;
    }
  | {
      kind: "chunked";
      manifestBlobId: string; // 指向加密的 ChunkManifest 存储对象 SHA-256
      plainSha256: string;
      plainSize: number;
      chunkSize: number; // 固定 4 MiB
      chunkCount: number;
    };

type Op =
  | {
      kind: "put";
      path: string; // 规范化后的 NFC 路径
      blob: BlobRef;
      mtimeMs: number;
      baseBlob?: BlobRef;
    }
  | { kind: "delete"; path: string; baseBlob?: BlobRef }
  | { kind: "rename"; from: string; to: string; baseBlob?: BlobRef };
```

设计要点：

- **去掉独立 Lamport 时钟**：`seen` 向量时钟已完全覆盖因果偏序判断；仅在不可合并冲突需要确定性裁决（如大小写碰撞）时，以 `(createdAtMs, deviceId)` 作为 tie-breaker，减少跨重启状态维护。
- **v1 不同步空文件夹**：不定义 `mkdir` / `rmdir` op；删除目录下最后一个文件后按平台习惯保留或清理空父目录，避免各端目录树语义漂移。
- **可选 `Commit.blame`、`Snapshot.blame` 与 `contentCommit`**：详见 [行级设备归属设计](line-blame.md)。`Commit.blame` 直接内嵌在既有 Commit 加密信封中（64 KiB JSON 预算裁剪、单篇超 1024 origin 自动折叠为 `flag=4`），`put` 同时推进 `lastCommit` 与 `contentCommit`（含原 `put` 路径 `path`），纯 `rename` 仅推进 `lastCommit` 并写 0 字节归属。切钥认证根快照可携带自包含可选顶层字段 `Snapshot.blame`（与 `Commit.blame` 同构、共享 64 KiB/1024 origin 预算校验且与合法正文解耦安全降级，不改变 `filesManifestSha256`），将已核验的旧纪元精确归属转换为 `flag=3` + 原纪元标识（纪元 1 为 `"1"`，纪元 2+ 为 `fromEpochId`），确保彻底清理旧纪元对象后本机/fresh/join 仍可还原行归属。不占用新 `MetadataType`，不新增远端对象前缀。
- **路径规范化（`normalizeSyncPath`）**：所有写入 Commit、Snapshot 与 IndexedDB `files` 的路径必须：
  1. 统一分隔符为 `/`、去除首尾 `/`、拒绝 `..` 与控制字符；
  2. 强制执行 `canonicalPath.normalize("NFC")`（使用 `String.prototype.normalize`，严禁误用 Node `path` 模块），消除 macOS NFD 分解字符导致的幽灵重复文件；
  3. 在本地 `files` 表维护 `foldPath = canonicalPath.toLowerCase()` 二级索引，用于 macOS/Windows 大小写碰撞检测。

### 5.4 统一二进制加密信封与大文件独立分片

#### 统一加密对象二进制信封（18B 明文头，无循环依赖）

所有加密对象（`blob-single`、`blob-chunk`、`blob-manifest`、`commit`、`snapshot`）均采用同一套定长明文头格式，所有 AEAD nonce 统一为 **96-bit（12 字节）**：

```text
Offset  Size   Field
0       4B     magic       = ASCII "WGN1" (0x57 0x47 0x4E 0x31)
4       1B     objectType  = 0x01(blob-single) | 0x02(blob-chunk) | 0x03(blob-manifest) | 0x04(commit) | 0x05(snapshot)
5       1B     flags       = 0x00（预留位）
6       12B    nonce       = 该对象独立的 96-bit AES-256-GCM nonce（明文存放）
18      N B    ciphertext  = AES-256-GCM 密文
18+N    16B    tag         = AES-256-GCM 认证标签
```

- **对象 ID 定义**：加密模式下 `blobId = SHA-256(完整存储对象字节)`（包含 18B 明文头 + 密文 + 16B tag）；明文模式下 `blobId = SHA-256(明文字节)`。
- **AAD 严格绑定**（解密方先读取 18B 明文头取得 `nonce` 再构造 AAD，彻底消除循环依赖）：
  - v1 的 `encode` 按顺序直接拼接字节。字符串用 UTF-8，类型用 1 字节，序号和总数用 uint32BE，nonce 用原始 12 字节。SHA-256 摘要用小写十六进制表示。
  - `blob-single` / `blob-manifest` / `commit` / `snapshot`：`AAD = encode("WGN1", vaultId, objectType, nonce)`
  - `blob-chunk`：`AAD = encode("WGN1", vaultId, objectType, manifestNonce, chunkIndex, totalChunks, chunkNonce)`（其中 `manifestNonce` 取自 `ChunkManifest` 对象明文头 `[6..18)`，`chunkNonce` 取自当前分片对象明文头 `[6..18)`，防止分片被篡改、重排、截断或跨文件移植）。

#### 大文件独立内容寻址分片

为了避免 Obsidian `requestUrl` 全量 `ArrayBuffer` 缓冲导致移动端 OOM，并避开 S3 Multipart Upload 单片 ≥ 5 MiB 的协议下限：

- `SINGLE_BLOB_MAX_PLAIN_BYTES = 4 * 1024 * 1024`（4 MiB）。
- **明文 `<= 4 MiB`**：直接打包为 `objectType = 0x01` 单对象写入 `wugan/blobs/<blobId>`。
- **明文 `> 4 MiB`**：按 `4 MiB` 切分为独立分片，每片打包为 `objectType = 0x02` 写入 `wugan/blobs/<chunkBlobId>`；再将分片清单 `ChunkManifest` 用 `metaKey` 打包为 `objectType = 0x03` 写入 `wugan/blobs/<manifestBlobId>`：

```ts
interface ChunkManifest {
  formatVersion: 1;
  plainSha256: string;
  plainSize: number;
  chunks: Array<{
    index: number; // 0..chunkCount-1
    blobId: string; // 该分片完整存储对象字节的 SHA-256
    plainSize: number;
    cipherSize: number; // 含 18B 明文头与 16B tag
  }>;
}
```

- **单次请求体积封顶**：每次 `requestUrl` 传输严格不超过 `4 MiB + 34 B`（18B 明文头 + 16B tag），天然支持大文件按片断点续传。
- **不做跨设备去重，也不维护跨周期 `blobsMeta` 复用表**：加密模式坚持标准随机种子；重命名/移动由 `rename` op 保证零正文流量，同时根除「本地复用旧 blobId 撞上远端 GC 删除」的悬空指针竞态。

## 6. 同步协议

### 批量变更保护

自动同步与手动全量校验在推送前合计已跟踪文件的删除和修改。达到 20 个，或至少 5 个且超过已跟踪文件的 20% 时，先展示路径供确认。新增和重命名不计入。选择恢复时按本机已同步基线取回云端对象，落盘前复核本地内容。恢复期间将路径写入本库的 `meta.bulkRestore`，中断后剩余变更即使低于阈值也须再次确认。关闭弹窗会暂停本次会话的自动同步，点击立即同步重新检查。

入站按本轮因果折叠后的删除或追赶快照中的删除分别统计，沿用相同阈值。在应用前确认，关闭入站确认时仍显示提醒。

### 6.1 推送（本地保存 → 远端）

```mermaid
sequenceDiagram
    participant L as 本地 SyncEngine
    participant R as RemoteStore
    Note over L,R: 写入顺序：chunks/blob → manifest → commit → head
    par 并行上传新内容
        L->>R: PUT blobs/<blobId>（小文件并发 16；大文件分片：桌面 4 / 移动 2）
    end
    L->>R: PUT commits/<me>/<seq>.json.gz[.enc]
    R-->>L: 200
    L->>R: PUT heads/<me>.json
    R-->>L: 200
    L->>L: 单事务更新本地 seen/files 并清理 outbox/pending
```

关键规则：

- 先确保所有引用的 blob/分片及 manifest 已上传，再上传 commit，最后更新 head。
- 如果 commit 写完但 head 没更新：其他设备看不到该 commit，本机下次重试会复用同一 seq 重新写 commit/head；不会产生半提交状态。
- 如果 blob/分片写完但 commit 失败：只是产生孤儿对象，后续可由安全 GC 清理。
- 本地内容未变化的重命名只写 `rename` op，零正文上传。
- 推送前先检查其他设备 head 是否有同一路径的新并发修改；有则转入冲突处理，不盲写覆盖。

### 6.2 拉取（远端 → 本地）

```mermaid
sequenceDiagram
    participant L as 本地 SyncEngine
    participant R as RemoteStore
    L->>R: List heads/ (1 RTT)
    R-->>L: 各设备 head 的 ETag / 大小
    L->>R: 只 GET ETag 变化的 head
    R-->>L: latestSeq / minRetainedSeq
    alt localSeen[d] < minRetainedSeq - 1
        L->>L: 切换至 SNAPSHOT_CATCHUP 降级追赶
    else 连续区间可用
        L->>R: List commits/<d>/ (StartAfter) + GET seq > seen[d]
        R-->>L: commit 批次
    end
    L->>L: 按因果顺序应用 op，必要时按片 GET blob
    L->>L: 成功落盘后单事务更新 seen，失败则保持原 seen 重试
```

- `head` 的 ETag 没变就跳过该设备。
- 同一设备必须按 seq 连续拉取；用 `List commits/<deviceId>/` + `StartAfter`（12 位补零字典序）一次拿到缺口区间的 key，再按需 GET。
- 应用远端 op 时，先查本地 pending 队列和本地 base 版本；没有冲突才直接写盘。
- `seen` 只在本地文件成功落盘后推进，避免崩溃导致漏同步。

### 6.3 冷启动、超窗口降级追赶（`SNAPSHOT_CATCHUP`）与僵尸设备清理

- 任意设备每累计 200 个 commit 或每 24 小时，后台生成一次全量快照：`snapshots/<snapshotId>.json.gz[.enc]`，包含完整规范化文件表、`BlobRef` 和生成时的 `seen` 向量。
- 快照不可变；`snapshotId` 包含 `<createdAtMs>-<deviceId>-<contentHash>`。选择快照时不依赖单一时钟，而是：
  1. 筛选格式版本 / `vaultId` 匹配、且从其 `seen` 到当前 heads 之间所需 commit 仍完整保留的候选快照；
  2. 选择因果 `seen` 不被其他候选支配的快照；若存在多个互不支配的并发快照，按确定性 tie-breaker **`(createdAtMs DESC, deviceId ASC, contentHash ASC)`** 择一，保证多设备收敛到同一快照。

**长期离线设备复活状态机（`SNAPSHOT_CATCHUP`）**：
当新设备冷启动，或任意远端设备 `d` 满足 `localSeen[d] < remoteHead[d].minRetainedSeq - 1`（且 `minRetainedSeq > 1`），或本机自身的远端 `head` 已被归档清理时，自动进入降级追赶流程，绝不因缺口报错卡死：

1. **`SelectSnapshot`**：按上述因果规则选择有效全量快照 `S`，下载并校验。若所有候选快照都无法补齐后续 commit，状态栏提示「需要一台已有完整数据的设备在线生成快照」，不破坏本地数据。
2. **`ReconcileVault`**：将本地磁盘当前文件、`files` 基线表、`pending` 队列与快照 `S` 逐路径比对：
   - 本地无未提交改动（与本地 `files` 基线一致）且与 `S` 不同：直接按 `S` 更新或删除本地文件；
   - 本地有未提交改动且 `S` 也变更了同路径：交由 `ConflictResolver` 处理（若本地 `textBaseCache` 保留了旧基线则做三方合并，否则走硬冲突双保留，绝不静默覆盖本地笔记）。
3. **`CommitCatchupState`**：在单个 IndexedDB 事务中更新 `files` 索引，并将 `localSeen` 推进至 `mergeMax(localSeen, S.seen)`。
4. **`ResumeIncremental`**：回到常规增量拉取流程，补拉 `S.seen` 之后新增的 commit 直到追平所有 `heads`。

**僵尸设备 Head 清理与复活兜底**：

- **判定条件**：某远端设备 `d` 满足 `now - head.updatedAtMs > 90 天`，且最近 3 个有效 Snapshot 全部满足 `snapshot.seen[d] >= head.latestSeq`。
- **清理动作**：在执行 GC 时可删除 `wugan/heads/<d>.json` 及 `wugan/commits/<d>/*`。
- **超期复活兜底**：若该旧设备 90 天后重新上线并发现自身远端 `head` 消失，则先以只读模式执行 `SNAPSHOT_CATCHUP` 合并云端现状，再重新签发新 `deviceId`（重置 `seq = 1`）推送本地增量。

### 6.4 冲突避免、语义合并与零污染冲突收件箱

**冲突判定**：本地未提交改动或已提交版本与远端 commit 都修改同一规范路径，且两者互不在对方的 `seen` 向量中（真正并发修改）；若远端 commit 的 `seen` 已因果覆盖本地已提交版本且本地无未提交改动，则直接因果快进并自动消解该路径上已被覆盖的冲突条目。

#### 第一层：源头避撞（消灭假并发）

- **切走即推**：桌面端监听 `window.blur` 立即冲刷待推送改动（不等停笔防抖），且失焦/切窗不中止进行中的推送；常规编辑防抖缩短为 **600ms**（最长等待 10s），结构变更 **400ms**。
- **切回即拉 + 活跃期 10s 探针**：失焦后切回前台零冷却立即探针；打开/切换笔记时距上次探针超过 2s 立即探针；窗口聚焦活跃期间每 **10s** 做一次轻量 `heads/` ETag 探针，失焦/闲置后再指数退避至 `60s → 3min → 10min`。
- **精准编辑器保护**：仅在真实文字输入事件（`beforeinput` / `input` / IME `composition`）触发短冷却（800ms），忽略方向键、快捷键、`Alt+Tab` 等非输入按键；单文件编辑保护触发时绝不覆盖用户正在输入的文档。

#### 第二层：语义分层无感合并（`ConflictResolver`）

| 层级                         | 触发条件                                                        | 策略与回退                                                                                                                                                                                                                   |
| :--------------------------- | :-------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0 快速通道与空值消解**    | `local === remote`、单边等于 `base`、或缺失 `base` 且单边为空白 | 直接快进或取非空方；归一化 `\r\n` 避免跨平台换行误判                                                                                                                                                                         |
| **L1 YAML Frontmatter 合并** | 双方修改位于文件顶部 YAML Frontmatter                           | 拆分 Frontmatter 与正文分别合并：不同字段自动合并；列表字段（如 `tags` / `aliases` / `cssclasses`）做有序去重三方并集；同一标量字段改重或复杂 YAML 语法回退冲突收件箱                                                        |
| **L2 行级与同位追加合并**    | 双方均修改正文                                                  | 按 `\n` 切分调用 `node-diff3`；对于**纯同位追加/前置插入**（双方在文末、空文档或同一行边界各自新增不同内容且未破坏代码围栏），按确定性时间序 `(createdAtMs ASC, deviceId ASC)` 无损保留双方新增内容                          |
| **L3 句/词/非重叠片段合并**  | L2 存在真实改重冲突块，且三方片段均 ≤ 64 KiB、非二进制          | 依次尝试无 lookbehind 句切分 `split(/([。！？；.!?;，,\n])/)` → `Intl.Segmenter` 词切分 → 严格分离（间隔 ≥ 2 字符）的非重叠字符区间合并，保留代码围栏与表格列数护栏；同一词/相邻字符改重绝不强行交错拼接                     |
| **L4 零污染冲突收件箱**      | L3 仍无法安全合并、缺失 `base` 且双边非空、或二进制文件         | **绝不向 Vault 目录写入 `.conflict-*.md`，绝不向活跃编辑器插入 `<<<<<<<`，也绝不把冲突副本推回云端**。冲突元数据持久化于本地 `meta["conflicts"]`（复用云端不可变 blob 与本地 `textBaseCache`，未上传内容内联保存确保零丢字） |

#### 第三层：冲突收件箱状态流转与可视化解决

- **双端均已提交的并发冲突（`mode: "converged"`）**：按确定性 `(createdAtMs, deviceId)` 保留较新版在工作文件，另一版进入冲突收件箱，双端文件树保持一致且零额外推送；用户在**任意一台设备**通过内置可视化 Diff 弹窗选择「保留当前版 / 采用另一版 / 上下拼接 / 手动编辑合并」后，推送一条因果覆盖双分支的解决 commit，其余设备拉取后自动快进并清除该冲突条目。
- **本地未提交改动与远端冲突（`mode: "local-held"`）**：工作文件保留用户当前本地内容（不抢走正在编辑的文字），远端版本进入冲突收件箱，并仅暂停该单路径自动推送（其他文件继续正常同步）；用户在弹窗一键解决后立即以远端最新 commit 为基线推送解决 commit，全网收敛。
- **按需另存副本**：仅当用户在冲突弹窗中主动点击「另存副本」时，才按短文件名 `<原名> (冲突 MMDD-HHmm).<ext>` 创建一份本地参考副本。

#### 其他冲突与跨平台大小写裁决

- **二进制/大文件**：同上进入零污染冲突收件箱，弹窗展示文件大小与时间并支持一键保留当前版、采用另一版或另存副本。
- **Delete vs. Modify（编辑优先）**：并发删除与修改时，**Modify 胜过 Delete**——保留修改方的最新内容，删除方拉取后复活该文件并弹轻提示，绝不静默丢失用户刚写完的笔记。
- **Rename vs. Modify**：重命名若目标路径已有不同内容或旧路径存在未合并修改，被覆盖版本安全收进冲突收件箱（绝不静默覆盖，也不污染目录）。
- **大小写碰撞（macOS/Windows 大小写不敏感 FS）**：
  - 同文件仅改大小写（`rename` op）：通过同目录临时中转名 `<name>.__wugan_case_tmp__` 两步重命名，确保磁盘大小写实际生效；
  - 双端并发创建同名异大小写文件（如 `Note.md` vs `note.md`）：按 `(createdAtMs, deviceId)` 字典序较小者保留原路径；较大者自动落盘为 `<stem>.case-conflict-<deviceId><ext>` 并生成一条显式 `rename` op 推回远端，确保全网收敛到无碰撞状态。
- **活跃编辑器保护**：
  - 最近 800ms 内有真实文字输入（`beforeinput` / `input`）：延迟等待停笔后再写盘；
  - 合并通过 `vault.process()` 原子写回并校验内容未被并发修改；
  - 输入法组合（IME composition）期间绝不覆盖当前文档。

### 6.5 提交批量与对象数量控制

- 每次同步只生成一个 commit，最多 256 条 op 或 512KB；短时间多次编辑由调度器合并到同一 commit，超过上限才拆成连续 seq。
- commit key 使用 12 位补零序号，读取方用一次 List + `StartAfter` 定位缺口，避免每个 commit 一次 List。
- 离线很久产生大量 commit 时，后续版本可增加不可变 segment 对象打包连续 seq 区间；v1 先用单 commit 对象，保持协议简单。

### 6.6 崩溃恢复与 Outbox 分片确定性幂等

本地 IndexedDB 维护 `outbox`，在任何远端写入前先持久化本次待提交内容与 **16B 随机加密种子 `fileSeedBase64`**：

```text
Preparing -> BlobsUploaded -> CommitUploaded -> HeadUploaded -> Ack
```

```ts
interface OutboxEntry {
  seq: number;
  state:
    | "Preparing"
    | "BlobsUploaded"
    | "CommitUploaded"
    | "HeadUploaded"
    | "Ack";
  commitBytesSha256?: string; // 进入 CommitUploaded 前冻结，重试必须校验一致
  blobs: Array<{
    path: string;
    plainSha256: string;
    kind: "single" | "chunked";
    fileSeedBase64: string; // CSPRNG 16B 随机种子，用于 HKDF 确定性派生全部 12B nonce
    targetBlobIds: string[]; // 含 manifestBlobId 与各 chunkBlobId
    uploadedIndices: number[]; // 支持大文件分片断点续传
  }>;
  createdAtMs: number;
}
```

**确定性 12B Nonce 派生规则（HKDF-SHA256）**：

- 单对象：`blobNonce = HKDF-SHA256(ikm = fileSeed, salt = vaultId, info = "wugan-single-nonce-v1", len = 12)`
- 分片对象：
  - `manifestNonce = HKDF-SHA256(ikm = fileSeed, salt = vaultId, info = "wugan-manifest-nonce-v1", len = 12)`
  - `chunkNonce(i) = HKDF-SHA256(ikm = fileSeed, salt = vaultId, info = "wugan-chunk-nonce-v1" || uint32BE(i), len = 12)`

由此保证：跨文件由 128-bit 随机 `fileSeed` 隔离，同文件内不同分片绝不复用 `(contentKey, nonce)`；且任意分片在崩溃重启后重算出的密文与 `blobId` **严格比特级一致**，无需在 `outbox` 存 N 个独立 nonce。

恢复规则：

- **崩溃在 `Preparing`**：检查每个待传文件的当前磁盘 `plainSha256`。若一致，**复用 `fileSeedBase64`** 派生相同 nonce 并跳过 `uploadedIndices` 已上传分片，保证 `chunkBlobId` 和 `manifestBlobId` 比特级一致、不产生孤儿密文；若磁盘已被用户再次改动，直接作废本次 `Preparing` 草稿，重新打包当前最新状态。
- **崩溃在 `BlobsUploaded` / `CommitUploaded` / `HeadUploaded`**：冻结的 commit 内容不可变更，严格按原 `seq` 和 `commitBytesSha256` 续传到 `Ack`；期间新产生的本地编辑一律进入 `seq + 1`。
- **防覆盖校验**：启动扫描 `outbox` 恢复半提交时，若远端同一 `seq` 内容 hash 与 `outbox` 不一致，立即停止同步并报告损坏，绝不自动覆盖。

### 6.7 保留与无锁安全 GC 规则

> **状态说明（0.2.1）**：本节真实远端删除流程为预留方案，0.2.1 不开放真实执行（生产入口 `manualGC` 固定只读返回 `executed: false`，UI 仅提供存储分析与 Dry-run 预览）。原因是按 key 删除的迟到请求竞态（超时重试后对象被重新补传，原迟到 DELETE 再次删除新引用对象）尚未在底层关闭；未来重新开放真实清理前必须重新安全审查。以下规则描述底层预留状态机。

- **桌面端手动执行（预留，0.2.1 不开放）**。预览不写远端。预留流程中用户核对候选清单后，输入「清理」并确认永久删除。控制器重新获取本库同步锁，核对仓库身份和密钥，按固定保留期重新扫描。确认摘要绑定仓库、本机设备、清理代次、远端对象清单及裁剪边界。清单变化、引用缺失、提交不连续、本地积压或同步落后时停止。移动端拒绝执行。
- **统计口径**以远端 `blobs/` 下的密文字节为准，每个对象只计一次。先计本机已同步文件引用的对象，再计其余历史、快照和待提交引用，余下为孤立对象。未追上云端时显示提示。大文件榜按本机同步记录的明文大小降序列出前 10 项。候选字节数包含符合条件的陈旧孤立对象与候选提交，不等于全部孤立对象的大小。
- **保留门槛**：
  - Commit：每台设备至少保留最近 30 天且至少最近 1000 个 seq；只有该设备自己可以删除自己过期的 commit，并同步更新 `minRetainedSeq`。
  - Snapshot：至少保留最近 3 个有效快照或 30 天；快照引用的所有 blob/manifest/chunk 全部视为 pinned。
- **远端协调**。先验证远端拒绝不匹配的条件写，再通过条件创建或 ETag 更新 `gc/state` 取得 10 分钟租约并递增 `epoch`。发布方等待活动租约结束，写 Head 前检查代次并补传缺失文件。清理结束或中止时只释放自己的令牌，异常退出依赖租约过期。
  1. **`SnapshotHeadsT0`**：`List wugan/heads/`，记录所有设备的 `(deviceId, etag)` 映射 `headsAtT0`。
  2. **`BuildReachableSet`**：遍历 `wugan/snapshots/` 全部保留快照、**`wugan/commits/` 下全部现存 commit 对象**（不仅限于 `heads` 当前指向，防止漏掉已上传 commit 但尚未更新 head 的半提交对象）以及本地 `outbox`，收集可达引用集合 `ReachableSet`；遇到 `kind: "chunked"` 时必须展开 `manifestBlobId` 及其全部 `chunks[].blobId`。
  3. **`ScanCandidates`**：列举 `wugan/blobs/`，仅挑选 `blobId ∉ ReachableSet` 且对象年龄大于 **37 天**（`30 天保留期 + 7 天安全缓冲`）的候选对象。
  4. **复核**。取得租约后重列全部清单。每批前复核快照、Head、候选对象版本和租约，预期外变更或租约剩余不足 2 分钟立即停止。
  5. **执行**。先用 If-Match 推进本机 Head 保留边界，再删除已覆盖的旧提交。中断后重新预览可识别边界以下残留的提交。S3 每批最多 500 个，校验逐项回执。WebDAV 最多 4 个条件删除并发。停止时等待已发出的批次结束，完成后重列确认。跨对象无原子回滚。
  6. **设备归档**。已退休超过 7 天，或离线超过 90 天且被最近 3 个有效快照覆盖的其他设备，还需同一有效快照覆盖本轮所有待归档进度。删除 Head 前，在 `wugan/gc/archives/<deviceId>/<latestSeq>.enc` 永久保留类型 9 的加密 Head，回读校验后保留退休墓碑。追赶和导出时拒绝落后于归档进度的快照。所有客户端和导出工具应先升级。

## 7. 本地状态（按 Vault 隔离的 IndexedDB）与凭据隔离

### 7.1 多 Vault 命名空间与凭据隔离（严禁落入 `data.json`）

Obsidian 在同一设备上打开多个 Vault 时可能共享同一应用 origin 的 IndexedDB 和 `localStorage`。此外，插件默认的 `.obsidian/plugins/wugan-sync/data.json` 位于 Vault 目录内，极易随网盘备份或 Git 泄露，甚至在跨设备复制时导致两台设备共用同一 `deviceId`（击穿单写者日志假设）。

因此强制以 Obsidian 本地 Vault 标识 **`app.appId`** 作为所有本地存储的隔离根（不依赖远端 `vaultId` 初始化顺序）：

- **IndexedDB 数据库名**：`wugan-sync-${app.appId}`
- **单机互斥锁名**：`wugan-sync:${app.appId}`
- **`localStorage` 降级键前缀**：`wugan-sync:${app.appId}:*`
- **仅存设备本地（绝不写入 Vault 目录的 `data.json`）**：`deviceId`、S3 `accessKeyId` / `secretAccessKey`、以及 `extractable: false` 的派生子密钥 `contentKey` / `metaKey`。
- **可存 `data.json`**：仅放非敏感、可跨端共享的偏好设置（如防抖时长、忽略规则、状态栏显示选项）。

### 7.2 IndexedDB 数据库 `wugan-sync-${app.appId}`

每个本地 Vault 拥有独立的 6 表数据库（不缓存二进制附件、不维护跨周期 `blobsMeta`；`blame` 表按需按键读写，启动绝不 `getAll()`）：

| store           | key      | value                                                                                                                                                               |
| :-------------- | :------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `meta`          | 固定 key | `schemaVersion`、`vaultId`、`deviceId`、`seen` 向量、`conflicts`（零污染冲突收件箱）、`crypto` 参数、不可导出 `contentKey/metaKey`                                  |
| `files`         | `path`   | 已同步文件表：`blob`（`BlobRef`）、`foldPath`（索引）、`mtimeMs`、`lastCommit`、可选 `contentCommit`                                                                |
| `pending`       | `opId`   | 待推送 op、重试次数、创建时间                                                                                                                                       |
| `outbox`        | `seq`    | 待提交 commit 字节/hash、`fileSeedBase64`、分片上传进度、当前状态                                                                                                   |
| `textBaseCache` | `blobId` | **仅存本机 Markdown 文本基线**（gzip 压缩，20–50 MiB 有界 LRU），仅服务本机三方合并，不跨设备共享                                                                   |
| `blame`         | 分区 key | **行级设备归属按需存储**（`cur:<path>` / `staged:<path>` / `hist:<epoch>:<device>:<seq12>:<path>`，详见 [line-blame.md](line-blame.md)）；启动时**严禁 `getAll()`** |

写入策略：

- 启动时把 `files` 索引加载到内存 Map，运行期 write-through。
- 一次同步批次只在最后用 **一个 `readwrite` 事务** 批量提交变化项。
- 无变化的探针不写 IndexedDB；不再每次同步把全量文件表 `JSON.stringify` 写盘。
- 升级 schema 时按版本逐级迁移，迁移前先备份元数据。

### 7.3 `.obsidian/` 同步边界与默认忽略规则

- **永久强制忽略（不可关闭）**：`.git/**`、`.trash/**`、`.DS_Store`、`Thumbs.db`、`desktop.ini`、`~$*`、`*.tmp`、`<configDir>/plugins/wugan-sync/**`（含 `.platform/<desktop|mobile>/plugins/wugan-sync/**`）、`<configDir>/workspace*.json`、另一平台 `.platform/<other>/**` 与未分流的旧 `<configDir>/community-plugins.json` / `<configDir>/plugins/**`。
- **配置与插件默认开启（显式设为 `false` 的老设备保留原值）**。桌面和移动端可分别勾选 8 组：`app.json`、`appearance.json`、`hotkeys.json`、`core-plugins.json`、`community-plugins.json`、`snippets/**`、`themes/**` 和 `plugins/**`。其中 `app.json`、`appearance.json`、`hotkeys.json`、`core-plugins.json`、`snippets/**`、`themes/**` 在桌面与移动之间共用；`community-plugins.json` 与 `plugins/**` 自动映射到 `<configDir>/.platform/<desktop|mobile>/...` 按端独立同步，两边均使用默认 `.obsidian` 时也互不覆盖。
- **社区插件**在开启 `plugins` 分组时同步当前配置目录下其他插件的文件（含 `main.js`、`manifest.json`、`styles.css`、`data.json`，跳过点开头文件/子目录与 `wugan-sync`）；关闭 `plugins` 分组时仍可按平台逐插件授权 `plugins/<id>/data.json`（插件 ID 授权默认空，按平台保存在本机，导入配置不变更已有授权）。工作区布局和无感同步自身始终排除。同步完整文件，冲突沿用非 Markdown 双保留。
- **隐藏文件**通过 `vault.adapter` 读写。根目录点文件也会参与扫描。扫描失败时保留上次快照，阻止用不完整列表推断删除。入站写入只更新目标路径的快照，后续扫描仍会发现其他路径上的并发变更。
- **范围规则**先检查系统保护和配置白名单。精确路径 `allowPaths` 可覆盖自定义忽略前缀和后缀，不能绕过系统保护、隔离或体积限制。配置迁移的可选 `scope` 块包含这些规则、桌面与移动大小限制及配置同步开关。缺失的字段沿用本机设置。
- **配置目录规范化**：远端对象与同步逻辑统一使用 `.obsidian/` 作为配置根，各端读写本地文件时按 `app.vault.configDir` 双向映射（例如桌面 `.custom` 与移动端 `.obsidian` 互通）；共享基础配置映射到 `.obsidian/...`，`community-plugins.json` 与 `plugins/**` 映射到 `.obsidian/.platform/<desktop|mobile>/...` 按端隔离。启动时把本机旧 `<configDir>/...` 逻辑键（files、pending、冲突、dirty 路径等）迁移为规范键，但不改写或删除远端已有的旧路径对象；旧版本遗留的 `.custom/...` 等远端配置路径按保护路径忽略，新版本不读取也不自动删除。旧客户端不识别该规范化边界，混用旧客户端时可能继续读写其配置目录对应的旧路径；升级前应统一各端版本或暂时关闭配置同步。

## 8. 加密设计（信封加密 + 标准 AEAD）

1. **默认开启端到端加密（信封加密架构）**：
   - 初始化 Vault 时，由 CSPRNG 生成随机 32 字节 **`vaultMasterKey`**；
   - 用户口令 + `vault.json` 中随机 16 字节 `salt`，经原生 Web Crypto **`PBKDF2-SHA256`（600,000 次迭代）** 派生出 **`kek`（Key Encryption Key）**；
   - 使用 `kek`（12B 随机 nonce）加密包裹 `vaultMasterKey` 得到 `wrappedMasterKey` 写入 `vault.json`（`kdf` 字段预留 `"argon2id"` 以便未来按需升级，v1 不引入 WASM/Worker 负担）。
2. **子密钥派生与口令校验**：
   - 主密钥包裹与 `keyCheck` 的 AAD 均为 UTF-8 编码的 `vaultId`。用 `HKDF-SHA256(vaultMasterKey, info)` 派生出 `contentKey`、`metaKey` 两把子密钥（`extractable: false`），salt 为空字节串，info 分别为 UTF-8 编码的 `wugan-content-v1`、`wugan-meta-v1`；
   - 派生完成后立即清零内存中的 32B 原始 `vaultMasterKey`；
   - `vault.json` 中的 `keyCheck` 使用 `metaKey`（12B 随机 nonce）加密固定常量 `"wugan-key-check-v1"`（AAD 绑定 `vaultId`）；新设备接入或解锁时先解密校验 `keyCheck`，口令错误立即明确提示。
3. **对象级标准 `AES-256-GCM`**：
   - 所有加密对象统一使用 5.4 定义的 **18B 明文头二进制信封** + 12B（96-bit）nonce + 严格 AAD 绑定。
4. **加密范围**：
   - blob / 分片：正文加密；
   - commit / snapshot / ChunkManifest：文件名、路径、元数据加密；
   - `head` 与 `vault.json`：仅含设备 id、序号、KDF 参数与加密后的 `wrappedMasterKey`/`keyCheck`，不含路径/正文。
   - **安全边界诚实声明**：对象存储服务端仍可观察到对象密文大小、对象数量、上传时间以及 `heads` 中的设备 id 与序号；同一已解锁 Obsidian 实例内的其他第三方插件可读取本库与插件本地状态，E2EE 不构成对同机插件的隔离。
5. **完整性与密钥驻留（含旧 WebView 降级）**：
   - 解密后校验内容 hash 与 `plainSha256` / `blobId` 对应关系；损坏对象拒绝覆盖本地文件并标记为待恢复；
   - 日常仅将 `extractable: false` 的 `contentKey` / `metaKey` 存入当前 Vault 的 IndexedDB；若老版本 WebView 不支持向 IndexedDB 结构化克隆 `CryptoKey`，则降级为仅内存驻留（重启插件后重新输入口令解锁），锁定/卸载时立即清除。
6. **零迁移修改密码（自洽无冲突）**：
   - 修改口令时**强制要求用户输入「旧口令 + 新口令」**：用旧口令临时派生 `oldKek` 解包当前有效元数据中的 `wrappedMasterKey` 还原内存中的 32B 原始 `vaultMasterKey`，立即用新口令派生的 `newKek` 重新加密包裹写回 `vault.json`（S3/R2/WebDAV 使用 `If-Match` 条件覆盖；OSS 追加 `vault-meta.ndjson` 而不覆盖 `vault.json`），随后立即 `fill(0)` 清零内存中的原始字节；
   - 整个过程 **< 100ms 完成，无需重传任何历史 blob 或 commit**，且与日常仅存 `extractable: false` 子密钥完全自洽；
   - **改密边界（改密不是访问撤销）**：改密只重新包裹而不轮换 `vaultMasterKey`，不撤销已解锁并持有派生子密钥的其他在线设备。OSS 后端 `vault.json` 创建后永不覆盖、`vault-meta.ndjson` 只追加不删除，**所有历史 `wrappedMasterKey` 永久保留在桶内**；因此知道旧口令且能读取桶对象的人，可从 `vault.json` 或任一历史日志行解包出同一个 `vaultMasterKey`，进而解密新旧全部数据（S3/R2/WebDAV 条件覆盖 `vault.json` 也不阻止旧口令持有者在此前已备份元数据后解包同一主密钥）。口令泄露后的彻底撤销必须轮换仓库主密钥并用新主密钥重新加密数据/重建新仓库（暂列为后续加固项），仅改密或删除日志均不构成访问撤销。
7. **密码丢失与恢复（v1 / v2 区分）**：v1 仓库密码丢失不可恢复、不提供后门托管；v0.4.0 起新建的 **v2 2SKD 仓库**额外提供高权限离线恢复卡（Recovery Key + Secret Key），忘记口令时可在本地与远端完成口令重置（见第 15 节），同样不提供服务端托管。

## 9. 调度与无感体验

### 9.1 触发器与移动端生命周期

- **本地编辑**：`modify` 停笔防抖 **600ms**（最长等待 10s）；`create/delete/rename` 防抖 **400ms** 批量合并。
- **切走即推（桌面端）**：监听 `window.blur`，存在本地未推送改动时立即冲刷上传，且不中止进行中的推送。
- **桌面窗口隐藏后**：收到文件变更事件后停写 3 秒触发常规双向同步，连续写入最长等待 15 秒。无变更不轮询。由本地变更触发的同步遇到网络故障或锁忙时，重试间隔从 1 分钟开始翻倍，最长 10 分钟。恢复联网或回到前台可提前重试。
- **切回前台与切换笔记**：失焦后回到前台（`visibilitychange(visible)` / `window.focus`）**零冷却**立即探针；同窗口重复聚焦防抖 500ms；打开或切换笔记时距上次探针超过 2s 主动探针。
- **进入后台（移动端关键保护）**：移动端监听 `visibilitychange(hidden)` / `pagehide`，立即通过 `AbortController` 温和中止未进入不可逆阶段的探针/拉取，防止 WebView 冻结导致半截请求卡死。
- **网络恢复**：`online` 事件延迟 1 秒重放离线队列。
- **活跃窗口后台**：窗口聚焦活跃期间每 **10s** 轻量探活；失焦/闲置后指数退避 `60s → 3min → 10min`，可关闭；移动端进入后台暂停。
- **手动**：命令面板提供「立即同步 / 全量校验快照 / 云端存储分析与手动清理（先预览）」。

### 9.2 状态与通知

- 状态栏：`✓ 已同步`、`☁ 待同步 N`、`⟳ 同步中`、`⚠ 需处理`。
- 只有不可自愈错误弹 Notice：凭证失效、桶权限拒绝、密码错误、远端格式不兼容、快照缺失。
- 普通离线/超时/重试只在状态栏展示，不打断写作。

### 9.3 调度器与单机并发锁（含降级）

- 同步引擎入口按当前 Vault 获取单机互斥锁：
  - 优先使用 `navigator.locks?.request("wugan-sync:" + app.appId, { ifAvailable: true }, ...)`；
  - 若运行环境不支持 Web Locks，降级为基于 `wugan-sync-${app.appId}`（或带 `app.appId` 前缀的 `localStorage`）的 **TTL 租约锁**（心跳续租 + 超时抢占），天然防止同库多窗口或重入并发写坏 `outbox` 和 IndexedDB，且不阻塞同一机器上的其他 Vault。
- 同一时刻只允许一个同步循环；正在同步时新事件只标记 `dirty`，结束后补跑。
- 本地写入优先于远端拉取，避免用户刚写的内容被远端旧版本覆盖。
- 同步循环可取消：插件卸载、切换 vault、锁定/修改密码时立即触发 `AbortController` 并清理定时器。

## 10. 存储适配器与 OSS/S3 要点

`RemoteStore` 接口：

```ts
interface PutOptions {
  createOnly?: boolean; // 仅用于 vault.json 首次防脑裂初始化（S3/R2 映射为 If-None-Match: *，OSS 映射为 x-oss-forbid-overwrite: true）
  signal?: AbortSignal;
}

interface RemoteStore {
  list(
    prefix: string,
    options?: { startAfter?: string; signal?: AbortSignal }
  ): Promise<RemoteObject[]>;
  head?(key: string, signal?: AbortSignal): Promise<RemoteObject | null>;
  get(
    key: string,
    options?: { etag?: string; signal?: AbortSignal }
  ): Promise<RemoteObject | null>;
  put(
    key: string,
    body: ArrayBuffer,
    contentType: string,
    options?: PutOptions
  ): Promise<RemoteObject>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}
```

S3 / OSS 兼容适配器（v1 首选）：

- 传输优先走 Obsidian `requestUrl`，避免浏览器 CORS 问题，且不依赖 Node.js 内置模块。
- 大文件已拆分为独立 4 MiB 分片对象，无需 S3 Multipart Upload（避开 5 MiB 分片下限与 `requestUrl` OOM）。
- 支持 SigV4 签名；HTTPS 下可选 `UNSIGNED-PAYLOAD` 减少移动端上传前 SHA-256 计算，网关拒绝时自动回退。
- 阿里云 OSS：默认 Virtual-Hosted Style；`createOnly` 映射为 `x-oss-forbid-overwrite: true`；`DeleteObjects` 必须带 `Content-MD5`；批量删除按 500–1000 个 key 分片。测试连接、解锁和首次创建都会通过 `GetBucketVersioning` 核对版本控制，已开启/已暂停桶仅允许只读解锁并暂停一切云端写入；无法核实时拒绝新建仓库，已有仓库需在解锁时明确确认风险后才可继续（不再有独立的实验性风险确认开关）。Head 使用 `AppendObject` 分代日志（`heads-log/`），改密追加 `vault-meta.ndjson`；AppendObject 请求仅对 429/503 自动重试，408/其他 5xx/网络超时不重放，超时后回读日志按 `opId`/`keyVersion` 核对实际结果。真实 GC 清扫（`executeSweep`）对 OSS 明确拒绝，仅支持 Dry-run 预览与存储分析。
- 每台设备只发布自己的 head。首次发布使用条件创建，更新前检查设备、序号并保留清理边界。支持条件更新的后端使用 `If-Match`；OSS 使用 `AppendObject` 的 `position` 作为条件写，写后回读校验字节与 ETag 再确认 Outbox。重命名由内容寻址保证，无需 `CopyObject`。
- Head 回退检测与自愈：拉取时若远端 Head 的 `latestSeq` 低于本地已确认 `seen`，接收端保持本地文件、`seen` 与 Outbox 不变并提示同步异常、等待修复；仅发起设备可核对持久化 `deviceId`、仓库身份、退休/归档状态、Head 存在性以及低到高连续 commit 链后，在不超过已确认 `seen` 且不降低 `minRetainedSeq` 的前提下修复自己的 Head（OSS 向自己最新代日志追加 `kind:"heal"` 并回读确认），失败有限退避，不回退本地状态，也不以盲目快照追赶掩盖回退。真实 GC 继续禁用。
- 对 `wugan/heads/`、`wugan/heads-log/`、`wugan/snapshots/`、`wugan/gc/`、`wugan/retired/`、`wugan/vault.json`、`wugan/vault-meta.ndjson` 请求以及 `wugan/` 前缀 LIST 带 `Cache-Control: no-cache`，避免自定义域名/CDN 缓存陈旧 ETag 或清单。
- `GET` 对象、`getRange` 与 `appendObject` 均显式发送 `Accept-Encoding: identity`（OSS V4 签名已将 `accept-encoding` 排除在外，避免 HTTP 栈改写导致验签失败）：防止客户端默认携带 `gzip` 时 OSS 对较大的 `application/json` 对象（如认证根 `root.json`）动态压缩并省略 `ETag` 响应头，触发 `Missing ETag` 或破坏基于 ETag 的条件写校验。
- 重试对 429、503 和网络超时做指数退避并加入抖动。
- 小文件上传每批最多 16 个。入站仅对本地缺失、范围内的普通小文件预取，每组最多 16 个，明文总预算桌面 4 MiB、移动 2 MiB，仍按操作顺序落盘。
- 分片上传和下载每批最多桌面 4 片、移动 2 片。按分片索引生成清单和目标 ID，上传完成后串行持久化排好序的断点。同批请求全部结束后才返回错误，防止重试与旧请求交错。

WebDAV 实现同一 `RemoteStore` 接口。服务地址指向已有的 HTTPS 集合，使用 Basic 用户名与应用密码，远端前缀由 MKCOL 逐级创建。要求服务支持强 ETag、Last-Modified、条件读写和 Depth 1 PROPFIND。按层遍历后按键排序并应用 startAfter，共用同步引擎、冲突与加密逻辑。

## 11. 测试与验证策略

- **单元测试**：schema 校验、路径 NFC 规范化（`String.prototype.normalize`）与大小写碰撞裁决、commit 编解码、因果向量比较、分层三方合并（含无 lookbehind 正则验证、中文长段落、Frontmatter/代码围栏护栏、Delete vs. Modify）、并发快照 tie-breaker、18B 加密信封 + 12B nonce + AAD、`fileSeed` HKDF 派生与旧/新口令信封改密固定测试向量。
- **假远端与故障注入**：内存 `FakeRemoteStore` 模拟空库 0 文件初始化、空桶并发初始化脑裂（`createOnly` 与回读兜底）、多设备并发、分片崩溃重试 `blobId` 比特级一致、丢包、重复 PUT、ETag 变化、超窗口断层复活（`SNAPSHOT_CATCHUP`）、GC 扫描全量现存 commit 与并发写入中止（`PreSweepRecheck`）。
- **多设备与多 Vault 仿真**：3 台设备并发修改同一文件、同一 origin 下多 Vault（不同 `app.appId`）IndexedDB/锁隔离、离线超 30 天重连、僵尸设备回收复活、删除与重命名竞争、大小写碰撞收敛。
- **本地存储测试**：IndexedDB 适配器（`fake-indexeddb`）验证单事务批量提交、Outbox 确定性加密重试幂等、TTL 租约锁降级与 schema 迁移。
- **性能门槛**：万级文件无变更探针 0 次 IDB 写入；单篇笔记保存到远端 commit 可见 ≤ 300ms（同区 OSS 目标）；主线程同步逻辑单次 < 8ms；大文件上传单请求严格 ≤ 4 MiB + 34 B。
- **每个里程碑**：`pnpm typecheck`、`pnpm build`、`pnpm check`、`pnpm test` 全绿。

## 12. 实施路线图

| 阶段   | 交付                                                                                                                  | 验收标准                                                               |
| :----- | :-------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------- |
| **M0** | 脚手架（`minAppVersion` 1.5.0）、多 Vault 隔离 StateStore、信封加密与 18B 信封/HKDF 分片、`normalizeSyncPath`、Vitest | 单测覆盖 18B 信封/12B nonce/AAD、改密、多 Vault 隔离、无 lookbehind    |
| **M1** | S3/OSS 适配器（`createOnly` 适配）、空库/空桶防脑裂初始化、单对象/分片推送与拉取、单设备端到端                        | 0 篇起即可同步；大文件分片断点续传；无变更探针只 List heads            |
| **M2** | 分层三方合并（L0–L3 无 lookbehind）、Modify > Delete、大小写碰撞、活跃编辑器保护、Outbox `fileSeed` 崩溃恢复          | 多设备并发 0 丢字；中文段落减少误冲突；分片崩溃重启 `blobId` 比特一致  |
| **M3** | 因果快照（含 tie-breaker）、`SNAPSHOT_CATCHUP` 断层降级追赶、僵尸 Head 清理与手动安全 GC（扫全量 commit + Recheck）   | 新设备冷启动与超 30 天离线复活不丢数据；GC 遇并发写入自动安全中止      |
| **M4** | Web Locks/租约锁调度、移动端切后台中止、状态栏、设置页、旧/新口令改密流程                                             | 切前台 < 1s 对齐；打字不卡顿；iOS 切后台无挂死；`data.json` 零敏感字段 |
| **M5** | WebDAV 适配器 / 只读导出工具 / v2 自动后台 GC（可选）                                                                 | 同一套核心协议在第二个存储后端通过集成测试                             |

## 13. 刻意不做（v1 Non-Goals）

- 不支持直接用 rclone、S3 控制台或第三方工具修改远端仓库。独立导出工具仅允许 GET、HEAD 和 PROPFIND，使用临时内存状态回放快照与提交，导出前复核设备 Head，拒绝覆盖已有目录。
- 不做服务端推送、多用户实时协同、端到端实时同步（对象存储物理上做不到）。
- 不引入 Node.js 内置模块或 Electron 专属 API，也不在 v1 引入 Argon2id WASM Worker，保持包体与移动端稳定。
- 不做复杂的分布式共识/多写者 CAS；每台设备只写自己的流，冲突交给因果向量与合并层。
- 不在 v1 开启自动后台 GC，也不在 v1 同步空文件夹或 `.obsidian/` 工作区文件。
- 不引入重型前端框架或 ORM，保持包体与启动速度。

## 14. 已确定的产品决策

1. v1 首发只做 S3/OSS 兼容后端（阿里云 OSS 深度适配 `x-oss-forbid-overwrite`，同时兼容 R2 / AWS / COS / MinIO）；WebDAV 放到 M5。
2. 支持从 0 篇笔记（空库）起步到 30,000+ 篇笔记的个人知识库同步。
3. 默认开启端到端加密：采用**信封加密 + 原生 `PBKDF2-SHA256`（600k）+ 统一 18B 明文头二进制信封（`AES-256-GCM` 12B nonce）**；改密要求输入旧/新口令，零历史数据迁移；允许显式关闭进入明文模式；密码丢失不可恢复。
4. 明文超过 4 MiB 自动切分为**独立内容寻址 4 MiB 分片对象 + 加密 `ChunkManifest`**，分片 12B nonce 由 16B `fileSeed` 经 HKDF 确定性派生，消除 `requestUrl` 内存峰值并支持比特级幂等续传。
5. 所有本地存储与锁均按 `app.appId` 隔离；`deviceId`、云存储密钥与不可导出子密钥严禁落入 Vault 目录的 `data.json`；v1 默认忽略 `.obsidian/**`。
6. 加密模式不做跨设备内容去重，也不维护跨周期 `blobsMeta` 表；重命名/移动仍零正文流量。
7. 并发删除与修改遵循 **Modify > Delete（编辑优先）**；中文长段落启用无 lookbehind 的 L2 句/词级二次合并与语法安全护栏。
8. 日常同步保持只增不删。桌面端显式确认的手动清扫见 6.7。以下为 v2 自动清理的独立实验设计，与 #03B 手动清扫分开。实验构建在桌面端显式授权后，复用单库同步锁和全量扫描。授权、上次检查时间和候选摘要存入本机 meta。要求有效快照、存在 Head、无未发布提交和本地积压。两次相隔至少 24 小时的候选清单一致后重新生成计划，逐对象复查并带 If-Match 删除超过 37 天的孤立 blob。自动流程不清理 Head 或 commit。尚未发布且超过 30 天的 Outbox 恢复时重新上传分片，避免引用已被清理的对象。

## 15. v2 仓库与 2SKD 双秘密密钥派生（0.4.0 起默认新建）

### 15.1 定位与边界（诚实声明）

- **2SKD（Two-Secret Key Derivation）是双秘密密钥派生，不是 MFA（多因素身份认证）**：日常解锁需要「同步口令 + Secret Key」两个秘密因子共同参与 KEK 派生。它不替代系统账户认证，也不改变云存储授权模型。
- **v1 与 v2 完全隔离、同一前缀仅允许合法迁移锚点**：数据加密信封、18B 信封、HKDF 子密钥（`wugan-content-v1` / `wugan-meta-v1`）与 IndexedDB 五张表不变。**新建仓库仅允许 v2（2SKD）**（已移除「经典单口令 v1」新建分支）。
- **v1 停止常规同步，强制原地无损升级到 v2**：客户端连接或恢复仅含 `wugan/vault.json` 的存量 v1 仓库时，**fail-closed 阻断常规推拉写入且未经用户确认零远端写**。在支持原子条件写的后端（OSS 版控 `disabled` 或 S3/R2 `If-Match`），解锁流程引导用户通过「升级老库到 2SKD（v2）」生成 Secret Key 与恢复卡，经确认后用同一 `vaultId` 与同一 `vaultMasterKey` 原子创建带 `migratedFromV1.v1VaultSha256`（受 `genesisMac` 保护）的 `wugan/vault-v2.json`，保留原 `vault.json` 作指纹锚点且零数据重传；取消或后端不支持原子条件写（如默认无 `If-Match` 的 WebDAV）则拒绝同步并提示先用只读导出工具备份数据。升级后旧 v1 客户端被 `vault-v2.json` 拒绝写入，其他设备以原口令 + 新 Secret Key 无缝切换。
- **全新无指纹设备只提供首次认证信任（TOFU）**：已钉扎设备能检测创世替换、回滚与同版本分叉；从未见过该仓库的新设备在首次输入口令 + SK 解锁时建立信任并落本地钉扎，恢复卡与确认弹窗展示 `vaultId` 与创世 `genesisSha256`（原始 JSON 字节 SHA-256 hex）供交叉核对。

### 15.2 远端对象与互斥规则

v2 密钥元数据与数据加密信封解耦（数据 blob/commit 仍用第 5.4 节 18B 信封与 `contentKey`/`metaKey`）：

- `wugan/vault-v2.json`：不可变创世（`VaultV2Genesis`，`v.strictObject`）：`formatVersion: 2`、`updateMode`（`oss-append-log` | `if-match-object`）、`vaultId`、`keyVersion: 1`、`crypto`（`KeyWrapV2Crypto`）、`recoveryWrap`（`RecoveryWrapV2 | null`）、`genesisMac`（base64 32B HMAC）、`createdAtMs`、`createdByDeviceId`。所有后端均通过原子条件创建写入（OSS `x-oss-forbid-overwrite: true` 且桶版本控制核实未开启/暂停；S3/R2 `If-None-Match: *`），不支持条件创建的后端拒绝创建 v2。
- `wugan/key-wrap-v2.ndjson`：仅 `updateMode = "oss-append-log"` 使用。每行一个 `KeyWrapV2Entry`（strictObject：`v:1`、`vaultId`、`keyVersion >= 2`、`crypto`、`recoveryWrap`、`mac`、`opId`、`updatedAtMs`、`updatedByDeviceId`），UTF-8 无缩进 JSON 以 `\n` 结尾。上限：4 MiB、10,000 行、单行 8192B；`keyVersion` 从 2 起严格 `+1` 连续递增。必须整文件以换行符结尾，**残尾即 `V2LogCorruptError` fail-closed**，绝不盲目追加或截断重写；因 OSS 不支持原地截断，损坏时提示用户在本地明文备份后用新桶/新前缀重建新仓库。
- `wugan/key-wrap-v2.json`：仅 `updateMode = "if-match-object"` 使用，存放单条 `KeyWrapV2Entry`。首次更新必须 `createOnly`（`If-None-Match: *`），后续更新必须携带最新读取的 `ETag` 走 `If-Match`。**仅当适配器显式声明 `supportsPutIfMatch === true` 时才允许写 v2 密钥更新**（WebDAV 默认只读；遇 501/NotImplemented 直接拒绝，绝不回退无条件 PUT）。读取时 `key-wrap-v2.json` 缺失表示仍是创世 `keyVersion=1`，存在时要求其 `ETag` 非空。
- **互斥检查**：解锁、连接、启动恢复、游标自愈前均检查 `vault.json` 与 `vault-v2.json` 是否共存——共存立即 fail-closed。v1 `connect()` 发现 `vault-v2.json` 直接拒绝。本机已钉扎 v2（或 `protocolVersion === 2`）而远端缺失 `vault-v2.json` 时，绝不回退读取 v1，报错并暂停同步。

### 15.3 Secret Key、Recovery Key 与密码学公式

编码统一使用 Crockford Base32（字符集 `0123456789ABCDEFGHJKMNPQRSTVWXYZ`，解析容错大小写与连字符空白，并将 `O→0`、`I/L→1`）：

- **Secret Key**（128-bit CSPRNG `rawSK` + 12-bit 校验位 = 140 bit → 28 个字符）：校验位取 `SHA-256(utf8("wugan-sk-v1") || rawSK)` 的前 12 bit，格式 `WGN1-` + 7 组 4 字符。`secretKeyId` 为 `base64(SHA-256("wugan-sk-id-v1" || rawSK)[0..8])`。
- **Recovery Key**（256-bit CSPRNG `rawRK` + 14-bit 校验位 = 270 bit → 54 个字符）：校验位取 `SHA-256(utf8("wugan-rk-v1") || rawRK)` 的前 14 bit，格式 `WGR1-` + 9 组 6 字符。`recoveryKeyId` 同理取 `"wugan-rk-id-v1"` 摘要前 8 字节。口令按 UTF-8 原样编码，**不做 NFC 归一化**，与 v1 一致。

主密钥 `master`（`vaultMasterKey`，32B）仍用与 v1 相同的 HKDF 域派生 `contentKey` 与 `metaKey`（`deriveMasterKeys`），数据面加密格式与 v1 逐字节一致：

- 正常包裹（`KeyWrapV2Crypto`，`kdf = "2skd-pbkdf2-sha256"`）：
  1. `saltEff = HKDF-SHA256(rawSK, salt16, "wugan-2skd-salt-v1:" + vaultId)`
  2. `kpw = PBKDF2-SHA256(passwordUtf8, saltEff, iterations)`（`iterations` 默认 600,000，schema 限定整数 `600,000..2,000,000`）
  3. `KEK = HKDF-SHA256(kpw || rawSK, salt16, "wugan-2skd-kek-v1:" + vaultId + ":v" + keyVersion)`
  4. `wrappedMasterKey` = AES-256-GCM（12B nonce，密文 32B + tag 16B + nonce 12B = 60B base64），AAD = `"wugan-wrap-v2|" + vaultId + "|" + keyVersion + "|2skd-pbkdf2-sha256|" + iterations + "|" + b64(salt) + "|" + secretKeyId`
  5. `keyCheck` 与 v1 相同：用 `metaKey` 加密常量 `"wugan-key-check-v1"`（AAD = `vaultId`，46B base64）。
- 恢复包裹（`RecoveryWrapV2`，`kdf = "hkdf-sha256"`）：
  - `recKEK = HKDF-SHA256(rawRK, recSalt16, "wugan-recovery-kek-v1:" + vaultId + ":rv" + recoveryVersion)`
  - AAD = `"wugan-recovery-v1|" + vaultId + "|" + recoveryVersion + "|" + b64(recSalt) + "|" + recoveryKeyId`，同样包裹 32B `master` 与 `keyCheck`。
- **记录认证 HMAC（防篡改、防拼接旧行伪造高版本）**：由 `master` 派生非导出 HMAC-SHA256 密钥：
  - `authKey = HKDF-SHA256(master, emptySalt, utf8("wugan-v2-record-auth-v1"))`（仅存于内存/IDB 非导出 CryptoKey，不进 `data.json` 或远端）。
  - `genesisMac` 的输入为 `JSON.stringify(["wugan-genesis-v2-mac-v1", vaultId, updateMode, keyVersion, cryptoTuple, recTuple, createdAtMs, createdByDeviceId])`（`cryptoTuple` = `[algorithm, kdf, iterations, salt, secretKeyId, wrappedMasterKey, keyCheck]`，`recTuple` 为 `[v, recoveryVersion, kdf, salt, recoveryKeyId, wrappedMasterKey, keyCheck]` 或 `null`）。
  - 每条更新记录 `mac` 输入为 `JSON.stringify(["wugan-key-wrap-entry-mac-v1", genesisSha256Hex, vaultId, keyVersion, cryptoTuple, recTuple, opId, updatedAtMs, updatedByDeviceId])`，其中 `genesisSha256Hex` 是远端原始 `vault-v2.json` 字节的 SHA-256 hex。脱离本创世复制的历史包裹或日志行会因 MAC 不符被拒绝，不能拼接伪造高 `keyVersion`。
  - `effectiveWrapSha256 = SHA256Hex(JSON.stringify([vaultId, keyVersion, cryptoTuple, recTuple]))`。

### 15.4 本地钉扎（Pin）与秘密生命周期

- **本地钉扎记录 `v2VaultPin`** 存于 IndexedDB `meta` 表（不新增表）：`{ version: 1, vaultId, genesisSha256, minKeyVersion, effectiveWrapSha256 }`。
- **原子事务推进**：`StateStore.commitV2Pin` 在**单个 IndexedDB `meta` readwrite 事务**内读取旧 pin 与已绑定 `vaultId`，校验单调（`vaultId`/`genesisSha256` 必须一致；`keyVersion` 不得低于 `minKeyVersion`；相等 `keyVersion` 时 `effectiveWrapSha256` 必须一致；与已绑定 `vaultId` 不串库）后写入，随事务 `oncomplete` 才算成功。只有在写远端成功并回读验证 MAC 与 `opId`/哈希匹配、或通过口令/缓存密钥完成全部认证后才调用它。
- **验证与覆盖时机**：
  - 口令解锁（`unlockVaultV2`）：先 `assertPinCompatible`，再验口令+SK 解包、genesis `keyCheck` + `keyCheck`、创世 MAC 与全部记录 MAC，通过后才推进 pin、保存加密 Secret Key（优先 `SecretStore`；不支持时 AES-GCM 加密盒存 `meta`，密钥非导出且 AAD 绑定 `appId + vaultId + genesisSha256 + 用途`，绝不写明文降级）、保存 `authKey`、设置 `protocolVersion = 2`。
  - 缓存密钥启动（`restore()`）与**每个 v2 同步周期前置检查**（`verifyV2WithCachedKeys`）：用本地 `authKey` 验证远端创世与全部记录 MAC、验证缓存 `metaKey` 与当前 `keyCheck` 匹配、校验并推进 pin。任何失败都抛错暂停同步；`restore()` 校验失败则不启动 engine 并提示重新口令解锁。引擎游标自愈（`engine.ts`）同样先执行该验证。
- **持久化与清除边界**：`resetSyncIndex` 与 IndexedDB 升级备份保留 `v2VaultPin` 和本地加密 Secret Key；`lock()` 清内存/IDB `keys` 与 `v2AuthKey`（故手动锁定后重启缓存恢复会要求重新口令解锁）；`unbindRemote` 连同 SecretStore、加密盒、草稿、pin、`authKey` 一并彻底清除。所有 v2 秘密都不进入 `data.json`、配置导出包或 `backup-v1` 备份。
- **创世两段式（防崩溃丢 SK、草稿绑定目标、版控硬门禁）**：`prepareVaultV2Draft` 生成 SK/RK、`crypto`、`recoveryWrap` 与 `genesisMac` 后，**先把含两把秘密编码和规范化远端目标 `targetKey` 的草稿 AES-GCM 加密持久化到 `pendingV2InitBox`**，再弹恢复卡确认窗口。用户必须复制/下载离线恢复卡并回填 Secret Key 最后一组字符确认后，才调用 `commitPreparedVaultV2` 写远端：
  - **OSS 版控硬门禁**：`commitPreparedVaultV2` 在**实际 PUT `vault-v2.json` 之前**（恢复卡确认之后）强制查询 `bucketVersioning`，必须为 `disabled` 才允许 PUT；`unknown`（含缺 `GetBucketVersioning` 权限）、`enabled`、`suspended` 或无查询能力一律拒绝且远端 PUT=0，不允许用既有仓库风险 ACK 替代新建门禁。控制器在弹恢复卡前也先做同样预检。
  - **草稿复用与重试**：同目标、同更新模式且口令能解开草稿包裹时，重复调用 `prepareVaultV2Draft` **复用原草稿**（不重抽 SK/RK/vaultId）；不同目标、不同模式或口令不符时**拒绝静默覆盖**并保留原草稿。新草稿被取消时清理；复用的待确认草稿被取消确认时保留供继续重试。冲突败方明确知道远端是他人创世时清理草稿。
  - **结果未知与迟到创世**：超时且回读未到时保留原草稿并报「结果未知」。稍后重试点创建会复用同一草稿再尝试提交（协议层先回读，若迟到创世已落盘且哈希一致直接收尾）；若 `enable` 重试时已看到远端 `vault-v2.json`，`unlockVaultV2` 在 `resolveV2SecretKeyText` 中也会核对本地草稿 `vaultId` 与 `genesisSha256` 精确匹配后自动用草稿内 SK 解锁，成功后清除匹配草稿并保存加密 SK 与 pin，无需用户重输 SK。
- **钉扎历史完整性（OSS 追加日志）**：`V2VaultPin` 除 `minKeyVersion`（已确认最高版本）与 `effectiveWrapSha256` 外，OSS 模式还保存 `wrapHistory`（`keyVersion → effectiveWrapSha256` 的已确认全记录指纹映射）。`advancePin` 推进前核对 pin 中每个已钉扎历史版本行仍在远端日志中且指纹一致（远端版本更高也不放过已钉行被替换），并将历史指纹映射与 `expectedPrior` 传给 `commitV2Pin` **在同一个 IndexedDB `meta` 事务内做 CAS 比较与合并**（并发 pin 变化中止重试、同版本不同哈希拒绝合并）。S3 `if-match-object` 单对象只含当前最新包裹，**其钉扎只能检测当前可见版本的回滚/分叉**，不能验证未缓存的历史版本（文档与威胁模型如实声明）。

### 15.5 统一整记录密钥元数据更新与超时确认

所有 v2 密钥元数据更新都是**递增 `keyVersion` 并重新生成当版本 `crypto` 正常包裹**的原子整记录事务（KEK 与 AAD 绑定 `keyVersion`，不能只换 `recoveryWrap` 而沿用旧版本 `crypto`）：

| 操作              | `keyVersion` | 正常包裹 `crypto`                              | `recoveryWrap` / `recoveryVersion`          | 前置秘密要求                                                                                 |
| ----------------- | ------------ | ---------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 普通改密          | `+1`         | 新随机 salt + 新口令 + 同一 SK 重包 `master`   | **保留原样**                                | 当前口令 + SK（解包 `master` 并验 `keyCheck`/MAC）                                           |
| 轮换 Recovery Key | `+1`         | 新随机 salt + 当前口令 + 当前 SK 重包 `master` | 新随机 salt + 新 RK + `recoveryVersion + 1` | 当前口令 + SK；UI 先展示新 RK 恢复卡并要求确认备份后才写远端                                 |
| 忘记口令恢复      | `+1`         | 新随机 salt + 新口令 + 同一 SK 重包 `master`   | **保留原样**                                | Recovery Key（解 `recoveryWrap`）+ 当前 SK（校验 `secretKeyId` 一致，拒绝静默换 SK）+ 新口令 |

- **CAS 写入与超时/并发语义**：OSS 走 `key-wrap-v2.ndjson` `appendObject(position)` 追加；S3/R2 走 `key-wrap-v2.json` `createOnly` 或 `If-Match` PUT。底层传输层对这两类条件 PUT 标记为 `unsafe-write`（不对 408/429/503 盲目重放），统一由协议层处理：遇并发冲突（409 position / 412）或超时/5xx/网络错误后回读远端并用 `authKey` 验全部 MAC，只有最新状态 `opId` 与 `effectiveWrapSha256` 均匹配本次提交时才判定成功并推进 pin；若远端已被其他合法更新推进则报并发冲突；若回读未变则报「结果不确定/迟到请求仍可能占用原位置」，提示保留新旧口令与新恢复密钥、稍后锁定重新解锁核实，**绝不自动重放旧写请求或立即换另一新口令重试**。残尾损坏抛专门不可原地修复错误。

### 15.6 密钥撤销边界（必须向用户明示）

1. **普通改密**：DMK（`vaultMasterKey`）不变，`contentKey`/`metaKey` 不变。当 **Secret Key 未泄露** 时，新口令包裹生效后仅知道旧口令的人无法解开当前 `crypto.wrappedMasterKey`；但 OSS 是只追加日志，若攻击者此前已保存含旧口令包裹的历史行**且同时掌握 SK**，仍可解出同一 DMK；**已解锁并持有派生子密钥的设备不因改密失效**。
2. **轮换 Recovery Key（不撤销旧 RK 解密能力）**：新 `recoveryVersion` 写入最新密钥包裹，旧 RK 不能解开新写的最新恢复包裹；但 **所有后端（包括 S3/R2，不只是 OSS）的不可变创世 `vault-v2.json` 永久保留创世时的首代 `recoveryWrap`**，OSS 追加日志历史行也永久保留旧 `recoveryWrap`。创世 `recoveryWrap` 直接包裹同一 `DMK`（不需要 SK），因此掌握旧 RK 且有读取权限的人随时可以读创世或历史行解出同一 DMK。UI Notice 与设置说明只写「对最新恢复包裹失效/更新」，**绝不宣称旧 RK 已被密码学撤销**。
3. **Recovery Key 忘口令恢复**：只重置口令包裹，不换 DMK 与 SK；其他已解锁设备可继续同步。
4. **真正撤销泄露的 SK / RK / DMK 或已解锁设备**：必须生成**新 SK + 新 DMK**，使旧秘密无法解开新写入的数据密文。0.4.0 提供桶内**密钥纪元轮换撤销（EpochCutover）**协议（见第 16 章）：在同一仓库内激活带全新 DMK/SK/RK 的新纪元与认证根，旧纪元数据进入退役状态，仅在用户手动确认且通过 `PreSweepRecheck` 后清扫旧纪元文件内容密文。跨桶/跨前缀新建仓库重新迁移仍是可选的更强隔离路径。**任何情况下都禁止自动后台清扫或删除未激活候选前缀**；若桶 AK/SK 本身已泄露，纪元撤销不能阻止持桶写权限者重传垃圾或删除对象，必须同步轮换桶 AK/SK。

### 15.7 写前门禁、日志容量与共享会话完整性门禁

- **密钥更新写前门禁与可取消恢复令牌**：会话内密钥操作 `changePassword`（v2）与 `rotateRecoveryKeyV2` 走 `Controller.assertV2KeyWritePreconditions`（未锁定、会话未解绑未切换、协议为 v2、可写且非 `writeBlockReason` 只读、当前远端目标 key 未变、`vaultId` 与 pin 一致、OSS 版控策略），在 `pause()` 前后双检，操作期间锁定则拒绝旧操作继续写。忘记口令恢复 `recoverPasswordV2` 面向“已锁定/重启后未解锁且忘记口令”的场景，允许凭 RK+SK 重新认证（v1 已解锁会话仍拒绝）：不依赖已解锁 `engine`，走独立的 `assertV2RecoveryWritePreconditions`。提交回调在**首个 await 之前**即占用可取消令牌 `owner`（`this.manual = owner`）并全程持有至 `start` 重新启用会话：`lock()` 同步 abort 该令牌并立即发起 `state.lock()`（`StateStore` 内所有 `setKeys`/`setV2AuthKey`/`lock()` 经同一串行队列执行，且清理任务在回调执行时再次清空 volatile 与 IDB 秘密），因此先完成的秘密写入会被随后的 lock 清除，后尝试的秘密写入则因 `checkAbort` 拒绝。协议层 `finalizeUnlock` 接收 `signal`：先 `advancePin` 保留已确认远端提交的 pin，再在 `setV2SecretKey`、`setV2AuthKey`、`setProtocolVersion` 等每一步之间 `checkAbort(signal)`，取消后不再写入任何 AES/HMAC 密钥缓存；Controller 本地 `setKeys` 前后同样 `checkAbort`。恢复提交后复查 OSS 版控：`enabled`/`suspended` 以只读 `writeBlock` 启动；`unknown`（含查询异常）若本目标无匹配 `ossUnknownVersioningAck` 则**保持锁定且不启动会话**（密钥版本已在远端合法更新，提示用新口令在确认风险后手动解锁），仅在有匹配 ACK 时才正常启动可写会话。协议层 `commitV2EntryUpdate` 在 OSS `appendObject` 前最后一次检查：`enabled`/`suspended` 永远拒绝；`unknown`（含缺 `bucketVersioning` 或查询异常）必须同时满足非空 `expectedTargetKey`、`ossWriteAuth.targetKey` 非空且等于 `expectedTargetKey`、`ossWriteAuth.allowUnknown === true` 才放行，否则零追加（三种密钥更新 Controller 调用均传 `expectedTargetKey` 与同一目标计算的 `ossWriteAuth`）。
- **日志容量写前预检**：`assertWrapLogAppendCapacity` 在 OSS 追加前检查单行 `<= 8192` 字节、`行数 + 1 <= 10,000`、`position + 行字节 <= 4 MiB`；超限时拒绝追加并保留原库可读（不会因追加超限导致下一次读取整份日志失败）。
- **手动读写与启动共享完整性门禁**：`Controller.verifySessionIntegrity` 不做跨周期 `verified` 布尔缓存，每次新鲜核验分两段执行——第一段远端取证读取（网络 I/O：`assertNoMixedGenesis`+`readEffectiveV2`，或 v1 `hasV2Genesis`+`metadata`），第二段纯本地密码学与钉扎校验（v2 `verifyAndPinV2WithCachedKeys` 验全部 MAC+`keyCheck`+pin 并比对 `vaultId`；v1 验 `vaultId` 与 `verifyKeys`）。在单次 `SyncEngine.exclusive()` 写域内通过 `runWritePreflight` 合并 `guardWrite` 与本地 `assertEpochReadyForSession`（消除 2× 重复远端取证，结果永不跨周期复用）；对已通过 pin 与 `admissionCursors` 核验的创世 `vault-v2.json`（每轮先经 `HEAD` 校验强 ETag 一致或未缺失）与 `key-wrap-v2.ndjson`（仅 `If-None-Match` 匹配强 ETag 的 `304` 复用内存副本，不盲信部分 `206` 拼接；完整 schema/滚动链核验通过后才写入缓存，弱 ETag/变更/异常立即 fail-closed 回退全量读取，`lock()`/解绑/完整性异常立即清空）。历史 `epoch-rotate` admission 绑定证明缓存默认 fail-closed（`bypassProofCache` 默认 `true`），仅显式 `cached-restore` 路径启用且键绑定本机 `admissionCursor` 锚点，其余解锁/加入/清扫/写入守卫入口一律实时取证。`SyncEngine` 在写方法 `assertWritable()` 后统一调用 `runWritePreflight`（指向该门禁）；同时接入自动周期、`prepareSession`、`restart`、`resetLocalIndex`、`runAction`/`manualTask`/`overwriteFromRemote`，以及冲突解决函数（`resolveConflict`/`resolveAllConflictsWithRemote`/`resumeResolution`）和批量云端覆盖入口（`overwriteAllConflictsWithRemote` 在 `resolveAllConflictsWithRemote` 之前）——保证在首个 `resolution` 持久化或本地磁盘改动之前完成校验。**sticky 与临时网络故障严格区分**：只有已证实的创世替换/缺失、日志残尾损坏、MAC/`keyCheck` 失败、历史回滚/分叉或 `vaultId` 不一致才写入持久 `sessionIntegrityError` 与 `engine.writeBlockedReason`（之后即使远端恢复也持续拒绝直到重新解锁认证）；远端读取阶段的网络超时（408）、429/5xx、`RemoteError` 或 `Failed to fetch` 等临时证据不可得错误本轮同样 fail-closed 拒绝写，但不设 sticky、不改 `writeBlockedReason`，并原样抛出原 `RemoteError`/错误实例交由 `classifyError` 离线/退避分类驱动后续自动续传；`commitV2Pin` 并发 CAS 冲突（`V2PinConcurrentUpdateError`）永不置 sticky：首次立即重读远端重验一次，第二次仍冲突则原样抛出并由 `classifyError` 归类为 `kind="busy"`、`code="pin-concurrent-update"`（`failed()` 返回 retry=true 走调度器退避重试），竞争解除后同一会话即可继续同步，绝不永久锁死合法会话。
- **CryptoKey 降级与解锁内存一致性**：`StateStore.setKeys` 遇 `DataCloneError` 降级内存驻留时只删除 IndexedDB 中的 `keys` 项并写 `volatileKeys`，**不再调用会清掉 `v2AuthKey`/`volatileV2AuthKey` 的 `lock()`**；手动 `lock()`、`close()`、`unbindRemote()` 都会彻底清理 `volatileKeys`/`volatileV2AuthKey`/`volatileV2SecretKey`/`volatileDraft`/`volatileCredentials`。解绑 `unbindRemote` 在 `clearLocalState` 的**同一个 IndexedDB readwrite 事务**内先 `outbox.count()`，非空立即 `tx.abort()` 回滚一切（不删 meta、pin、SK、authKey），事务提交后才清 SecretStore 与内存字段，控制器的预检只作友好提示。

### 15.8 迁移、只读后端与导出

- 不做旧库原地「自动升级 v2」或半成品自动切换器：切换本地绑定到新 v2 前缀前必须已完成同步（`unbindRemote` 检查无未上传 Outbox、`assertResettable` 无未解决冲突/恢复事务），通过显式「解绑远端」清理本机 `vaultId`/`seen`/`files`/`deviceId`/旧密钥后，在新空前缀创建新 v2 仓库（新 `deviceId`、新 DMK、新 SK）重新上传本地明文；旧远端目录永不自动删除。
- 不支持 `If-Match`（`supportsPutIfMatch !== true`）的后端上，`if-match-object` v2 仓库允许**只读连接**（拉取/导出笔记），禁止密钥元数据写；UI 在 `writeBlockReason` 中明确提示原因。导出工具（`tools/export.ts` / CLI 环境变量 `WUGAN_SECRET_KEY`）支持 v2 在纯内存中解包并用 `authKey` 验证全部 MAC 后只读导出，不持久化 SK。
- 桶内密钥纪元撤销（0.4.0）改变了「撤销 DMK/SK 必须换桶」的限制，详见第 16 章；15.8 的解绑/新前缀迁移路径仍保留用于更换桶、更换服务提供商或废弃整桶场景。

## 16. 密钥纪元轮换与撤销（EpochCutover，0.4.0）

### 16.1 定位、威胁边界与 Non-Goals

- **目标**：当 Secret Key、Recovery Key 或数据主密钥（DMK）泄露、或需要强制下线已解锁设备时，在同一仓库内生成并激活全新的数据主密钥、Secret Key、Recovery Key 与认证根（新密钥纪元 E_k，k ≥ 2），使旧秘密**无法解密新纪元写入的任何数据**。
- **诚实边界（必须向用户展示）**：撤销只保护**新纪元数据**与（完成手动清扫后）**退役旧纪元桶内文件内容密文**。它不保护：①被撤销者事先外拷的密文副本与已泄露的密钥组合；②仍持有桶 AK/SK 写权限者重传的垃圾或伪造对象；③攻击者借助未删除的历史 key-wrap 行解出的**旧 DMK 本身**（但清扫后桶内已无旧 DMK 可解的文件内容密文）。建议撤销/清扫后同步轮换桶 AK/SK。
- **Non-Goals**：0.4.0 **不实现也不提供任何删除未激活候选 `wugan/e/<epochId>/` 前缀的 API、按钮或自动后台任务**（激活/撤销中途取消遗留的孤立候选前缀仅在只读存储分析中列出占用字节数，用户可自行到 OSS 控制台处理）。常规自动 GC 清扫在正式版保持关闭；除 16.7 手动清扫外无任何远端 DELETE 路径。
- **协议边界裁决（C8-1 / C8-2 / C-BOUND-1/2/3）**：
  - `C8-1`：协议只约束运行 0.4.0+ 本插件的客户端；不承诺阻止 0.3.x 旧二进制或持有桶 AK/SK 的外部程序直接绕过插件向桶发请求。
  - `C8-2`：只读裸 Head 写者仅在确认迁移锁不存在时才清理/确认 Outbox；见锁未收敛时一律不清 Outbox（C8-2）。
  - `C-BOUND-1`：同设备同 Vault 假设单插件实例运行，但实例内异步任务仍必须靠 CAS 与 IDB 单事务 + owner 守卫保证安全。
  - `C-BOUND-2`：发起切钥的本机必须满足 C7 全净（无未结 Outbox/pending/冲突/resolution）且本地磁盘经过可信扫描并与远端同步对账干净，否则拒绝发起/freeze。
  - `C-BOUND-3`：只有严格 fresh 空库（本机磁盘经可信扫描为空且 IDB 无任何旧纪元状态证据）可免三方 join；其余已有本地状态的设备跨纪元一律强制走 `joinEpoch`。

### 16.2 密钥纪元命名空间与认证根

- **命名空间隔离**（`src/sync/epoch-ns.ts`）：epoch 1 继续使用默认 `wugan/` 根前缀（`epochId` 缺省）；epoch k ≥ 2 的全部数据面对象位于 `wugan/e/<epochId>/`：`blobs/`、`commits/`、`snapshots/`、`heads/`、`heads-log/`、`devices/`、`retired/`、`gc/`（含 `gc/state.json.gz.enc` 与 `gc/archives/`）、`admission.ndjson` 与 `root.json`。`key-wrap-v2.ndjson` 与 `vault-v2.json` 仍位于全局 `wugan/` 根，永不按纪元删除。
- **key-wrap 纪元链**：每次切钥在 `wugan/key-wrap-v2.ndjson` 追加 `kind: "epoch-rotate"` 行，携带新 `epoch`/`epochId`/`keyVersion`、`crypto`、`recoveryWrap`、`rootRecordKey`、`rootRecordSha256`、`prevChainSha256` 与 `macV: 2` 双 MAC（源纪元 `authKey_{E-1}` 与新纪元 `authKey_E` 联合签署，行哈希链延续旧行）。`authenticateEpoch` 统一执行 `verifyActivationBoundPrefix`（裁剪未经 admission `commit-intent` 完整绑定的伪造/迟到尾行；对已通过完整绑定验证与 `admissionCursors` 钉扎的历史不可变 `epoch-rotate` 行，支持按 `sha256(vaultId|genesisSha256|sourceEpoch|sourceEpochId|epoch|epochId|position|prefixSha256|lineSha256|rootRecordSha256)` 缓存证明于内存与定长 64 条 `meta.verifiedEpochBindings`，`bypassProofCache: true` 强取证路径始终全量重验，且绝不缓存当前纪元可变 `admission.ndjson` 尾部或冻结状态）→ `assertPinCompatible` → `keyCheck`/`verifySegmentMacs`。本地 `V2VaultPin` 记录 `epoch`/`epochId`/`chainHistory` 防跨纪元回退；`cached-restore` 仅允许同纪元已钉扎恢复，跨纪元必须提供匹配 `epoch/epochId/rootRecordSha256/genesisSha256/rootRecordKey` 的恢复卡。`authenticateEpoch` 在 cached-restore、RK 恢复与口令解锁三条路径推进 pin 前统一重新读取并校验当前纪元认证根：路径、`rootRecordSha256`、`vaultId/epoch/epochId` 身份、严格 `formatVersion: 2` schema 与 `authTag`；旧格式根即使本机已存在 `appliedRootSha256` 也一律拒绝，不依赖后续是否恰好重新下载快照。
- **认证根 `root.json`**（`src/sync/epoch-root.ts`）：每个新纪元 k ≥ 2 的根记录固定于 `wugan/e/<epochId>/root.json`，含 `vaultId`、`epoch`、`epochId`、`snapshotKey`、`snapshotSha256`、`filesManifestSha256`、`createdByDeviceId`（`draft.newDeviceId`）、`rootAuthTag`（当前纪元 `authKey` 对根字段的 HMAC）。根快照 `seen` 精确等于冻结边界 `A^F`；新纪元初始 commit 为 `seq = 1`（正序号）且由新根设备身份发出，初始 `admission.ndjson` 的 `bootstrap`（`mode: "root-genesis"`）绑定 `rootRecordSha256` 与该初始 commit。所有写入新纪元的 `BlobRef` 均带 `epochId`，加解密 AAD 绑定 `vaultId + epochId`（跨纪元混用密文直接校验失败）。

### 16.3 admission：唯一提交权威与一次性 bootstrap

- **admission 是唯一读端权威**：`admission.ndjson` 为 AppendObject 日志（epoch 1 路径 `wugan/admission.ndjson`；epoch k ≥ 2 路径 `wugan/e/<epochId>/admission.ndjson`）。第 1 行强制为 `type: "bootstrap"`，后续为 `admit`（绑定 `deviceId, seq, commitKey, commitSha256`——完整 commit 存储密文的 SHA-256）、`freeze`、`open`、`commit-intent`。每行携带 `prevLineSha256`（上一完整行含 `\n` 的 SHA-256，首行基准为 `SHA256("wugan-admission-chain-v1")`）与 `mac`（`HMAC-SHA256(authKey, "wugan-admission-mac-v1\0" + canonicalJson(不含 mac 的行对象))`），单行 ≤ 1 KiB。
- **epoch 1 一次性 bootstrap（lock-first + 锁后强一致重扫）**：入口 `confirmAndBootstrapAdmission` / `bootstrapEpoch1Admission`（需用户确认 C8）。先完成锁前预检（读取 `listHeadRefs` 核验输入可读与因果闭包）后，以 `createOnly` 创建永久迁移锁 `wugan/admission-bootstrap.lock`（`v: 1`，含 `vaultId`/`bootstrapId`/`initialBytesSha256`/`startedByDeviceId`），**一旦创建永久保留不删除**（标志废弃裸 Head 发布）。**OSS 强一致下，锁创建后重新执行 `scanInitialHeadAdmits`** 取得权威初始 admit 输入，不依赖 `savedPending`；任意设备见锁均可通过 `convergeEpoch1BootstrapIfLocked` 收敛。`admission.ndjson` 用 `appendObject(0)` 创建 Appendable 对象（409/并发则回读采用远端已建合法 admission）。若内联初始行超过 2 MiB（`ADMISSION_BOOTSTRAP_INLINE_MAX_BYTES`），改为把确定性排序后的初始 admit 数组上传为**外部不可变清单分片**（每片 256 KiB，`createOnly` + 回读 sha256，存于 `wugan/admission-bootstrap-manifests/<manifestSha256>/`，bootstrap 行只写 `initialAdmitsManifest` 描述符 `{ manifestSha256, manifestBytes, chunkCount, admitCount }`）；读端 `expandAdmissionLines` 把分片展开为 `byteLength: 0` 的虚拟 admit 行，序号严格从 `baseFloors+1` 连续，**物理游标一律使用 `lastOffset`（物理末尾字节偏移）而非 `totalBytes`**。
- **E1 迁移屏障（见锁同一收敛点）**：E1 普通 `pull`、OSS migration（`ensureOssMigrated`）、旧发布确认（`ensureAdmissionForWrite`）、快照生成（`createSnapshot`）以及裸 Head 清 Outbox 前均检查 `admission-bootstrap.lock`：未激活 admission 时先尝试收敛，收敛未完成一律抛 `AdmissionBootstrapInProgressError` 或拒绝，绝不绕过锁清 Outbox 或发裸 Head。已 admit 的旧 Outbox 在 FROZEN 下凭 `commitSha256` 幂等落账；未 admit 的新发布在 FROZEN 下抛 `EpochFrozenError` 并**保留 Outbox**；`advance` 对未 admit 新发布还核对 `readAdmissionBoundEffectiveV2`（admission commit-intent 绑定后的有效纪元，伪造 key-wrap 尾行不改变它）与 `session.epoch/epochId` 一致。
- **按纪元游标 map 与发布原子确认**：本地游标存于 `meta.admissionCursors` map，key 为 `${vaultId}:${genesisSha256}:${epoch}:${epochId ?? "root"}`，写入一律经 `Batch.admissionCursorPut` 在 IDB 事务内 `applyCursorMergeInTx` 单调合并（offset 只增不减，同 offset 行哈希与 bootstrap 哈希必须一致，冲突拒绝）；目标命名空间 bootstrap 绝不覆盖源纪元游标。`publishMany`/`outbox` 通过 CAS `appendObject` 追加 `admit` 行，只有回读确认在 `PUBLISHING` 有效前缀且哈希匹配时才在同一 `state.commit` 更新 `files`/`seen`、清 `removeOutbox` 并写 `admissionCursorPut`（以及 `epochJoinReceipts`）。
- **冻结状态机**：`PUBLISHING → FROZEN → COMMITTING`（`open` 仅在 `FROZEN` 有效；`COMMITTING` 内 `open` 永无效且 `revision` 严格 +1 替换候选；`freeze` 后的 `admit` 恒无效）。`freeze` frontier `A^F` 由 `activeFreeze` 行之前的同一纯函数 `computeAdmissionFrontier` 算出，与读端完全同源。
### 16.4 切钥生命周期、草稿盒与 COMMITTING 恢复

- **草稿加密盒（二秘密 KEK）**：`EpochCutoverDraft` 含新 `master`、`secretKeyEncoded`（SK_E）、`recoveryKeyEncoded`（RK_E）、`newDeviceId`、文件种子等秘密，落 IndexedDB `meta` 前加密为 AES-GCM 盒（`purpose: "cutover-draft"`，`recordId = rotationId`）。KEK 由用户输入的 `newPassword`（PBKDF2）与卡内 `SK_E`（16B 原始字节）经 HKDF 二秘密派生（与远端 2SKD 域分隔），绝不使用本机缓存 `v2SkBoxKey`，也不把 `SK_E` 明文存于盒旁。草稿每次推进后回读验证失败即中止（不发 freeze）。
- **本地阶段流**：`prepareEpochCutover`（`phase: prepared`）→ `freezeEpochCutover`（CAS `freeze` 并确认 `FROZEN`，`phase: frozen`）→ `buildEpochCutoverRoot`（读取并核对 `1..A^F` commit 的 `commitSha256` 后 `readCommit` 折叠建根、上传不可变分片/快照/根初始 commit 并建 `bootstrap` 与根初始 `admit`、生成 `finalCard` 最终恢复卡，`phase: root-built`/`final-card-ready`）→ 用户在 UI 回填核对 **`rootRecordSha256` 前 16 位十六进制指纹**并勾选已离线备份后 `confirmEpochCutoverFinalCard` → **C8 确认对话框**勾选后 `enterEpochCutoverCommitting`（CAS `COMMITTING`，之后禁止 `open` 放弃）→ `sendEpochCutoverActivation`（上传不可变候选行对象 `wugan/e/<targetEpochId>/activation/<rotationId>-r<rev>-<sha>.ndjson` 并回读哈希 → 追加带源 `authKey` 签名的 `commit-intent` → 激活前重新全量验收目标根快照与全部分片存在可解 → `appendObject` 写 `epoch-rotate` 行并验双 MAC → 更新本地 pin 与认证游标，返回新纪元 `session`）。
- **激活合法性全局绑定**：一条 `epoch-rotate` 行只有在源纪元 admission 中能找到对应 `rotationId` 的 `COMMITTING` 状态链与最新有效 `commit-intent`，且满足 `targetEpochId === row.epochId`、`rootRecordSha256` 一致、`candidateLineSha256` 等于该 key-wrap 原始行（含 `\n`）的 SHA-256、`expectedKeyWrapPosition` 等于该行在 `key-wrap` 中的实际字节 offset、`sourceKeyWrapLogSha256` 等于该行之前全部 key-wrap 前缀字节哈希时才被承认。伪造 key-wrap 尾行不会让正在同步的旧纪元停止服务。已确认成功的历史 activation 不因旧 admission 后续修订行失效。
- **freeze 原字节 journal 与 position 铁证（revision+1）**：`freezeEpochCutover` 用 `sendFreezeJournaled`：**发送前先持久化 `freezeAttempts`**（`{ offset, bytesBase64, lineSha256 }`）；每次重发前全量读 admission，位置 `lastOffset` 仍等于 attempt offset 时**只重发完全相同的字节**（同 offset、同 lineSha256、不换 keyVersion/链哈希）；仅当 `lastOffset > attempt.offset`（旧位置确凿被其他完整行占据）才生成新位置与新链哈希；日志回退 fail-closed；`finishFreezeDraft` 按 `s.activeFreeze.offset` 核对 freeze 行。进入 `COMMITTING` 与恢复重包严格遵循**位置铁证**：上一条 intent 的 `expectedKeyWrapPosition` 处仍是空缺时**绝不 revision+1**；只有该位置存在完整换行结尾、且与候选不同的行占据时，才允许按当前真实 key-wrap 尾部 `raw.byteLength` 生成 `revision+1` 新候选，且重包后回读 admission 确认新 intent 已成为最新 intent 才发送其字节。`commitIntentAdmission` 在 CAS `build` 内直接读 `key-wrap-v2.ndjson` 真实字节，核对 `sourceKeyWrapLogSha256`（全日志或 `[0, expectedKeyWrapPosition)` 前缀哈希）、历史同候选幂等去重及上述占位证明。`enterEpochCutoverCommitting` 在位置仍空且 `lastIntent` 就是本候选时支持原 revision 原字节幂等重发（`canResendSame`）。`sendEpochCutoverActivation` 4 次有限重试**只重发草稿持久化的原候选字节**（首试 `commitV2KeyWrapEntry`，后续直接 `appendObject` 原字节且核 admission 最新 intent 未变），仅当 `raw.byteLength > pos` 且该位置有完整不同行时抛 `EpochCutoverPositionPreemptedError`。
- **position 被抢占与异机恢复**：若 `expectedKeyWrapPosition` 位置已被完整无关行占据，禁止盲目重试；持有旧纪元认证（旧会话或旧密码+SK）时按上述铁证 `revision+1` 重包新候选；无旧认证材料则拒绝并保留现场。异机（丢失发起者 IDB）在 `COMMITTING` 阶段持 `finalCard` JSON 与新口令调用 `recoverCommittingEpoch({ remote, state, password, cardJson, ... })` 续传/恢复激活：位置仍空只做原字节有限重试（不进 revision+1）；只有位置被不同完整行占据且 admission `lastIntent` 未变时才重包 `revision+1`；续传前全量验收目标命名空间根与全部分片，缺失拒绝。
- **容量软限显式保全切钥（不放宽普通 C7）**：仅当 admission 处于 `PUBLISHING/FROZEN` 且 `lastOffset >= NORMAL_LIMIT - min(256KiB, NORMAL_LIMIT/4)` 的软限临近态，切钥 UI 提供独立显式勾选「容量接近软限保全切钥」：controller 在 `assertLocalC7Clean` 后把本机已跟踪文件与磁盘的差异、本地删除意图（`deleted: true`，不向旧纪元发布删除）以及未跟踪新文件（含零字节空串内容）持久化到 `meta.epochCapacityPreserveC7V1`（v2：绑定 `vaultId/sourceEpoch/sourceEpochId`，条目含 `localSize/localBytesBase64/localPlainSha256`，不推旧纪元、不自动写盘/清 Outbox），`prepareEpochCutover/freezeEpochCutover` 以 `allowCapacitySoftLimitLocalEdits` 校验源纪元绑定与字节 base64 长度/hash（允许零字节空串），prepare 绑定目标 `targetEpoch/targetEpochId/rotationId`，freeze 完成后补记 `frozenAdmissionFrontier/frozenAdmissionLastOffset`；`abandonEpochCutover` 在同一删除事务中原子清除该记录。join 在认证根装载后仅当记录 `vaultId/sourceEpoch/sourceEpochId/targetEpoch/targetEpochId/rotationId/frozenAdmissionFrontier` 与当前根 `rootRotationId/rootFromEpochId/rootFrozenFrontier` 全部匹配且字节校验通过才消费（不匹配的旧/陈旧记录直接忽略，不覆盖正常 P；匹配但字节或磁盘内容不符则 fail-closed 挂起并保留记录与现场），有 `priorBlob` 覆写旧基线、否则视为新文件，删除条目恢复旧基线走 replay-delete/bulkGuard，并将受保护字节写入计划 `plannedBytesInlineBase64`；完成 join 时原子清除记录并保留本地字节。未显式勾选或非软限临近态保持严格 C7 拒绝（`verifyLocalClean` 返回 false → `EpochCutoverGateError`）。
- **C7 门禁与全程严格 disabled 版控写门禁**：`prepareEpochCutover` 与 `freezeEpochCutover` 支持/要求本机 C7 与磁盘可信扫描核验（UI controller 传入 `c7LocalScanAndSync`：仅做只读核验——`refreshHidden` + `hiddenStatus().trusted` + `disk.list()` 可信扫描、`assertLocalC7Clean`（无 Outbox/pending/冲突/resolution，容量软限触顶且 Outbox 行已冻结未 admit 时走保全例外交 join 保全）、无 `scopeSkipped`、磁盘非忽略文件与 `state.files` 路径集完全一致且逐文件磁盘 sha256 等于 `state.files` 记录；绝不自动 `pull`/`push`/`change` 或直推删除，未同步差异交由用户显式普通同步与批量删除确认处理，不干净即 `EpochCutoverGateError` 拒绝）。`verifyLocalClean(signal)` 贯穿 `signal`。所有撤销远端写——候选 blob/root/snapshot/admission/激活/key-wrap——一律经 `strictWriteRemote` 代理执行，在每次 `put`/`appendObject`/`delete` 前实时调用 `assertStrictVersioningDisabled`（要求 `supportsAppendObject === true` 且 `bucketVersioning()` **严格为 `disabled`**），否则底层写请求零发出。
- **E1 快照/冻结输入上界收紧与 `assertEpochRefs`**：构建 E2 根时 E1 快照仅纳入 `guard === "strict-v1"`、`epochId === undefined` 且 `s.seen[d] <= frozenAdmissionFrontier[d]`（同时 `floorSeq <= s.seen`、BlobRef 纪元匹配）的行；commit 密文哈希必须与 admission 承诺一致，`cm.seen` 不得超过 `frozenAdmissionFrontier`。跨纪元 BlobRef 引用统一由 `assertEpochRefs` 在 `readCommit`、Outbox freeze/`BlobsUploaded` 上传、根折叠拒绝（E1 `epochId` 必须为 `undefined`，E2+ 必须等于 `session.epochId`）。已删除 `backfillAdmissionToHeads` 反补机制，快照或 Head 绝不反补进 admission。
- **C8 前置约束**：触发 admission 初始化（含切钥 freeze）前，用户必须确认**所有仍在使用该仓库的其他设备已升级运行本版本（0.4.0）或已停用**。未初始化 admission 的 E1 在 `EpochCutoverWizardModal` 首次生成草稿时展示独立 C8 bootstrap 勾选：未勾选拒绝生成且不发远端写；勾选后先在同一 `runTask` owner `signal` 下执行 `confirmAndBootstrapAdmission` 再 `prepareEpochCutover`。bootstrap 初始 `baseFloors` 或初始 admits 超过首行 2048B 上限时自动外置到不可变 manifest（`baseFloors` 存于 manifest，bootstrap 行仅留 `initialAdmitsManifest` 与空 `baseFloors`）；`admission-bootstrap.lock` 已存在但 admission 尚未初始化时拒绝 E1 快照，bootstrap 收敛后恢复允许。增量展开清单带内存缓存，全量 `readAdmission({ full: true })` 与跨纪元复核走 `bypassCache: true` 重拉远端清单。`resetSyncIndex` 保留 `admissionCursors` 游标钉扎（防远端回退到合法旧 MAC 前缀），`unbindRemote` 仍清除游标；跨纪元 COMMITTING 恢复 admission 亦绕过清单缓存。0.3.x 等旧客户端不识别 admission，其非准入写者提交的未 admit commit 不被本版读取；残余边界（C8-1 外部旧二进制仍可直接向桶发请求）如实写入 UI 与确认弹窗。
### 16.5 锁定、中止与本地重置边界

- **`lock` 永远允许**：用户锁定/自动锁定立即触发当前 cutover/join/sweep 任务的 `AbortSignal`，清除内存与 volatile 解封密钥（`master` 字节 `fill(0)`、`session.keys`、`authKey`），**保留 IDB 中的加密草稿盒、`EpochJoinTx` 盒与 marker、`EpochSweepTx` 计划原样不动**。各阶段均设计为断点可续（key-wrap/admission 追加有幂等回读，根对象与快照按内容寻址幂等校验）。
- **abandon 严格收敛与重置拒绝**：`StateStore.assertResettable` 预检 `epochJoinMarker`、`epochFreshInitMarker` 与 `epochCutoverGuard` 非空即拒绝 `resetSyncIndex` / `unbindRemote` / `clearBlockReason`。`abandonEpochCutover` 同样经 `strictWriteRemote`：已进入 `COMMITTING` 或已发激活一律拒绝放弃；对 `draft.freezeAttempts` **逐项核验所有未决位置**——任一 `s.lastOffset === a.offset` 位置仍空时先原字节补发重试直到位置推进（绝不因全局看似 `PUBLISHING` 就盲删盒）；全部位置推进后若为属于本 rotation 的 `FROZEN` 则 `open` 并确认回 `PUBLISHING` 且 `lastOffset` 推进，最终确认 `PUBLISHING` 且无 `activeFreeze` 才删盒。
- **owner 与 `lockGeneration` 跨 lock 防复活**：controller 维护单调递增 `lockGeneration`；`lock()` 与 `dispose()` 先递增 `lockGeneration` 再 abort 当前 `manual` owner、暂停调度器；`lock()` 同时清空 controller 缓存的 `unreadyEpochSession/unreadyEpochRemote`，锁定态 `openEpochJoin` 拒绝并提示显式解锁。cutover/join/sweep 向导所有 `runTask` 回调均接收并传递 owner `AbortSignal`（含 C8 bootstrap、abandon、freeze、建根、COMMITTING、激活与跨机恢复）；join `onCompleted` 校验 `!locked && !disposed && lockGeneration === 打开时 gen` 后才启动新纪元会话，锁后或已被新会话取代时拒绝启动。`runOwnedEpochHandoff` 复用外层 `manual` 或自建 owner 并捕获当前 `gen`；`assertEpochOwnerLive` 校验 `!owner.signal.aborted && !disposed && lockGeneration === gen && manual === owner`（**不查 `this.locked`** 以兼容初始 `locked=true` 下的显式解锁，但在 `start` 内通过第 5 参 `ownerGuard` 在 `this.engine = engine`/`locked = false` 前同步再断言），保证交接中途 `lock()` 后绝不复活会话或重启 scheduler。
### 16.6 `joinEpoch`：三方对账、冲突保全与断电恢复

- **模块与角色**：`src/sync/engine-join.ts`（`joinEpoch` / `resumeEpochJoin` / `readEpochJoinTx`）、`src/sync/epoch-join-guard.ts`。三方定义为 `P`（本机加入前旧纪元 `state.files` 基线，即 `priorFiles`）、`L`（本地磁盘当前内容）、`R`（由 `loadEpochTreeAtFrontier` 算出的**固定认证根 + admitted frontier `rFrontier`** 对应的文件树快照）。
- **盒 + marker 原子哈希绑定**：`EpochJoinTx` 含本地未上传 Outbox 快照、旧冲突、`priorFiles`、固定 `rRows`/`rFrontier`、逐路径计划（`intent`、`expectedLocalSha256`、`planDiskSha256`、`plannedBytesInlineBase64` 合并结果 inline 持久化、`stage`）与 `unresolvedConflictsRaw`。KEK 由「加入恢复卡对应的新密码」与卡内 `SK_E` 派生（`purpose: "epoch-join"`，`recordId = txId`）。先算盒密文，再在**同一 IndexedDB 事务**写盒与 `meta.epochJoinMarker`（`{ txId, phase, boxDataSha256: sha256(box.data) }`），写后回读验 sha。marker/盒缺一、`boxDataSha256` 不符、`txId/phase` 不符或解密结构损坏一律抛 `EpochJoinCorruptBoxError` fail-closed 阻断普通同步，绝不猜测。
- **单事务安装基线**：`commitEpochJoin` 在单个事务中把 `files` 安装为固定 `R` 行、清空 `outbox/pending/textBaseCache`、写 `seen = rFrontier` 与 `snapshot = { seen: rFrontier }`、写 `deviceId = tx.newDeviceId`（发起者默认沿用根草稿的 `draft.newDeviceId`，因此其根初始 commit `seq=1` 后首个普通 commit 为 `seq=2`；其他新加入设备生成新 `deviceId` 从 `seq=1` 起）、清 `headEtags/headLogCache`、保留 `scopeSkipped`、删 `bulkRestore/salvage/resolution/admissionCursor`、写自包含冲突、`appliedRootSha256`、`admissionEnabled: true`，并同写盒与 marker 为 `state-installed`。
- **普通同步拦截与 permit**：`epochJoinMarker` 非空时，普通 `pull`/`push`/`outbox.publish`/`publishMany`/`resume` 与 `assertResettable` 全部拒绝（抛 `EpochJoinInProgressError` 或门禁错）。重放只走 `publishManyWithPermit`：硬校验 marker `txId`/`phase === "state-installed"`、`session.epochId`、`engine.deviceId` 匹配并断言 `fixedSeen <= admittedSeq`。重放 commit 固定 `Commit.seen = { ...fixedSeen, [deviceId]: seq - 1 }`（避免携带重放过程中新学到的游标造成假依赖），`Op.baseBlob` 固定取 `baseR.blob`（`R = ∅` 时显式无 base），不受同期其他设备新提交漂移影响。
- **三方分支（优先级 ①–⑧）**：以 `hasP`、`L_present`、`L_sha`、`hasR` 与 `deletedIntent`（仅当 `hasP && !L_present` 且非范围外新设备缺席）分类：L 干净或合并后与 R 一致则对齐/下载；`L === P` 远端修改则下载 R；本地修改远端未改则固定 `baseR` 重放 L；双方修改文本可合并则生成合并文本 M 并 inline 持久化写盘重放；不可合并或远端删除本地修改（`Modify > Delete`）时保留本地冲突副本写盘并写自包含冲突；`R = ∅` 且非本地删除意图按规则重放或守卫删除。`replay-delete` 必须过 `reviewBatch` bulk 守卫，**只要有任一路径触发人工确认，整个 join 停在 `awaiting-delete-confirm` 并保留盒/marker**，必须显式传 `confirmDeletes: true` 才续跑。
- **冲突自包含与未恢复材料持久保留**：写入新纪元的 `ConflictEntry` 全部使用 `baseVersion`（或 `baseUnavailable: true`）+ `inlineBase64`（旧冲突从旧会话/缓存读到的 `baseBlob` 字节也 inline 化），不带依赖旧纪元的远端 blob 引用（新纪元分支⑦冲突的 `other` 允许携带**新纪元** `blob`）。`unresolvedConflictsRaw` 中无法找回旧版本的原始记录不随 tx 盒删除丢失——在 `meta.retainedUnrecoveredConflicts` 中持久保留（含 `rawEntries`）。该保留集有独立于 `EpochJoinTx` 盒、marker 与计划索引的生命周期：`persistJoinBox` 及加入事务在同一 IndexedDB 事务内原子写盒/marker/计划索引/保全与冲突，`mergeRetainedForTx` 按内容键去重且同 `txId` 整体替换；`completeEpochJoin` 用 `mergeRetainedForTx` 去重合并而非丢弃未随 tx 带出的保全。再次切钥接续新 join 时接管旧 `EpochJoinPlanIndexRecord` 的 `heldConflictPaths` 与 `retainedExtra` 合成 carried 保全，确保前一轮写盒后未完成事务的保全不因纪元推进消失，也不会复活已被新纪元删除的路径。
- **按来源区分旧 Outbox / pending / resolution 与 R 并发保全**：join 只读拉源 admission（`bypassCache` 展开），`oldOutbox` 先按源 admission 过滤：**已 admit 且哈希匹配但本地未落账（P/L 错位）的行**不再进入本地写意图重推，而是用 `priorSession`（E1 `epochId` 可空）下载真实 commit 核 `commitBytesSha256` 与解密后把 `put`/`delete`/`rename` 折入 `P` 基线 `priorFiles`（下载/哈希/解密失败即抛 `EpochJoinGateError` 挂起，保证 `P=A` 而非 `L=B` 的三方判定，不误复活已删 B、不误删 R 同名重建）；**未 admit 行**（含容量软限预留拒绝/触顶保留下来的已冻结行）把其冻结 commit `ops`（从 `commitBytes` 解出，edit 型行 `row.ops` 可空）路径并入 `allPaths` 走 `decideJoinPath`，并把冻结 `commitBytesSha256`/`ops` 与各 put 的真实明文以 `sourceKind: "unpublishedOutbox-blob"/"unpublishedOutbox-ops"` 写入 `retainedExtra` 永久迁入 `retainedUnrecoveredConflicts`（因 `commitEpochJoin` 清空 Outbox 且盒随完成删除）。跨纪元未完成 join 处理：marker 带 `targetEpochId`，`targetEpochId !== session.epochId` 或无 `targetEpochId` 的旧盒用当前凭据解不开判为跨纪元旧盒——`resumeEpochJoin` 明确拒绝；新 `joinEpoch` 先把旧盒与 marker 按事务追加归档进 `meta.epochJoinSupersededBox` 并清旧 fresh/join marker（保留 receipts），再基于当前 `state.files`/Outbox/磁盘重新建 E3 三方对账盒；`completeEpochJoin` 原子清 fresh marker 与旧盒并写目标纪元 `epochReadyForSync`。根折叠 `foldTreeFromCommits` 只把**非支配极大因果 tips**（无其他 commit 因果覆盖它）构成同路径并发冲突：已被后续解决提交 M 覆盖的 A/B 历史分支不再阻断切钥建根；仍未覆盖的多 tip 拒绝并抛 `EpochTreeConflictError`。`R` 的并发幸存 put（`concurrentConflicts`）为每个额外 blob 版本及 R 当前版本（若不在并发集合内）生成自包含 `local-held` 冲突（按 `plainSha256` 去重，`inlineBase64` 真实下载字节，并入 `deps.extraConflicts` 与 `heldConflictPaths`），保证三方同路径 A/B/C 的 B 版本不丢。`oldPending` 与 `oldResolution` 不当普通 op 重推：读取真实本地字节（取不到再回退源 blob/prior，仍无则标 `unrecovered: true` 并把路径记入 `unrecoveredConflictPaths`），生成 inline `held` 冲突，并以 `RetainedUnrecoveredRecord`（扩展可选 `inlineBytesBase64`/`copyPath`/`copyInlineBase64`/`unrecovered`/`sourceKind`）携带**真实字节**持久保留。
- **源纪元冻结证据**：直接后继根必须包含 `sourceFreeze`，绑定冻结行偏移、行摘要和按设备及序号排序的准入 commit 清单摘要。跨多纪元恢复沿认证历史定位源纪元的直接后继根，核对冻结证据后才判定旧 Outbox 的准入状态。退役核验使用同一证据。缺少该字段的旧格式根拒绝载入。
- **跨纪元 join 断电接续 / Outbox 三态 / R 树归约一致性**：`commitEpochJoin` 在同一 IDB 事务原子写 `meta.epochJoinPlanIndexV1`（v2 完整快照：`boxDataSha256/txId/targetEpochId`、完整 `paths`（含 `plannedBytesInlineBase64/baseR/stage`）、旧原始 `priorFiles`、`baseInlineByPath`、`rFrontier/rRows`）与加入盒/marker（`persistJoinBox` 同步刷新索引）。跨再次切钥接续旧 `state-installed` 事务时优先尝试用当前口令+SK_E 解旧盒取得精确旧 tx，失败才回退到与 marker 绑定（`txId/targetEpochId/boxDataSha256` 全匹配）的完整计划索引；旧格式 v1 索引无法证明未执行回放语义时 fail-closed。同纪元恢复与跨纪元接续共用回放状态判定。阶段只记录本地进度。未落盘时恢复原 P 与旧 inline 基线，已落盘未准入时用旧 baseR 解释盘上 M，未采用的计划字节进入恢复记录。已准入未落账时从匹配冻结哈希的 commit 折入 P，已落账时核对事务收据、设备、序号、commit 键、认证 admission 哈希与本地结果，保留已落账 P。证据冲突或缺失时挂起。旧 `clean-align` 仅 `stage==="decided"` 且磁盘 sha 等于 `expectedLocalSha256` 时才按新 R 重建 clean-align，`done/disk-applied` 路径不接管（用户改回旧内容按当前 P/L/R 正常重放，不被静默覆盖）；旧盒/marker 按事务追加归档到 `epochJoinSupersededBox` 并随新 `commitEpochJoin` 原子迁移；设置页「导出旧对账归档」入口打开 `EpochArchiveModal`，列出归档事务及其目标纪元，用户输入对应旧纪元凭据后只读解锁并导出含旧 `paths` 内联字节、`retainedExtra`、旧冲突与基线的恢复 JSON，不改 pin、不写远端，并提示保留旧凭据直到独有保全材料已恢复。跨纪元缺 `priorSession` 无法核验已 admit 旧 Outbox 时继续零写挂起；此时可在 join 模态输入旧纪元口令/旧 Secret Key（或旧纪元恢复卡）调用只读 `derivePriorSessionForJoin`：校验旧纪元包裹 keyCheck、旧纪元段 MAC、本地已钉扎 `wrapHistory/chainHistory` 与当前目标 pin 后仅在内存返回旧会话供旧 admission/commit 核验，绝不推进/回退 pin、不写旧 SK/authKey/protocolVersion、不允许旧纪元远端写，旧材料缺失或校验失败仍保持 held/fail-closed。推进 pin 时在同一事务保存本机原基线身份 `epochLocalSourceV1`，再次推进保留该身份。安装 join 基线时原子切换到目标纪元与新设备，完成时清理临时来源。Outbox 与计划索引绑定仓库、纪元与设备。凭据取证按本机来源从认证历史投影，可跨多个纪元。来源不匹配时禁止使用其他纪元的日志证明未准入。旧 Outbox 三态分类：`admitted`（源 admission 哈希匹配且 seq 已确认，折入 P 基线而不重推，优先使用本地冻结 `commitBytes` 避免远端旧 commit 清扫阻断）、`unpublished`（未 admit，走重放与自包含保留）、`unknown`（已发送但缺 `commitBytesSha256`、来源不符或源 admission 不可核验，直接抛 `EpochJoinGateError` 挂起且零远端写、保留 Outbox，需提供 `priorSession` 或恢复旧会话后重试）。新纪元 R 树 `loadEpochTreeAtFrontier` 的 `delete` 归约与 `applyCommit` 一致：仅当 base blob 与当前行一致才删除，实现并发修改优先于删除（Modify > Delete）。统一纯归约 `src/sync/logical-reduce.ts` 的 `applyLogicalOps` 是普通 `applyCommit`、held 逻辑基线、本地提交落账（`protocol.updates`）、认证树 `foldTreeFromCommits`/`loadEpochTreeAtFrontier` 与裁决前逻辑树核验的唯一共享契约（put/rename/delete + Modify > Delete + 并发存活版本）；`cycle` 对 `local-held` 的自动清除仅在逻辑行存在且恰等于 `other`、磁盘也等于 `other` 时生效，绝不把过期 `ConflictEntry.other` 回写已推进基线或认证删除后的缺行；`pullFromAdmission` 在 `PUBLISHING` 下固定本次已消费的 admission 快照（`admittedSeq/floorSeq/admittedHashes/frozen*`）并以 `loadEpochTreeAtFrontier({ admissionState })` 按该前缀折叠结果同步 held 路径 `state.files`（要求本地 `seen` 已覆盖该 frontier，不重读可能继续增长的最新 tail）；待规范化标记 `meta.heldCanonicalPendingV1` 与本次 `seen` 同事务持久化，规范化写入成功的同一提交原子删除标记，完成前不得宣称逻辑基线就绪（`covered=false` 抛错并保留标记重试），使逻辑基线独立于后续无关提交 F、冲突记录、磁盘内容与拉取批次/到达顺序。
- 容量保全记录绑定切钥事务和冻结前沿，校验快照字节后按原 P、当前盘面和目标 R 对账。冻结后编辑或重建时，保留原意图和当前字节或删除标记到 `retainedUnrecoveredConflicts`，与清理对应保全记录同事务完成。删除仍经过批量确认。
- **持久 held 不变量与显式人工裁决**：物化结果未知且三方无法安全合并（`L != R`）时，工作文件不得被自动写入或重放，必须进入跨纪元持久保全：`retainedUnrecoveredConflicts` 记录 `sourceKind: "uncertain-materialization"`，有真实本地字节时存 `inlineBytesBase64`（sha256 校验），本地已删除时存 `deleted: true`（不存字节）。持久 held 在后续所有 join（同纪元与跨纪元接续）和恢复流程中始终优先于 `clean-align`、`crossCleanExpected`、容量保全 overlay、`replay-put`/`replay-delete`、pending delete 与恢复重放，且不会被保留路径的远端删除或修改自动复活、覆盖或清除；`outbox.publish`/`publishChunk` 拦截 held 路径的普通推送与恢复重放（join 自身当前 `txId` 的计划回放除外）；唯一放行条件为存在显式 retained `keep-local` `PendingResolution`，且路径一致、纪元匹配、`confirmedRetained` 恰好覆盖当前全部 held 记录身份与摘要。普通 `resolveConflict`/`resolveConflictWithRemote`/`resolveAllConflictsWithRemote`/`overwriteFileFromRemote` 与 controller 的普通冲突/覆盖入口遇到 held 路径一律拒绝并引导至同步状态面板，普通 pending 不得在 held 路径上恢复物化；`PendingResolution` 持久化 `actionKey`/`retainedAction`/`retainedEpochId`，恢复只能按原选择继续，断电后反向选择抛错且不清除 pending。已准入环境下所有「采用云端最新」入口（`resolveConflictWithRemote`/`resolveAllConflictsWithRemote`/`overwriteFileFromRemote` 及 controller 后端）统一走 `resolveLatestRemote`：读取当前认证逻辑行 `state.files.get(path)`（缺行=已删除），持久化 `PendingResolution.remoteLatest/remoteFinalize` 并复用同一授权前像/物化恢复契约，不把历史 `ConflictEntry.other` 当作当前 R、不发布复活或新 admit 提交，最终原子移除路径冲突并删除本地文件或物化当前行；普通 `resolveConflict(take-other)` 的历史版本选择保留原语义，但恢复时缺行不回填逻辑基线（`rowCanRebase` 要求存在现有行）。纯材料归档记录（`unpublishedOutbox-blob`/`unpublishedOutbox-ops`/`join-intent`）仍持久保留但不阻断该路径的正常计划回放、落盘与后续同步；只有真正未裁决记录（如 `uncertain-materialization`、旧 pending/resolution、容量意图、carried keep-conflict 等）才使路径进入 held。`retainedRecordKind` 是 UI、快照门禁与清理授权的唯一分类来源；每条记录的身份与内容摘要由 `retainedRecordKey`/`retainedRecordDigest` 绑定（覆盖路径、`txId`、来源、时间、标志、副本路径、原始条目与全部内联/副本字节）。
- **逻辑基线与磁盘物化分离**：held 期间 `applyCommit` 与 `cycle`/`reconcileScope` **不再整条跳过** held 路径，而是把 `state.files` 的**逻辑基线**推进到远端最新 admitted 树（含 held rename 分支），但**暂停磁盘物化**：工作文件保留本地内容，不自动写盘。这样同纪元远端新增、修改、删除、重命名后，逻辑基线始终是最新 `R`，不会在裁决时用陈旧基线覆盖新路径或误删重建文件。自动快照生成与普通写入口受 `snapshotBlockReason` 门禁拦截（`存在未裁决的保全记录`），避免把暂停物化的状态误当一致快照。
- **人工裁决绑定最新 admitted frontier**：只有显式 `resolveRetainedHeld(engine, path, "keep-local" | "take-remote")` 可解除 held。`take-remote` 与 `keep-local` 在生成 `PendingResolution`（含 `mainDeleted`/`retainedPath`/`plannedBaseSha256`/`confirmedRetained`）前调用 `pullAndVerifyBaseline(engine, signal, [path])`：先 pull 到最新 admitted frontier，核对本地 `seen` 覆盖全部 admittedSeq 且目标路径 `state.files` 与认证树 `loadEpochTreeAtFrontier` 逻辑行一致（Modify > Delete、rename、存活版本），再依据最新逻辑基线裁决（例如 held 编辑遇远端修改时 `take-remote` 采用最新远端版本；held 删除意图遇远端删除后又重建时 `keep-local` 能真正删除远端重建版本；held 重命名后远端新增路径不被破坏）。授权必须如 `confirmRecords: { key, digest }[]` 逐条匹配当前所有 held 记录身份与完整内容摘要（不接受数组下标，缺项/错项/摘要不符均拒绝）；`resumeResolution` 的 retained 状态机以精确已发布/admitted 提交哈希（`mainCommitSha256` + `admittedHashes`）与本地落账收据（`seen >= seq` 且 Outbox 无该 seq）确认旧裁决是否已完成，未发布前必须核对 `plannedBaseSha256` 未漂移；`keep-local` 与 `take-remote` 共用同一物化状态机：写盘前先持久化 `retainedFinalize` 计划（最终认证 frontier、目标逻辑行、before/target 明文 hash），写盘成功后校验并把 `done: true` 落账，再最终原子解除 held；首份 `retainedFinalize` 必须绑定授权时持久化的 `PendingResolution.diskSha256` 前像（现值不符即 `failResolution` 保留 held 与用户内容、清 pending，不把新编辑/删除当合法 before）；恢复时用 `materializationOrigin` 区分本流程已物化与用户随后编辑/删除（用户新编辑/删除则 `failResolution` 保留 held 与用户内容，不覆盖），frontier/目标行变化时仅使用已核验前像或已证明由本流程物化的 hash 重建计划并持久化（绝不重新读取磁盘重新授权）（若旧删除已 admit 后其他设备合法重建 E，则物化 E 而非再次删除，绝不无条件 `removeFiles`），最后仅按 `confirmedRetained` 精确移除已确认 held 记录与对应 `local-held` 冲突，未确认归档/其他记录不受影响，`state.getResolution()` 最终保持 `undefined`。纯归档材料通过 `clearRetainedArchiveRecords(engine, confirm)` 独立清除，同样逐条校验身份+摘要，仅允许删除归档记录。
- **冲突收件箱 UI 入口**：`status-modal.ts` 的 `renderConflicts` 分离展示普通冲突、真正 `retained` 待裁决分组与纯材料归档 `archives` 分组；只有 held 分组显示「保全待裁决」与「保留本地/采用远端」同步裁决（单条使用两次点击的 `armButton`，多条弹出 `ConfirmOverwriteModal` 并列出每条记录），点击确认统一传入 `group.records.map(retainedConfirmationFor)` 的 `{ key, digest }` 确认绑定；归档分组显示「材料归档（非待裁决）」，不提供同步裁决按钮，仅提供完整查看/导出（`RetainedMaterialModal` 展示全部解码文本、副本、原始条目并可导出 JSON，不再截断 80 字）与独立「清除归档」；`controller.ts` 提供 `retainedGroups("held"|"archive")`、`statusSnapshot().retained`/`archives`、`statusActions().resolveRetained` 与 `clearArchives`，真实按钮与弹窗调用链分别直通 `resolveRetainedHeld` 与 `clearRetainedArchiveRecords`。
- **落账收据与完成**：`outbox` 落账清 Outbox 的同一 `state.commit` 写入 `epochJoinReceipts[txId][seq] = { deviceId, seq, commitSha256, commitKey, items, recordedAtMs }`。恢复顺序：①先恢复已有新纪元 Outbox（同 `joinTxId`）→ ②核对收据把已落账但路径 `stage` 未到 `done` 的路径直接补 `done`（防重复提交）→ ③按 `(stage, currentDiskSha, expectedLocalSha256, planDiskSha256)` 决定是否补建任务。全部路径 `done` 后 `completeEpochJoin` 在单事务删 `epochJoinMarker` + `epochJoinTxBox` + `epochCutoverGuard` + cutover 盒与索引，并同写**精确四元组 `epochReadyForSync`**（`{ vaultId, epoch, epochId, rootRecordSha256 }`）、目标纪元 `admissionCursorPut` 与合并后的 `retainedUnrecovered`；完成后才执行一次正常 `engine.pull()`。
- **E2+ 会话入场分流（普通入口拒未 ready/拒 marker）**：普通同步入口 `engine.pull`（除内部只读根装载 `readOnlyRootLoad` 外）执行 `assertNoEpochJoinInProgress` + `assertEpochReadyForSession`：存在 `epochJoinMarker` 或 `epochFreshInitMarker` 一律拒绝（仅 fresh init 内部持 `allowFreshInitMarker: true` permit 且确有 marker 时可放行内部 pull）；跨纪元会话（E2+）还要求 `epochReadyForSync` 四元组与当前会话精确匹配。controller `enterEpochAfterAuth`（`importEpochCard` 三模式、`enable` 普通密码解锁 E2+、`openEpochCutover` 激活 `onActivated` 在当前 `runTask` owner 内直接交接无 80ms 裸 setTimeout）统一分流：有 `joinMarker` 或 `explicitJoin` → 强制 join；无 marker 且 `ready` 四元组匹配 → 直接启动；否则先做 `trustedDiskScan`（`refreshHidden` + `hiddenStatus().trusted` + `disk.list()`）并检查无本地证据 → **严格 fresh 空库**走 `initFreshEpochDevice`，非 fresh 或有旧状态证据一律 `openEpochJoinForSession`。缓存恢复 `restore()` 遇未 ready 跨纪元或 marker 残留不启动普通 scheduler，保持锁定并保存未就绪 session 供用户打开 join。普通写入口 `engine.push/pushResolution/change/applyBatch/recover` 与 `outbox.publish/publishMany/resume`（`publishChunk` 内）及 `pull`（除 `readOnlyRootLoad`）在 `assertWritable` 后统一调 `assertEpochReadyForSession`：拒 `joinMarker`/`freshMarker`（内部 permit 仅放行匹配本 session 的对应 marker），跨纪元须 `epochReadyForSync` 四元组匹配；同时校验本机 pin（pin 纪元高于 session 或同号不同 `epochId` 拒旧会话回退；join permit 豁免），并在 `remote` 存在且非 permit 内部操作时调 `readAdmissionBoundEffectiveV2` 核对远端有效纪元与 session 一致（E1 旧会话在 E2 激活后 `push`/`pull` 同样零远端写拒绝）。E1 普通 Outbox 在 admission `PUBLISHING` 下于落 Outbox 前做软限预留检查（估算本行 admit 字节 + `min(64KiB, limit/8)` 余量不超 `ADMISSION_NORMAL_LIMIT`，否则抛 `AdmissionSoftLimitReservedError` 且 Outbox 不创建）；`advance` 每次新写远端 blob/commit/Head 前复查 admission 仍 `PUBLISHING`（否则 `EpochFrozenError`）；若该行已被远端 admit（哈希匹配），跳过 blob 重传、commit/Head 写入与重新 admit，纯本地确认清 Outbox（FROZEN 下也能零远端写完成确认）。
- **严格 fresh 空库分阶段初始化（`src/sync/epoch-fresh-init.ts`）**：`initFreshEpochDevice` 核对 session E2+ 与 `readAdmissionBoundEffectiveV2` 有效纪元/rootRecordSha256 一致 → 无 marker 时校验无 `joinMarker`、无 `hasLocalEpochStateEvidence` 且 `verifyLocalDiskEmpty()` 为 true → 从 `verifyAndDecodeEpochRoot` 取认证根 `snapshot.seen` 为 `rootSeen` → 先持久化 `epochFreshInitMarker`（含 `rootSeen`、`phase: "prepared"`）→ `ensureEpochRootApplied` 落根并对磁盘逐文件 sha256 对账 → marker 改 `phase: "disk-applied"` → `engine.pull(signal, { allowFreshInitMarker: true })` 消费后续 admitted commit 并对账 → **单个 IDB 事务删除 `epochFreshInitMarker` 并写入 `epochReadyForSync` 四元组**。带 marker 重启续跑跳过 fresh 门禁检查并从断点继续，绝不重复初始化或覆盖其他纪元的 marker。写盘前持久化与事务、仓库、纪元和根绑定的 `epochFreshMaterialization`，记录路径、写前摘要和目标摘要；rename 物化记录同时携带目标 `blob/mtimeMs/lastCommit` 基线证据。fresh、同纪元 join 与跨纪元接续共用统一物化归约器 `materializationOrigin(before, target, actual, applied)`：实际等于目标摘要判为已完成；实际等于写前摘要且尚未落盘则应用目标；已落盘后磁盘被改动判为落盘后新编辑（先把基线更新为目标再重新对账）；实际既非写前也非目标且尚未落盘判为结果未知。未知状态不得直接选择目标或写前作为 `P` 自动推进。
- **认证状态唯一读取、授权互斥、冻结前缀规范化与并发 tips 裁决**：已准入环境所有「采用云端最新」统一经 `loadAuthenticatedTree` 读取认证逻辑状态（E2+ 用认证根，E1 已 bootstrap 且 floor 为零时从空树回放全部 admitted 历史，只有非零 floor 才使用 seen 精确等于 floor 的 strict-v1 快照补足历史），证据不足即拒绝采用最新，绝不把陈旧 `state.files` 当作当前 `R`；单一远端结果或已认证删除直接零新 admit 物化/删除本地。`PendingResolution.authorizationKind` 区分互斥持久化授权 `history`/`retained`/`remote-latest`：admission 模式云端最新入口绝不按历史 `actionKey` 匹配或恢复历史 pending（明确拒绝、保留 pending、零新 admit），自动恢复仍只按原授权执行。`heldCanonicalPendingV1` 随首次使逻辑基线不完整的 seen 更新同事务建立，读端在 FROZEN/COMMITTING 可用已认证固定冻结前缀（`frozenFrontier/frozenCommitHashes`）安全算树，否则保留 marker 并拒绝宣称基线就绪；仅在规范化提交成功同一事务清除，marker 未清时 `pullAndVerifyBaseline` 拒绝。真正多因果 tips 并存的采用最新必须持久化 `remoteResolutionCommit` 状态机，发布覆盖全部存活 tips 的认证裁决提交并核验 admitted 后才重新拉取物化并清冲突，`loadEpochTreeAtFrontier` 返回 `unresolvedConcurrentPaths` 校验收敛；canonical 为删除且无法安全覆盖并发版本时拒绝并保留冲突。
- **单文件与保全裁决**：无冲突“用云端最新覆盖”没有删除授权，认证行缺失时拒绝并保留磁盘。普通 converged 可将磁盘保留策略与认证结果分开，采用最新直接从认证树构造计划。保全 take-remote 仅在纪元、全部确认记录、路径、目标摘要与认证前沿匹配时允许发布单路径并发裁决。保全与普通采用最新共用落盘和清账流程。首次发布前核对授权磁盘摘要，冻结密文哈希与 Outbox 候选同事务写入。确定未发送且前像变化时撤销该候选和旧决定，已发送只按同一候选及准入凭证恢复。
- **快照和附件**：切钥冻结根与认证读取共用 E1 基线选择。创建已准入快照前要求本地已读前沿、路径集与逻辑行等于认证树且没有未收敛并发版本。按需下载和释放附件同样核对认证行，待裁决保全路径不得借附件入口改写。已准入的空库拉取与只读导出直接从认证根或完整历史开始，不能借旧快照跳过已准入的操作。E1 截断历史在 bootstrap、追赶与建根时使用相同的精确 floor 要求，缺少证据时拒绝。
- **附件物化**：释放本地副本前必须从当前远端真实下载解密全部对象，校验长度、摘要、版本、纪元与本地内容。无法保证核验之后的外部删除。根安装及 join 在落账时一并持久化范围与附件状态。fresh 对有意缺盘的超限文件核对策略、跳过记录及 cloud-only 摘要和长度，普通文件缺盘仍拒绝就绪。put 与 rename-target 均能证明现存路径，delete 和 rename-source 不行。忽略的目标不读取。释放写前标记 removalPending 在确认缺盘后清除，重启依据盘面恢复。原路径重新出现时撤销缺盘解释，同摘要收敛，异摘要保全为本地冲突，跨纪元按三方规则处理。fresh 中断后若路径重新进入范围，依据现存逻辑行和 put 或 rename-target 记录，通过原物化日志校验空前像后恢复，确认内容才移除缺盘记录，遇到未知编辑转 join。
- **并发删除的物化边界**：删除须覆盖当前逻辑行的设备与序号、命中基线摘要且无并发存活写入。失效删除只推进 seen，不动盘面、附件标记和范围记录。每个并发提交对该路径仅有一个操作、唯一 put 且其余均为并发纯 delete 时，写入是唯一存活结果。同摘要重新发布同样产生新因果版本，未见新版本的删除无效。多写入、重命名及复合并发仍按多版本规则处理。收到未覆盖本地已消费前沿的 admitted 操作时，增量计划用本次固定认证前沿恢复完整存活写入集。删除或移走部分写入后仍存活的旧版本必须保留原作者、序号和物化状态。存在多个写入时，即使内容相同或附件未落盘，也保留可裁决记录；按设备、序号和摘要核对双方存活身份。只清理有完整身份且已失效的普通 converged 编辑冲突，保留 held、retained 及未完成裁决。并发纯删除没有存活写入时收敛为空，涉及重命名或复合操作仍按多版本规则处理。对受影响的已收敛路径，统一按最后关联提交计划存活行，不能用时间戳或旧 seen 推断物化成功。落账前核对实际逻辑行和盘面摘要或有效缺盘凭据，本地编辑独立保全为 held，缺少证据则拒绝推进。多写入时冲突记录以当前选定的存活行为一端，避免反向重复。已启用 admission 的普通拉取与存活行恢复共用 PullWrites。每次处理提交时，先在内存中按顺序模拟盘面操作，区分认证逻辑行和实际输出。第一次真实落盘前，使用现有 meta 表保存 admissionPullPlanV1、admissionPullCursorV1 和路径保全记录。计划绑定 Vault、纪元根、认证前沿、提交、原 seen、每步路径前像与目标、合并输出及最终落账批次。普通内容可按认证 BlobRef 重取，写前校验摘要。恢复前检查会话、前沿和原 seen。重命名双端一起核验，未证实的结果、第三方编辑和意外缺盘转人工保全。实际落盘核验、逻辑行、范围状态、冲突、seen 和计划清除的最终结果在同一次 IDB 事务中落账。计划未完成时不得重置索引或普通发布。跨纪元加入前通过 `takeoverPullPlanForJoin` 严格校验 `admissionPullPlanV1`/`admissionPullCursorV1` 配对、仓库/纪元来源及所有内联字节摘要，在清除旧计划前完整接管冲突（含 `rename-target` 唯一未上传字节）、`step.merged` 未上传文本合并输出、待办 `pending`（如大小写碰撞重命名）、重命名双端不一致目标及游标保护/编辑/删除意图（`pull-write-conflict`、`pull-write-merged`、`pull-write-pending`、`uncertain-materialization`），并与新基线、冲突、保全和计划删除在单次 `commitEpochJoin` 事务内原子落账；仅已证明洁净完成且与认证行一致或洁净空目标的步骤可推进 `priorFiles` 并移除空壳 `pull-write-v1` 占位记录，损坏/缺失游标/哈希不符一律 fail-closed 保留旧计划。**逐路径终态不变量**：`isDurableHeldConflict`（`mode === "local-held"`）与 `assertDurableHeldPaths`（收拢于 `src/sync/epoch-join-guard.ts`）同时被 `Cycle`、同纪元 `pull-writes.ts`（清除 `admissionPullPlanV1`/`admissionPullCursorV1` 前）、跨纪元 `takeoverPullPlanForJoin`、`commitEpochJoin` 与 `completeEpochJoin` 共享；普通 `mode: "converged"` 冲突仅记录历史分歧，不算生效 `held` 保护，严禁仅靠 `converged` 冲突或仅存于事务盒的 `unrecoveredPaths`/`unresolvedRaw` 放行 `completeEpochJoin`。`takeoverPullPlanForJoin` 去重时以 `deviceId`/`seq`/`baseBlob`/`baseVersion` 纳入 `conflictSignature`，复用已有同身份同摘要冲突时将其计入 `reusedConflicts` 参与合并后终态校验，禁止仅凭增量数组误拒合法恢复；无内联 `converged` 冲突在 `takeoverPullPlanForJoin` 与 `preserveOldConflicts` 中不制造空壳 `held`（仅无法恢复或含内联保全记录时进入 `heldPaths`）：盘面仍为未开始原前像且目标等于 `R` 时走受守卫 `clean-align`，其余不确定盘面一律转持久 `uncertain-materialization`。同纪元 `pull-writes.ts` 与跨纪元 `effectiveOldPending` 对多路径 `pending`（如大小写碰撞重命名）逐路径独立读取并落盘持久记录，避免副路径空壳 `held` 与字节遗漏；`step.merged` 恰好等于新纪元 `R`（`M == R`）时，盘面已为 `M` 则收敛，盘面仍为未开始原前像则走受守卫 `clean-align` 对齐至 `M`（不发新提交，中途编辑或删除自动转持久保全），其余盘面（含 `started` 后仍为原前像、新编辑、删除、受保护或忽略）一律转持久 `uncertain-materialization` 保全。`completeEpochJoin` 按 `rawEntries` 覆盖判定保留 `unresolvedConflictsRaw`，不得仅因同路径已有其他保全记录而丢弃。同纪元恢复亦在路径转为 held 时保留 `step.merged` 与被过滤的 `pending` 条目。`clearBlockReason` 与 `assertResettable` 统一阻断在存在 `admissionPullPlanV1`/`admissionPullCursorV1` 时的重置与解绑。存活版本核验（`reconcileLiveVersions`）在原路径缺盘时支持以匹配摘要的待办 `pending rename` 目标副本证明已物化（避免大小写碰撞阻塞拉取）。fresh、join 及人工裁决各自使用已有的持久化计划和恢复判定。
- **冻结恢复**：裁决 Outbox 尚未落账时必须保留原授权，普通同步不得代为重放。解冻后仅按原授权、序号与已冻结提交哈希恢复。

### 16.7 `PreSweepRecheck` 手动清扫（唯一远端 DELETE）

- **唯一允许范围**：**已激活、之后又被后续认证纪元认证取代的旧纪元**固定前缀，且仅当本机当前会话处于新纪元（`session.epochId` 存在，`currentEpoch > retiredEpoch`）并通过 `authenticateEpoch({ usage: "cached-restore" })` 同纪元 pin/keyCheck/segment MAC 验证、`rootRecordSha256` 与 pin 一致。
- **前缀白名单与永久保护 key**：
  - 退役 epoch 1：仅 8 个前缀 `wugan/blobs/`、`wugan/commits/`、`wugan/snapshots/`、`wugan/heads/`、`wugan/heads-log/`、`wugan/devices/`、`wugan/retired/`、`wugan/gc/`（`gc-archive.ts` 与 `devices.ts` 运行时读写均已按 `epochId` 参数化为 `wugan/e/<id>/gc/...`，epoch 1 保持原路径，故旧 `wugan/gc/` 在新纪元不再被读取）。
  - 退役 epoch k ≥ 2：仅 `wugan/e/<retiredEpochId>/` 下非保留 key（`retiredEpochId` 必须在有效 `key-wrap` 链对应 `epoch === retiredEpoch` 的 `epoch-rotate` 行中出现），**保留** `wugan/e/<retiredEpochId>/root.json`（审计清单）与 `wugan/e/<retiredEpochId>/admission.ndjson`（永不删）。
  - 硬排除：`vault.json`、`vault-meta.ndjson`、`vault-v2.json`、`key-wrap-v2.ndjson`、`wugan/admission.ndjson`、`wugan/admission-bootstrap.lock`、当前/其他纪元 `wugan/e/<other>/`、一切未激活候选前缀。`isSweepKeyAllowed` 对每次删除逐一断言。
- **`bucketVersioning` 四时点硬门禁**：`PreSweepRecheck` 在 ①首次生成计划 ②中断/重启恢复执行 ③每一批 DELETE（≤ 50 key）前 ④全部删除完成后的最终确认中，都要求 `remote.bucketVersioning()` 返回值**严格 `=== "disabled"`**；返回其他值、`null`、`undefined` 或抛错一律立即停止（已删的不回滚，未删的一批不发，状态保持可恢复）。
- **全量核验（计划、恢复、每批前与最终各做一次，全部直接打远端绕过本地缓存）**：①当前纪元 `key-wrap` 链/MAC + `authenticateEpoch` 同纪元 pin + `rootRecordSha256` 核对；②`readAdmission({ full: true })`（经 `expandAdmissionLines` 展开）要求 `PUBLISHING` 并算 `F_now`（当前纪元若被 freeze 进入下一轮撤销则中止本次清扫）；③以认证根 `root.json` + 快照为基叠加 admitted 增量折叠 `T_now`（`loadEpochTreeAtFrontier`），并额外调 `verifyAndDecodeEpochRoot` 取得认证根快照原始引用；④对**并集 `认证根 vrRoot.snapshot.files ∪ T_now tree.files ∪ tree.concurrentConflicts ∪ 本地冲突新纪元 BlobRef`** 的每个 `BlobRef` 通过 `unpackFile`（`verifyBlob`）**真实下载 manifest 与全部分片**逐分片验哈希/大小与整体 `plainSha256`（即使某文件在 T_now 被覆盖/删除，只要仍在认证根快照中引用，其旧分片缺失也会拦截）；⑤**根初始 commit 双承诺核验**：bootstrap 首行 `initialCommit.commitSha256/commitKey` 必须等于 `root.initialCommitSha256/initialCommitKey`，且 `commitKeyFor(deviceId, seq, session.epochId)` 与 `commitKey` 一致、commit 密文 `sha256` 匹配、`readCommit` 可解密且 `epochId` 相符，并逐分片核验初始 commit `ops` 的 blobs；⑥分页 `list` 当前纪元 `commits/` 前缀**全部现存 commit**逐一 `readCommit` 验证 `epochId` 与所有 blob `epochId`（admitted commit 的 `op` blobs 亦经 `verifyBlob` 逐分片核验），断言无一落入删除候选集，扫描数量与 key 摘要记入证书。批次间轻量复查（`recheckBatchLight`）在每批删除前也重新调用上述完整 `preSweepRecheck` 并核对证书 `rootRecordSha256`/`currentEpoch`/`currentEpochId` 不变（批次 ≤ 50 key 前均执行）；在 `preSweepRecheck` 与 `recheckBatchLight` 开头均要求本机无 join/fresh marker 且 `epochReadyForSync` 四元组匹配当前 session，并在 `recheckBatchLight` 全量复核与白名单核对完成后、`remote.delete` 前最后复查 `checkAbort`、本机 ready、`tx.status === "active"`、远端有效纪元/root 与 session 一致，紧接着再次 `assertBucketDisabled` 后立即发本批 DELETE。- **计划持久化与批次复查**：`EpochSweepTx` 不含秘密，以**普通 JSON** 存 `meta.epochSweepTx`（`sweepId`、`retiredEpoch`、`retiredEpochId?`、`retiredPrefixWhitelist`、排序后的 `candidateKeys`、`planSha256 = SHA256(canonicalJson(排序清单+白名单+退役纪元))`、`cursorIndex`、`deletedCount`、`deletedKeysHashChain`、`status: active|completed` 与验证证书）。恢复时重新 `list` 白名单前缀：只续删原计划清单内仍存在的 key；若发现清单外的新增残留 key 抛 `EpochSweepResidualError` 拒绝执行，绝不擅自扩大计划，须由用户重新生成并确认新 `planSha256`。批次间轻量复查（`recheckBatchLight`）除 `bucketVersioning === "disabled"` 外，还检查无 `epochJoinMarker`、当前 `key-wrap` `epochId`/`rootRecordSha256` 未变、pin 有效、当前 admission 仍 `PUBLISHING`（frontier 增长安全、不读旧前缀）以及批内每个 key 严格在白名单内。
- **完成判定与诚实 UI 文案**：只有全部批次执行完后再次通过全量 `PreSweepRecheck` 并重列退役前缀确认**仅剩允许保留项**时才将 `status` 置为 `completed`。设置页三态：准备中（说明白名单与绝不删未激活候选前缀）、已激活（进行中进度 `deletedCount/totalCount` 与 `planSha256` 前 16 位，可恢复续跑）、已完成计划清扫——状态③文案明确表述为：「已完成本次计划对第 k 旧纪元固定前缀的清扫：已删除本计划核验的 N 个对象（计划指纹 …，限桶 disabled 版控范围）。这不代表外部旧客户端后续迟到写入已被清除；若检出迟到新增残留，须重新生成并确认新的 planSha256 后再清扫。」并继续附带 `EPOCH_SWEEP_KEPT_SUMMARY`（保留创世 `vault-v2.json`、历史 key-wrap 行、admission 审计日志与退役 `root.json` 审计清单）和 `EPOCH_SWEEP_TRUST_BOUNDARY`（事先外拷副本、AK/SK 泄露者及建议轮换 AK/SK 边界），**不再宣称桶内旧密文已被不可恢复地彻底清空**。
