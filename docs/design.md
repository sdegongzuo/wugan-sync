# 无感同步：全新同步架构设计（v1）

> 本文是「无感同步」插件的独立架构设计。
> 明确**不复用 Remotely Save 的任何代码、协议、存储格式和状态模型**：没有 `pro/`、没有 `sync.ts`、没有 `_rs_meta/devices`、没有 `prevSync`、没有 RClone/OpenSSL 密文兼容负担。

## 1. 目标与边界

面向个人 Obsidian 知识库（500–30,000 篇笔记，2–5 台设备），运行在桌面 Electron 与移动端 WebView（建议 `minAppVersion >= 1.5.0`）。

| 场景               | 目标体验                          | 设计手段                                            |
| :----------------- | :-------------------------------- | :-------------------------------------------------- |
| 保存一篇笔记       | 约 150–300ms 内静默上传           | 本地脏队列 + 不可变 blob + 设备提交流               |
| 切回 Obsidian      | 约 500ms 内看到其他设备的最新改动 | 启动/前台一次 `heads/` 探针                         |
| 没有变化时         | 1 次轻量 List，不下载正文         | 只比较每台设备 `head.json` 的 ETag                  |
| 打字               | 不卡顿、不跳光标                  | 停笔防抖 + 活跃编辑器安全合并 + 独立分片防内存峰值  |
| 断网写作           | 不弹错，联网后自动补齐            | 持久化 pending 队列 + `online` 重放                 |
| 两端同时改同一文件 | 不丢字、不静默覆盖                | 因果向量 + 分层细粒度三方合并 + 冲突副本            |

物理边界：对象存储没有服务端推送。单人跨设备切换可以做到无感；两台设备同时亮屏时，最低只能做到活跃期 10–15 秒的轻量探针。

## 2. 与旧基建彻底切割

新插件从第一行代码开始就是自己的模型：

- 不读取、不写入 Remotely Save 的 `data.json`、IndexedDB、`_rs_meta/` 或任何旧远端目录。
- 不兼容 RClone/OpenSSL 密文格式，也不要求把加密笔记伪装成旧客户端可读的文件。
- 不使用 `prevSync`、`SyncPlan`、`fsEncrypt`、`fsS3` 或 `pro/src/sync.ts` 的任何接口。
- 远端不再是“用户笔记原样散落在桶根目录”，而是插件自己的私有对象仓库：**内容寻址 blob/分片 + 设备提交流 + 快照**。
- 代价：桶不能直接用 rclone/控制台浏览成笔记目录。v1 不做双向兼容；以后可以另做只读导出/镜像工具。

## 3. 设计原则

1. **本地优先**：Obsidian 里的文件是唯一事实来源，远端只是可合并的副本。
2. **不可变对象**：blob、分片、manifest、commit、snapshot 一旦写入就不修改；每台设备只覆盖自己的 `head.json`。
3. **单写者流**：每台设备只写自己的提交流，天然避开 OSS 不支持 `If-Match` 条件写的问题。
4. **内容寻址**：重命名/移动只改元数据，不传输正文。
5. **浏览器优先**：只使用 Web API 与 Obsidian API，不依赖 Node.js 内置模块，默认兼容移动端。
6. **失败可恢复**：先写分片/blob，再写 commit，最后更新 head；任何一步中断都不会破坏已提交状态。
7. **核心纯函数化**：协议、合并、状态转换不依赖 Obsidian，便于单元测试和多设备模拟。
8. **零信任远端与凭据隔离**：文件名、路径、正文默认全部端到端加密；设备 ID 与云存储密钥绝不落入 Vault 目录的 `data.json`。

## 4. 技术选型（最新稳定方案）

| 领域        | 选型                                                                                 | 原因                                                       |
| :---------- | :----------------------------------------------------------------------------------- | :--------------------------------------------------------- |
| 语言        | TypeScript 7，`strict`                                                               | 最新原生编译器，类型安全、检查快                           |
| 构建        | esbuild 0.28，CJS 单文件 `main.js`                                                   | Obsidian 插件标准产物，构建快                              |
| 规范/格式化 | Biome 2                                                                              | 一体化 lint + format，速度快                               |
| 单元测试    | Vitest + fake-indexeddb                                                              | ESM/TS 原生、快、适合纯核心与 IndexedDB 测试               |
| 本地状态    | 原生 IndexedDB + 内存 write-through 索引 + `navigator.locks`                         | 单事务批量写、防多实例并发；不引入 localForage 旧层        |
| 加密        | Web Crypto 原生 `AES-256-GCM` + `PBKDF2-SHA256`（600k）+ 信封加密（`HKDF-SHA256`）   | 零 WASM/Worker 打包负担、iOS 零 OOM；预留 `argon2id` 扩展  |
| 压缩        | 原生 `CompressionStream("gzip")`                                                     | 只压缩 commit/snapshot 元数据与本地文本基线，不压缩正文    |
| 网络        | Obsidian `requestUrl` 优先，`RemoteStore` 抽象                                       | 避免 CORS，不依赖 Node 内置模块                            |
| 三方合并    | `node-diff3` + 段落内句/词级二次合并（封装在 `ConflictResolver`）                    | 兼顾标准行级合并与中文长段落无感合并                       |
| UI          | Obsidian 原生 DOM/Setting API                                                        | 无额外框架、移动端一致                                     |

目标运行环境：桌面 Electron + 移动端 WebView；不引入 Node.js 内置模块、不依赖 Electron 专属 API。

## 5. 总体架构

```mermaid
flowchart TD
    UI["Obsidian 生命周期 / 设置页 / 状态栏"] --> SCH["Scheduler 调度器 (navigator.locks)"]
    SCH --> ENG["SyncEngine 同步引擎"]
    ENG --> LOC["LocalVaultAdapter 本地文件适配"]
    ENG --> STATE["StateStore (IndexedDB)"]
    ENG --> CRYPTO["CryptoProvider (Web Crypto)"]
    ENG --> REMOTE["RemoteStore 接口"]
    REMOTE --> S3["S3 兼容适配器 (OSS/R2/AWS/COS/MinIO)"]
    REMOTE --> WD["WebDAV 适配器 (后续)"]
    ENG --> CONFLICT["ConflictResolver 分层冲突合并"]
    ENG --> SNAP["SnapshotManager 快照/断层恢复"]
```

模块边界：

- `src/core/`：纯类型、错误、ID、路径规范化与因果向量工具，不导入 Obsidian。
- `src/local/`：Vault 事件监听、活跃编辑器保护、本地 IndexedDB 状态与设备私有凭据存储。
- `src/crypto/`：KDF、信封加密、AEAD、单对象/分片编解码，不接触网络。
- `src/remote/`：`RemoteStore` 接口 + S3 适配器，后续可替换成 WebDAV。
- `src/sync/`：commit 编解码、拉取/推送、分层冲突合并、快照/断层追赶、同步状态机。
- `src/ui/`：设置页、状态栏、Notice。
- `src/main.ts`：只做组装和生命周期注册。

## 6. 远端仓库格式

远端根目录下的布局（`<remoteRoot>` 可由用户配置前缀）：

```text
<remoteRoot>/
└── wugan/
    ├── vault.json                              # 仓库元数据（含信封加密 wrappedMasterKey 与 keyCheck）
    ├── heads/
    │   └── <deviceId>.json                     # 每台设备唯一可变的文件（单写者）
    ├── commits/
    │   └── <deviceId>/<000000000123>.json.gz[.enc] # 不可变提交批次（seq 12 位补零）
    ├── blobs/
    │   └── <blobId>                            # 不可变单对象、独立分片或 ChunkManifest
    └── snapshots/
        └── <snapshotId>.json.gz[.enc]          # 不可变全量快照
```

为什么把 head 放在 `heads/` 而不是 `devices/<id>/head.json`：List `wugan/heads/` 一次请求就能拿到所有设备的 ETag，不需要为每台设备单独 List 前缀。

### 6.1 `vault.json` 与空桶防脑裂初始化

公开可读的仓库说明，采用**信封加密（Envelope Encryption）**结构：

```ts
interface VaultMeta {
  formatVersion: 1;
  vaultId: string;
  crypto: null | {
    algorithm: "AES-256-GCM";
    kdf: "pbkdf2-sha256" | "argon2id"; // v1 默认 "pbkdf2-sha256"
    params: Record<string, number>;    // 如 { iterations: 600000 }
    salt: string;                      // base64(16B)
    wrappedMasterKey: string;          // 用 KDF 派生的 KEK 加密的 32B 随机 vaultMasterKey（nonce||ct||tag）
    keyCheck: string;                  // 用 metaKey 加密固定常量 "wugan-key-check-v1"（AAD=vaultId）
  };
}
```

不包含明文密码、原始密钥、文件名或正文。

**空桶并发初始化防脑裂规则**：
1. 首次初始化空桶写入 `wugan/vault.json` 时，优先附带 `If-None-Match: *` 条件头（AWS S3、Cloudflare R2、阿里云 OSS 均支持）。
2. 若后端返回 `412 Precondition Failed`，说明另一台设备已抢先初始化，本机立即 `GET wugan/vault.json` 并按云端配置校验口令。
3. 若后端不支持条件写，则采用「先 `GET` 确认不存在 → `PUT` → 延迟 500ms 再 `GET` 回读校验 `vaultId`」兜底；回读 `vaultId` 与本地不一致时，放弃本地刚生成的密钥并改用云端 `vault.json`。

### 6.2 `head.json`

每台设备只覆盖自己的 head，永远不写其他设备的 head：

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

其他设备探活只需要 List `heads/` 并比较 ETag，不需要下载任何笔记或日志。

### 6.3 Commit、路径规范与操作

每个 commit 是不可变对象，一次同步写一个或多个 commit，每个 commit 限制在 256 条 op 或 512KB 以内：

```ts
interface Commit {
  formatVersion: 1;
  vaultId: string;
  deviceId: string;
  seq: number;
  seen: Record<string, number>; // 因果向量：提交时已知的各设备最大 seq
  createdAtMs: number;          // 仅用于展示与不可合并冲突的 tie-breaker
  ops: Op[];
}

type BlobRef =
  | {
      kind: "single";
      blobId: string;        // 加密模式为密文字节 SHA-256；明文模式为明文 SHA-256
      plainSha256: string;
      plainSize: number;
      cipherSize: number;
    }
  | {
      kind: "chunked";
      manifestBlobId: string; // 指向加密的 ChunkManifest 对象
      plainSha256: string;
      plainSize: number;
      chunkSize: number;      // 固定 4 MiB
      chunkCount: number;
    };

type Op =
  | {
      kind: "put";
      path: string;           // 规范化后的 NFC 路径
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
- **路径规范化（`normalizeSyncPath`）**：所有写入 Commit、Snapshot 与 IndexedDB `files` 的路径必须：
  1. 统一分隔符为 `/`、去除首尾 `/`、拒绝 `..` 与控制字符；
  2. 强制执行 `path.normalize("NFC")`（消除 macOS NFD 分解字符导致的幽灵重复文件）；
  3. 在本地 `files` 表维护 `foldPath = canonicalPath.toLowerCase()` 二级索引，用于 macOS/Windows 大小写碰撞检测。

### 6.4 Blob 与大文件独立内容寻址分片

为了避免 Obsidian `requestUrl` 全量 `ArrayBuffer` 缓冲导致移动端 OOM，并避开 S3 Multipart Upload 单片 ≥ 5 MiB 的协议下限，大文件采用**独立分片对象 + Manifest**：

- `SINGLE_BLOB_MAX_PLAIN_BYTES = 4 * 1024 * 1024`（4 MiB）。
- **明文 `<= 4 MiB`**：保持单对象存储于 `wugan/blobs/<blobId>`（`kind: "single"`）。
- **明文 `> 4 MiB`**：按 `4 MiB` 切分为独立分片，**每片独立加密并独立上传**为 `wugan/blobs/<chunkBlobId>`；再将分片清单 `ChunkManifest` 用 `metaKey` 加密后写入 `wugan/blobs/<manifestBlobId>`：

```ts
interface ChunkManifest {
  formatVersion: 1;
  manifestNonce: string;      // base64(16B)，绑定整份文件的 AAD 根
  plainSha256: string;
  plainSize: number;
  chunks: Array<{
    index: number;            // 0..chunkCount-1
    blobId: string;           // 该分片密文字节 SHA-256
    plainSize: number;
    cipherSize: number;
  }>;
}
```

- **单次请求体积封顶**：每次 `requestUrl` 传输严格不超过 `4 MiB + 28 B`（`nonce(12) + tag(16)`），天然支持大文件按片断点续传。
- **AAD 严格绑定**：
  - 单对象：`AAD = encode("wugan-v1", vaultId, "blob-single", blobNonce)`
  - 分片对象：`AAD = encode("wugan-v1", vaultId, "blob-chunk", manifestNonce, chunkIndex, totalChunks)`（防止分片被篡改、重排、截断或跨文件移植）
  - Manifest 对象：`AAD = encode("wugan-v1", vaultId, "blob-manifest", manifestNonce)`
- **不做跨设备去重，也不维护跨周期 `blobsMeta` 复用表**：加密模式坚持标准随机 nonce；重命名/移动由 `rename` op 保证零正文流量，同时彻底根除「本地复用旧 blobId 撞上远端 GC 删除」的悬空指针竞态。

## 7. 同步协议

### 7.1 推送（本地保存 → 远端）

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

### 7.2 拉取（远端 → 本地）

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

### 7.3 冷启动、超窗口降级追赶（`SNAPSHOT_CATCHUP`）与僵尸设备清理

- 任意设备每累计 200 个 commit 或每 24 小时，后台生成一次全量快照：`snapshots/<snapshotId>.json.gz[.enc]`，包含完整规范化文件表、`BlobRef` 和生成时的 `seen` 向量。
- 快照不可变；`snapshotId` 包含 `<createdAtMs>-<deviceId>-<contentHash>`。选择快照时不依赖单一时钟，而是筛选格式版本/vaultId 匹配、因果 `seen` 不被其他候选支配、且从该 `seen` 到当前 heads 之间所需 commit 仍完整保留的快照。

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

### 7.4 冲突处理与跨平台碰撞裁决

**冲突判定**：本地 pending op 与远端 commit 都修改同一规范路径，且两者互不在对方的 `seen` 向量中（并发修改），或上传前发现远端已有不同的 `baseBlob`。

#### 分层细粒度三方合并（`ConflictResolver`）

| 层级 | 触发条件 | 策略与回退 |
| :--- | :--- | :--- |
| **L0 快速通道** | `local === remote` 或单边等于 `base` | 直接快进，零计算开销 |
| **L1 行级合并** | 双方均修改文本 | 按 `\n` 切分调用 `node-diff3`；无冲突块则直接输出 |
| **L2 句/词级二次合并** | L1 存在冲突块，且三方片段均 ≤ 64 KiB、非二进制 | 仅对冲突块做细粒度切分：优先按中英文句读标点 `/(?<=[。！？；.!?;，,\n])/` 切分跑三方合并；若仍冲突，尝试 `Intl.Segmenter(undefined, { granularity: "word" })` |
| **L3 硬冲突双保留** | L2 仍有重叠编辑、缺少 `base`、超时或未通过语法护栏 | 保留本地内容（**绝不向活跃编辑器插入 `<<<<<<<`**），远端写入 `原名.conflict-<deviceId>-<YYYYMMDD-HHmmss>.md` 并轻提示 |

**L2 语法安全护栏（任一不满足即直接回退 L3）**：
- 冲突块位于 YAML Frontmatter（文件顶部 `--- ... ---` 之间）内部；
- 合并结果中代码围栏（```` ``` ```` / `~~~`）开闭数量与三方预期不一致；
- 合并结果中 Markdown 表格同一行的列数（`|` 分隔）发生变化。

#### 其他冲突与跨平台大小写裁决
- **二进制/大文件**：保留本地版本，远端版本保存为冲突副本。
- **Delete vs. Modify（编辑优先）**：并发删除与修改时，**Modify 胜过 Delete**——保留修改方的最新内容，删除方拉取后复活该文件并弹轻提示，绝不静默丢失用户刚写完的笔记。
- **Rename vs. Modify**：重命名只改路径；若旧路径并发出现新修改，先按冲突副本保留修改，再应用重命名。
- **大小写碰撞（macOS/Windows 大小写不敏感 FS）**：
  - 同文件仅改大小写（`rename` op）：通过同目录临时中转名 `<name>.__wugan_case_tmp__` 两步重命名，确保磁盘大小写实际生效；
  - 双端并发创建同名异大小写文件（如 `Note.md` vs `note.md`）：按 `(createdAtMs, deviceId)` 字典序较小者保留原路径；较大者自动落盘为 `<stem>.case-conflict-<deviceId><ext>` 并生成一条显式 `rename` op 推回远端，确保全网收敛到无碰撞状态。
- **活跃编辑器保护**：
  - 最近 2 秒内有键盘输入：延迟 2–3 秒，等停笔后再处理；
  - 合并通过 `vault.process()` 或编辑器事务写回，尽量保持光标/滚动位置；
  - 输入法组合（IME composition）期间绝不覆盖当前文档。

### 7.5 提交批量与对象数量控制

- 每次同步只生成一个 commit，最多 256 条 op 或 512KB；短时间多次编辑由调度器合并到同一 commit，超过上限才拆成连续 seq。
- commit key 使用 12 位补零序号，读取方用一次 List + `StartAfter` 定位缺口，避免每个 commit 一次 List。
- 离线很久产生大量 commit 时，后续版本可增加不可变 segment 对象打包连续 seq 区间；v1 先用单 commit 对象，保持协议简单。

### 7.6 崩溃恢复与 Outbox 加密幂等

本地 IndexedDB 维护 `outbox`，在任何远端写入前先持久化本次待提交内容与**确定性加密材料**：

```text
Preparing -> BlobsUploaded -> CommitUploaded -> HeadUploaded -> Ack
```

```ts
interface OutboxEntry {
  seq: number;
  state: "Preparing" | "BlobsUploaded" | "CommitUploaded" | "HeadUploaded" | "Ack";
  commitBytesSha256?: string;   // 进入 CommitUploaded 前冻结，重试必须校验一致
  blobs: Array<{
    path: string;
    plainSha256: string;
    kind: "single" | "chunked";
    nonceBase64: string;        // 单对象 blobNonce 或分片 manifestNonce
    targetBlobIds: string[];    // 含 manifestBlobId 与各 chunkBlobId
    uploadedIndices: number[];  // 支持大文件分片断点续传
  }>;
  createdAtMs: number;
}
```

恢复规则：
- **崩溃在 `Preparing`**：检查每个待传文件的当前磁盘 `plainSha256`。若一致，**必须复用 `nonceBase64`** 重新加密并跳过 `uploadedIndices` 已上传分片，保证产物 `blobId` 比特级一致、不产生孤儿密文；若磁盘已被用户再次改动，直接作废本次 `Preparing` 草稿，重新打包当前最新状态。
- **崩溃在 `BlobsUploaded` / `CommitUploaded` / `HeadUploaded`**：冻结的 commit 内容不可变更，严格按原 `seq` 和 `commitBytesSha256` 续传到 `Ack`；期间新产生的本地编辑一律进入 `seq + 1`。
- **防覆盖校验**：启动扫描 `outbox` 恢复半提交时，若远端同一 `seq` 内容 hash 与 `outbox` 不一致，立即停止同步并报告损坏，绝不自动覆盖。

### 7.7 保留与无锁安全 GC 规则

- **v1 运行模式（只增不删优先）**：个人笔记库增量存储成本极低，而 GC 是唯一会删除云端数据的破坏性操作。因此 **v1 默认关闭自动后台 GC**，仅在桌面端设置页提供「手动清理（支持 Dry-run 预览）」命令；自动后台 GC 留待同步核心稳定运行后在 v2 开启。
- **保留门槛**：
  - Commit：每台设备至少保留最近 30 天且至少最近 1000 个 seq；只有该设备自己可以删除自己过期的 commit，并同步更新 `minRetainedSeq`。
  - Snapshot：至少保留最近 3 个有效快照或 30 天；快照引用的所有 blob/manifest/chunk 全部视为 pinned。
- **无锁安全 GC 状态机（Mark → Recheck → Sweep）**：
  1. **`SnapshotHeadsT0`**：`List wugan/heads/`，记录所有设备的 `(deviceId, etag)` 映射 `headsAtT0`。
  2. **`BuildReachableSet`**：遍历全部保留期内的 `snapshots/`、`commits/` 与本地 `outbox`，收集可达引用集合 `ReachableSet`；遇到 `kind: "chunked"` 时必须展开 `manifestBlobId` 及其全部 `chunks[].blobId`。
  3. **`ScanCandidates`**：列举 `wugan/blobs/`，仅挑选 `blobId ∉ ReachableSet` 且对象年龄大于 **37 天**（`30 天保留期 + 7 天安全缓冲`）的候选对象。
  4. **`PreSweepRecheck`（防并发竞态屏障）**：执行删除前再次 `List wugan/heads/` 得到 `headsAtT1`。**只要任意设备的 `etag` 相对 `headsAtT0` 发生变化或出现新设备，立即中止本轮 Sweep**，不删除任何对象。
  5. **`ExecuteSweep`**：按批删除（单次上限 500 个），遇错立即停止。

## 8. 本地状态（IndexedDB）与凭据隔离

### 8.1 凭据与设备身份隔离（严禁落入 `data.json`）

Obsidian 插件默认的 `.obsidian/plugins/wugan-sync/data.json` 位于 Vault 目录内，极易随网盘备份或 Git 泄露，甚至在跨设备复制时造成两台设备共用同一 `deviceId`（直接击穿单写者日志假设）。因此强制分层存储：
- **仅存设备本地（IndexedDB / `localStorage` / 平台安全存储，绝不写入 Vault 目录）**：`deviceId`、S3 `accessKeyId` / `secretAccessKey`、以及 `extractable: false` 的 Web Crypto `CryptoKey`（派生后的 `vaultMasterKey` / `contentKey` / `metaKey`）。
- **可存 `data.json`**：仅放非敏感、可跨端共享的偏好设置（如防抖时长、忽略规则、状态栏显示选项）。

### 8.2 IndexedDB 数据库 `wugan-sync`

独立数据库 `wugan-sync`，不使用旧插件的任何 store/key，精简为 5 张表（砍掉二进制 `blobCache` 与跨周期 `blobsMeta`）：

| store           | key      | value                                                                                 |
| :-------------- | :------- | :------------------------------------------------------------------------------------ |
| `meta`          | 固定 key | `schemaVersion`、`vaultId`、`deviceId`、`seen` 向量、`crypto` 参数、不可导出 `CryptoKey` |
| `files`         | `path`   | 已同步文件表：`blob`（`BlobRef`）、`foldPath`（索引）、`mtimeMs`、`lastCommit`        |
| `pending`       | `opId`   | 待推送 op、重试次数、创建时间                                                         |
| `outbox`        | `seq`    | 待提交 commit 字节/hash、确定性加密 `nonceBase64`、分片上传进度、当前状态             |
| `textBaseCache` | `blobId` | **仅存 Markdown 文本基线**（gzip 压缩，20–50 MiB 有界 LRU），绝不缓存二进制附件       |

写入策略：
- 启动时把 `files` 索引加载到内存 Map，运行期 write-through。
- 一次同步批次只在最后用 **一个 `readwrite` 事务** 批量提交变化项。
- 无变化的探针不写 IndexedDB；不再每次同步把全量文件表 `JSON.stringify` 写盘。
- 升级 schema 时按版本逐级迁移，迁移前先备份元数据。

### 8.3 `.obsidian/` 同步边界与默认忽略规则

- **永久强制忽略（不可关闭）**：`.git/**`、`.trash/**`、`.DS_Store`、`Thumbs.db`、`desktop.ini`、`~$*`、`*.tmp`、`.obsidian/plugins/wugan-sync/data.json`、`.obsidian/workspace.json`、`.obsidian/workspace-mobile.json`。
- **v1 默认忽略 `.obsidian/**`**（仅同步笔记与附件）；后续若提供「同步配置」可选开关，采用**白名单优先**（仅同步 `app.json`、`appearance.json`、`hotkeys.json`、`snippets/**`、`themes/**` 及用户勾选的插件配置），避免双端同时打开 Obsidian 引发高频乒乓同步。

## 9. 加密设计（信封加密 + 标准 AEAD）

不使用 RClone/OpenSSL 格式，不兼容旧密文：

1. **默认开启端到端加密（信封加密架构）**：
   - 初始化 Vault 时，由 CSPRNG 生成随机 32 字节 **`vaultMasterKey`**；
   - 用户口令 + `vault.json` 中随机 16 字节 `salt`，经原生 Web Crypto **`PBKDF2-SHA256`（600,000 次迭代）** 派生出 **`kek`（Key Encryption Key）**；
   - 使用 `kek` 加密包裹 `vaultMasterKey` 得到 `wrappedMasterKey` 写入 `vault.json`（`kdf` 字段预留 `"argon2id"` 以便未来按需升级，v1 不引入 WASM/Worker 负担）。
2. **子密钥派生与口令校验**：
   - `HKDF-SHA256(vaultMasterKey, info)` 派生出 `contentKey`、`metaKey` 两把子密钥；
   - `vault.json` 中的 `keyCheck` 使用 `metaKey` 加密固定常量 `"wugan-key-check-v1"`（AAD 绑定 `vaultId`）；新设备接入或解锁时先解密校验 `keyCheck`，口令错误立即明确提示。
3. **对象级标准 `AES-256-GCM`**：
   - commit / snapshot 使用随机 96-bit nonce；
   - 单对象 blob 与大文件 4 MiB 独立分片均使用独立随机 96-bit nonce 与严格 AAD 绑定（见 6.4）。
4. **加密范围**：
   - blob / 分片：正文加密；
   - commit / snapshot / ChunkManifest：文件名、路径、元数据加密；
   - `head` 与 `vault.json`：仅含设备 id、序号、KDF 参数与加密后的 `wrappedMasterKey`/`keyCheck`，不含路径/正文。
5. **完整性与密钥驻留**：
   - 解密后校验内容 hash 与 `plainSha256` / `blobId` 对应关系；损坏对象拒绝覆盖本地文件并标记为待恢复；
   - 解锁后的 `CryptoKey` 以 `extractable: false` 存于本地 IndexedDB，锁定/卸载时清除。
6. **零迁移修改密码**：
   - 受益于信封加密，用户修改口令时只需用新口令派生的 `newKek` 重新包裹同一个 32 字节 `vaultMasterKey` 并更新 `vault.json`，**< 100ms 完成，无需重传任何历史 blob 或 commit**。
7. **密码丢失不可恢复**：明确提示用户保存恢复密码；不提供后门密钥托管。

## 10. 调度与无感体验

### 10.1 触发器与移动端生命周期

- **本地编辑**：`modify` 停笔防抖 1.2 秒（最长等待 15 秒）；`create/delete/rename` 防抖 500ms 批量合并。
- **切回前台**：`visibilitychange(visible)` / `window.focus` 时，以**墙钟时间差** `Date.now() - lastProbeAtMs` 判断（而非依赖易漂移的 `setTimeout`），超过 3 秒冷却即刻探针。
- **进入后台（移动端关键保护）**：监听 `visibilitychange(hidden)` / `pagehide`，立即通过 `AbortController` 温和中止未进入不可逆阶段的探针/拉取，防止 WebView 冻结导致半截请求卡死。
- **网络恢复**：`online` 事件延迟 1 秒重放离线队列。
- **活跃窗口后台**：指数退避探活 `60s → 3min → 10min`，可关闭；移动端进入后台暂停。
- **手动**：命令面板提供「立即同步 / 全量校验快照 / 手动清理 Dry-run」。

### 10.2 状态与通知

- 状态栏：`✓ 已同步`、`☁ 待同步 N`、`⟳ 同步中`、`⚠ 需处理`。
- 只有不可自愈错误弹 Notice：凭证失效、桶权限拒绝、密码错误、远端格式不兼容、快照缺失。
- 普通离线/超时/重试只在状态栏展示，不打断写作。

### 10.3 调度器与单机并发锁

- 同步引擎入口统一通过 **`navigator.locks.request("wugan-sync:" + vaultId, { ifAvailable: true }, ...)`** 获取单机互斥锁，天然防止桌面多窗口或重入并发写坏 `outbox` 和 IndexedDB。
- 同一时刻只允许一个同步循环；正在同步时新事件只标记 `dirty`，结束后补跑。
- 本地写入优先于远端拉取，避免用户刚写的内容被远端旧版本覆盖。
- 同步循环可取消：插件卸载、切换 vault、锁定/修改密码时立即触发 `AbortController` 并清理定时器。

## 11. 存储适配器与 OSS/S3 要点

`RemoteStore` 接口：

```ts
interface PutOptions {
  ifNoneMatch?: "*"; // 仅用于 vault.json 首次防脑裂初始化；后端不支持时降级回读校验
  signal?: AbortSignal;
}

interface RemoteStore {
  list(prefix: string, options?: { startAfter?: string; signal?: AbortSignal }): Promise<RemoteObject[]>;
  head?(key: string, signal?: AbortSignal): Promise<RemoteObject | null>;
  get(key: string, options?: { etag?: string; signal?: AbortSignal }): Promise<RemoteObject | null>;
  put(
    key: string,
    body: ArrayBuffer,
    contentType: string,
    options?: PutOptions
  ): Promise<RemoteObject>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}
```

S3 兼容适配器（v1 首选）：

- 传输优先走 Obsidian `requestUrl`，避免浏览器 CORS 问题，且不依赖 Node.js 内置模块。
- 大文件已拆分为独立 4 MiB 分片对象，无需 S3 Multipart Upload（避开 5 MiB 分片下限与 `requestUrl` OOM）。
- 支持 SigV4 签名；HTTPS 下可选 `UNSIGNED-PAYLOAD` 减少移动端上传前 SHA-256 计算，网关拒绝时自动回退。
- 阿里云 OSS：默认 Virtual-Hosted Style；`DeleteObjects` 必须带 `Content-MD5`；批量删除按 500–1000 个 key 分片。
- 由于采用单写者 head + 不可变 blob，**日常同步不依赖 `If-Match` 条件写，也不需要 `CopyObject` 重命名**：OSS 原生可用，重命名零流量由内容寻址天然保证。
- 对 `wugan/heads/`、`wugan/snapshots/`、`wugan/vault.json` 请求带 `Cache-Control: no-cache`，避免自定义域名/CDN 缓存陈旧 ETag。
- 重试：对 429/503/网络超时做指数退避 + 抖动；上传并发双车道（小文件 16；大文件分片桌面 4 / 移动 2）。

后续适配器：WebDAV 只需实现同一 `RemoteStore` 接口；同步引擎、冲突、加密逻辑不变。

## 12. 测试与验证策略

- **单元测试**：schema 校验、路径 NFC 规范化与大小写碰撞裁决、commit 编解码、因果向量比较、分层三方合并（含中文长段落、Frontmatter/代码围栏护栏、Delete vs. Modify）、快照选择、信封加密与分片 AEAD 固定测试向量。
- **假远端与故障注入**：内存 `FakeRemoteStore` 模拟空桶并发初始化脑裂、多设备并发、分片中断续传、丢包、重复 PUT、ETag 变化、超窗口断层复活（`SNAPSHOT_CATCHUP`）、GC 期间并发写入中止（`PreSweepRecheck`）。
- **多设备仿真**：3 台设备并发修改同一文件、离线超 30 天重连、僵尸设备回收复活、删除与重命名竞争、大小写碰撞收敛。
- **本地存储测试**：IndexedDB 适配器（`fake-indexeddb`）验证单事务批量提交、Outbox 确定性加密重试幂等与 schema 迁移。
- **性能门槛**：万级文件无变更探针 0 次 IDB 写入；单篇笔记保存到远端 commit 可见 ≤ 300ms（同区 OSS 目标）；主线程同步逻辑单次 < 8ms；大文件上传单请求严格 ≤ 4 MiB + 28 B。
- **每个里程碑**：`pnpm typecheck`、`pnpm build`、`pnpm check`、`pnpm test` 全绿。

## 13. 实施路线图

| 阶段   | 交付                                                                                                   | 验收标准                                                            |
| :----- | :----------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ |
| **M0** | 脚手架、StateStore（5 表）、信封加密 CryptoProvider（PBKDF2-SHA256）、独立分片编解码、路径规范化、Vitest | 单测覆盖编解码、信封加密/改密、分片 AAD、IndexedDB 迁移与凭据隔离   |
| **M1** | S3 适配器、空桶防脑裂初始化、单对象/分片推送与拉取、单设备端到端                                       | 跨设备保存秒级同步；大文件分片断点续传；无变更探针只 List heads     |
| **M2** | 分层三方合并（L0–L3）、Modify > Delete、大小写碰撞、活跃编辑器保护、离线队列、Outbox 确定性崩溃恢复  | 多设备并发仿真 0 丢字；中文段落减少误冲突；崩溃重启比特级幂等续传   |
| **M3** | 因果快照生成、`SNAPSHOT_CATCHUP` 断层降级追赶、僵尸 Head 清理与手动安全 GC（Dry-run + Recheck）        | 新设备冷启动与超 30 天离线复活不丢数据；GC 遇并发写入自动安全中止   |
| **M4** | `navigator.locks` 调度、移动端切后台中止、状态栏、设置页、信封改密流程                                 | 切前台 < 1s 对齐；打字不卡顿；iOS 切后台无挂死；`data.json` 零密钥  |
| **M5** | WebDAV 适配器 / 只读导出工具 / v2 自动后台 GC（可选）                                                  | 同一套核心协议在第二个存储后端通过集成测试                          |

## 14. 刻意不做（v1 Non-Goals）

- 不兼容 Remotely Save 的任何本地/远端数据格式、密文格式、设置项。
- 不支持直接用 rclone、S3 控制台或第三方工具修改远端仓库（v1 远端是插件私有仓库；以后可做只读导出）。
- 不做服务端推送、多用户实时协同、端到端实时同步（对象存储物理上做不到）。
- 不引入 Node.js 内置模块或 Electron 专属 API，也不在 v1 引入 Argon2id WASM Worker，保持包体与移动端稳定。
- 不做复杂的分布式共识/多写者 CAS；每台设备只写自己的流，冲突交给因果向量与合并层。
- 不在 v1 开启自动后台 GC，也不在 v1 同步空文件夹或 `.obsidian/` 工作区文件。
- 不引入重型前端框架或 ORM，保持包体与启动速度。

## 15. 已确定的产品决策

1. v1 首发只做 S3 兼容后端（阿里云 OSS 深度适配，同时兼容 R2 / AWS / COS / MinIO）；WebDAV 放到 M5。
2. 默认开启端到端加密：采用**信封加密 + 原生 `PBKDF2-SHA256`（600k）+ 标准 `AES-256-GCM` 随机 nonce**；支持零迁移快速改密；允许显式关闭进入明文模式；密码丢失不可恢复。
3. 明文超过 4 MiB 自动切分为**独立内容寻址 4 MiB 分片对象 + 加密 `ChunkManifest`**，彻底消除 `requestUrl` 内存峰值并支持断点续传。
4. `deviceId`、云存储密钥与不可导出 `CryptoKey` 严禁落入 Vault 目录的 `data.json`；v1 默认忽略 `.obsidian/**`。
5. 加密模式不做跨设备内容去重，也不维护跨周期 `blobsMeta` 表；重命名/移动仍零正文流量。
6. 并发删除与修改遵循 **Modify > Delete（编辑优先）**；中文长段落启用 L2 句/词级二次合并与语法安全护栏。
7. v1 保持只增不删（Append-only），仅提供桌面端手动清理（Dry-run + `PreSweepRecheck` 防竞态）；自动后台 GC 留待 v2。
8. 旧 Remotely Save 远端导入只作为后续独立只读工具，不进入核心同步协议。
