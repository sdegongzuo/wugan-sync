# 无感同步：全新同步架构设计（v1）

> 本文是「无感同步」插件的独立架构设计。
> 明确**不复用 Remotely Save 的任何代码、协议、存储格式和状态模型**：没有 `pro/`、没有 `sync.ts`、没有 `_rs_meta/devices`、没有 `prevSync`、没有 RClone/OpenSSL 密文兼容负担。

---

## 1. 目标与边界

面向个人 Obsidian 知识库（500–30,000 篇笔记，2–5 台设备），运行在桌面 Electron 与移动端 WebView。

| 场景               | 目标体验                          | 设计手段                                            |
| :----------------- | :-------------------------------- | :-------------------------------------------------- |
| 保存一篇笔记       | 约 150–300ms 内静默上传           | 本地脏队列 + 不可变 blob + 设备提交流               |
| 切回 Obsidian      | 约 500ms 内看到其他设备的最新改动 | 启动/前台一次 `heads/` 探针                         |
| 没有变化时         | 1 次轻量 List，不下载正文         | 只比较每台设备 `head.json` 的 ETag                  |
| 打字               | 不卡顿、不跳光标                  | 停笔防抖 + 活跃编辑器安全合并 + 大文件加密放 Worker |
| 断网写作           | 不弹错，联网后自动补齐            | 持久化 pending 队列 + `online` 重放                 |
| 两端同时改同一文件 | 不丢字、不静默覆盖                | 因果向量 + 三方合并 + 冲突副本                      |

物理边界：对象存储没有服务端推送。单人跨设备切换可以做到无感；两台设备同时亮屏时，最低只能做到活跃期 10–15 秒的轻量探针。

---

## 2. 与旧基建彻底切割

新插件从第一行代码开始就是自己的模型：

- 不读取、不写入 Remotely Save 的 `data.json`、IndexedDB、`_rs_meta/` 或任何旧远端目录。
- 不兼容 RClone/OpenSSL 密文格式，也不要求把加密笔记伪装成旧客户端可读的文件。
- 不使用 `prevSync`、`SyncPlan`、`fsEncrypt`、`fsS3` 或 `pro/src/sync.ts` 的任何接口。
- 远端不再是“用户笔记原样散落在桶根目录”，而是插件自己的私有对象仓库：**内容寻址 blob + 设备提交流 + 快照**。
- 代价：桶不能直接用 rclone/控制台浏览成笔记目录。v1 不做双向兼容；以后可以另做只读导出/镜像工具。

---

## 3. 设计原则

1. **本地优先**：Obsidian 里的文件是唯一事实来源，远端只是可合并的副本。
2. **不可变对象**：blob、commit、snapshot 一旦写入就不修改；每台设备只覆盖自己的 `head.json`。
3. **单写者流**：每台设备只写自己的提交流，天然避开 OSS 不支持 `If-Match` 条件写的问题。
4. **内容寻址**：重命名/移动只改元数据，不传输正文；同一内容不会重复上传。
5. **浏览器优先**：只使用 Web API 与 Obsidian API，不依赖 Node.js 内置模块，默认兼容移动端。
6. **失败可恢复**：先写 blob，再写 commit，最后更新 head；任何一步中断都不会破坏已提交状态。
7. **核心纯函数化**：协议、合并、状态转换不依赖 Obsidian，便于单元测试和多设备模拟。
8. **零信任远端**：文件名、路径、正文默认全部端到端加密，远端只看到不可读的对象。

---

## 4. 技术选型（最新稳定方案）

| 领域        | 选型                                                                                                 | 原因                                                |
| :---------- | :--------------------------------------------------------------------------------------------------- | :-------------------------------------------------- |
| 语言        | TypeScript 7，`strict`                                                                               | 最新原生编译器，类型安全、检查快                    |
| 构建        | esbuild 0.28，CJS 单文件 `main.js`                                                                   | Obsidian 插件标准产物，构建快                       |
| 规范/格式化 | Biome 2                                                                                              | 一体化 lint + format，速度快                        |
| 单元测试    | Vitest + fake-indexeddb                                                                              | ESM/TS 原生、快、适合纯核心与 IndexedDB 测试        |
| 本地状态    | 原生 IndexedDB + 内存 write-through 索引                                                             | 不引入 localForage 旧层；支持单事务批量写与版本迁移 |
| 加密        | Web Crypto：AES-256-GCM 随机 nonce；Argon2id（WASM Worker，M0 基准测试后定默认）+ PBKDF2-SHA256 回退 | 使用标准原语，不自创密码组合；移动端可实测选择      |
| 压缩        | 原生 `CompressionStream("gzip")`                                                                     | 只压缩 commit/snapshot 等元数据，不压缩正文 blob    |
| 网络        | Obsidian `requestUrl` 优先，`RemoteStore` 抽象                                                       | 避免 CORS，不依赖 Node 内置模块                     |
| UI          | Obsidian 原生 DOM/Setting API                                                                        | 无额外框架、移动端一致                              |

目标运行环境：桌面 Electron + 移动端 WebView；不引入 Node.js 内置模块、不依赖 Electron 专属 API。

---

## 5. 总体架构

```mermaid
flowchart TD
    UI["Obsidian 生命周期 / 设置页 / 状态栏"] --> SCH["Scheduler 调度器"]
    SCH --> ENG["SyncEngine 同步引擎"]
    ENG --> LOC["LocalVaultAdapter 本地文件适配"]
    ENG --> STATE["StateStore (IndexedDB)"]
    ENG --> CRYPTO["CryptoProvider 加密/解密 Worker"]
    ENG --> REMOTE["RemoteStore 接口"]
    REMOTE --> S3["S3 兼容适配器 (OSS/R2/AWS/COS/MinIO)"]
    REMOTE --> WD["WebDAV 适配器 (后续)"]
    ENG --> CONFLICT["ConflictResolver 冲突合并"]
    ENG --> SNAP["SnapshotManager 快照/恢复"]
```

模块边界：

- `src/core/`：纯类型、错误、ID、时间/因果工具，不导入 Obsidian。
- `src/local/`：Vault 事件监听、活跃编辑器保护、本地 IndexedDB 状态。
- `src/crypto/`：KDF、AEAD、blob 编码，不接触网络；大文件操作在 Worker 中执行。
- `src/remote/`：`RemoteStore` 接口 + S3 适配器，后续可替换成 WebDAV。
- `src/sync/`：commit 编解码、拉取/推送、冲突、快照、同步状态机。
- `src/ui/`：设置页、状态栏、Notice。
- `src/main.ts`：只做组装和生命周期注册。

---

## 6. 远端仓库格式

远端根目录下的布局（`<remoteRoot>` 可由用户配置前缀）：

```text
<remoteRoot>/
└── wugan/
    ├── vault.json                              # 仓库元数据（不含密钥/正文）
    ├── heads/
    │   └── <deviceId>.json                     # 每台设备唯一可变的文件（单写者）
    ├── commits/
    │   └── <deviceId>/<000000000123>.json.gz[.enc] # 不可变提交批次（seq 12 位补零）
    ├── blobs/
    │   └── <blobId>                            # 不可变内容块
    └── snapshots/
        └── <snapshotId>.json.gz[.enc]          # 不可变全量快照
```

为什么把 head 放在 `heads/` 而不是 `devices/<id>/head.json`：List `wugan/heads/` 一次请求就能拿到所有设备的 ETag，不需要为每台设备单独 List 前缀。

### 6.1 `vault.json`

公开可读的仓库说明，只包含：

```ts
interface VaultMeta {
  formatVersion: 1;
  vaultId: string;
  crypto: null | {
    algorithm: "AES-256-GCM";
    kdf: "argon2id" | "pbkdf2-sha256";
    params: Record<string, number>;
    salt: string; // base64
  };
}
```

不包含密码、密钥、文件名或正文。

### 6.2 `head.json`

每台设备只覆盖自己的 head，永远不写其他设备的 head：

```ts
interface DeviceHead {
  formatVersion: 1;
  deviceId: string;
  latestSeq: number;
  minRetainedSeq: number;
  updatedAtMs: number;
}
```

其他设备探活只需要 List `heads/` 并比较 ETag，不需要下载任何笔记或日志。

### 6.3 Commit 与操作

每个 commit 是不可变对象，一次同步写一个或多个 commit，每个 commit 限制在 256 条 op 或 512KB 以内：

```ts
interface Commit {
  formatVersion: 1;
  vaultId: string;
  deviceId: string;
  seq: number;
  lamport: number;
  seen: Record<string, number>; // 提交时已知的各设备最大 seq
  createdAtMs: number;
  ops: Op[];
}

type Op =
  | {
      kind: "put";
      path: string;
      blobId: string;
      size: number;
      mtimeMs: number;
      baseBlobId?: string;
    }
  | { kind: "delete"; path: string; baseBlobId?: string }
  | { kind: "rename"; from: string; to: string; baseBlobId?: string }
  | { kind: "mkdir"; path: string }
  | { kind: "rmdir"; path: string };
```

`seen` 是轻量因果向量：接收方据此判断两个修改是否并发。`baseBlobId` 表示这次修改基于哪个版本，用于三方合并。

### 6.4 Blob

- 明文模式：`blobId = SHA-256(plaintext)`；加密模式：`blobId = SHA-256(完整存储对象字节)`，对象字节包含随机 nonce 与密文，因此不可变且不会因内容相同而覆盖不同密文。
- 加密模式**不跨设备去重**（同一明文在不同设备会生成不同密文与不同 blobId），这是为了坚持标准随机 nonce、避免自创确定性加密。同一设备内可用本地 `blobsMeta` 复用已上传 blob；重命名/复制/移动只产生新的 commit op，仍然零正文流量。
- blob 一旦写入不可变；同一设备重复上传同一 blobId 时内容一致，幂等。
- 加密格式使用标准 **AES-256-GCM + 随机 nonce**：
  - 每个 blob 有随机 16 字节 `blobNonce`（写入 blob 头）；
  - 每个 4 MiB 分块使用独立随机 96-bit nonce，格式为 `nonce(12) || ciphertext || tag(16)`；
  - AAD 绑定 `formatVersion + vaultId + blobNonce + chunkIndex + totalChunks`；
  - 解密后校验 `blobId`、总长度与分块完整性。

---

## 7. 同步协议

### 7.1 推送（本地保存 → 远端）

```mermaid
sequenceDiagram
    participant L as 本地 SyncEngine
    participant R as RemoteStore
    Note over L,R: 写入顺序：blob → commit → head
    par 并行上传新内容
        L->>R: PUT blobs/<blobId>（小文件并发 16，大文件 2）
    end
    L->>R: PUT commits/<me>/<seq>.json.gz[.enc]
    R-->>L: 200
    L->>R: PUT heads/<me>.json
    R-->>L: 200
    L->>L: 更新本地 seen/head 缓存与 IndexedDB
```

关键规则：

- 先确保所有引用的 blob 已上传，再上传 commit，最后更新 head。
- 如果 commit 写完但 head 没更新：其他设备看不到该 commit，本机下次重试会复用同一 seq 重新写 commit/head；不会产生半提交状态。
- 如果 blob 写完但 commit 失败：只是产生孤儿 blob，由后台 GC 清理。
- 本地内容未变化的 rename 只写 rename op，零正文上传。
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
    L->>R: GET seq > seen[device] 的 commits
    R-->>L: commit 批次
    L->>L: 按因果顺序应用 op，必要时 GET base/remote blob
    L->>L: 成功落盘后更新 seen，失败则保持原 seen 重试
```

- `head` 的 ETag 没变就跳过该设备。
- 同一设备必须按 seq 连续拉取；发现缺口说明对方日志被清理，进入快照恢复流程。
- 应用远端 op 时，先查本地 pending 队列和本地 base 版本；没有冲突才直接写盘。
- `seen` 只在本地文件成功落盘后推进，避免崩溃导致漏同步。
- 拉取 commit 时用 List `commits/<deviceId>/` + `StartAfter` 一次拿到缺口区间的 key（12 位补零保证字典序等于 seq 顺序），再按需 GET；离线很久时避免逐个猜对象名。

### 7.3 冷启动、落后超窗口与快照

- 任意设备每累计 200 个 commit 或每 24 小时，后台生成一次全量快照：`snapshots/<snapshotId>.json.gz[.enc]`，包含完整文件表、blob 引用和生成时的 `seen` 向量。
- 新设备首次连接或发现某设备 `minRetainedSeq` 已超过本地 `seen`：
  1. List `snapshots/`，按因果覆盖选择有效快照；
  2. 下载快照，校验后建立本地文件表；
  3. 从快照的 `seen` 之后补拉各设备 commit。
- 如果找不到快照且日志已过期：状态栏提示“需要一台已有完整数据的设备在线生成快照”，不猜、不破坏本地数据。
- 快照不可变，多台设备同时写快照也不会互相覆盖。`snapshotId` 包含 `lamport + deviceId + contentHash`；快照内容包含 `seen` 向量与 `lamport`。读取方不能只按 `createdAtMs`（设备时钟可能不准）选择，而是：
  - 过滤格式版本/vaultId 匹配的快照；
  - 选择 `seen` 因果上不被其他候选支配、且从该 `seen` 到当前 heads 之间所需 commit 仍完整保留的快照；
  - 若所选快照无法补齐 commit，则尝试下一个候选；全部失败才提示需要在线设备生成快照。

### 7.4 冲突处理

**冲突判定**：本地 pending op 与远端 commit 都修改同一路径，且两者互不在对方的 `seen` 向量中（并发修改），或上传前发现远端已有不同的 `baseBlobId`。

处理策略：

- **Markdown 文本**：取三方内容 `baseBlobId`（本地缓存或从远端按 id 读取）、本地内容、远端内容，做三方合并。
  - 无硬冲突：生成合并后的 blob，写本地并提交一个新的合并 commit（`seen` 包含远端 seq）。
  - 有硬冲突：本地保留用户当前内容，远端内容静默保存为 `原文件名.conflict-<deviceId>-<时间>.md`，状态栏轻提示；**绝不往活跃编辑器正文插入 `<<<<<<<`**。
- **合并实现**：直接使用成熟 diff3 库（最新版 `node-diff3`，封装在 `ConflictResolver` 内），不自写 diff/merge 算法；库异常或超时按硬冲突处理。若 `baseBlobId` 已被 GC 且本地缓存也没有，直接降级为冲突副本，绝不丢内容。
- **二进制/大文件/无法合并的文本**：保留本地版本，远端版本保存为冲突副本，保证两端内容都在。
- **删除 vs 修改**：并发的 delete 与 put 视为冲突，优先保留修改内容为冲突副本，不静默丢失。
- **重命名 vs 修改**：重命名只改路径；若旧路径并发出现新修改，先按冲突副本保留修改，再应用重命名。
- **活跃编辑器保护**：
  - 最近 2 秒内有键盘输入：延迟 2–3 秒，等停笔后再处理；
  - 合并通过 `vault.process()` 或编辑器事务写回，尽量保持光标/滚动位置；
  - 输入法组合期间绝不覆盖当前文档。

### 7.5 提交批量与对象数量控制

- 每次同步只生成一个 commit，最多 256 条 op 或 512KB；短时间多次编辑由调度器合并到同一 commit，超过上限才拆成连续 seq。
- commit key 使用 12 位补零序号，读取方用一次 List + `StartAfter` 定位缺口，避免每个 commit 一次 List。
- 离线很久产生大量 commit 时，M3 可增加不可变 segment 对象（把连续 seq 区间打包成一个对象）；head 增加可选 `segmentBaseSeq` 字段，按同一协议读取。v1 先用单 commit 对象，保持协议简单。

### 7.6 崩溃恢复与幂等

本地 IndexedDB 增加 `outbox`，在任何远端写入前先持久化本次待提交内容：

```text
Preparing -> BlobsUploaded -> CommitUploaded -> HeadUploaded -> Ack
```

- `Preparing`：收集 ops、上传所需 blob，生成确定字节的 commit 并写入 `outbox`（记录 seq、hash、字节/引用）。
- 同一个 seq 永远只对应同一份 commit 字节与 hash；重试必须复用 outbox，不能为同一 seq 生成不同内容。
- 崩溃在 commit 上传前：重启后按 outbox 重传同一 commit。
- 崩溃在 commit 上传后、head 更新前：重启后检查/复用远端同一 commit，再补写 head；新编辑进入 seq+1，不覆盖 seq。
- head 更新成功后，才在一个 IndexedDB 事务里清 outbox、清已确认 pending、推进本地 head/seen。
- 启动时先扫描 outbox 恢复半提交；若远端同一 seq 内容 hash 与 outbox 不一致，停止同步并报告损坏，不自动覆盖。

### 7.7 保留与 GC 规则

- **Commit 保留**：每台设备至少保留最近 30 天且至少最近 1000 个 seq 的 commit；只有该设备自己可以删除自己过期的 commit，并同步更新 `minRetainedSeq`。
- **Snapshot 保留**：至少保留最近 3 个有效快照或 30 天；快照引用的 blob 全部视为 pinned，不可删除。
- **Blob GC**：只删除同时满足以下条件的 blob：
  1. 不被任何保留中的 commit、snapshot、outbox 引用；
  2. 对象年龄超过 30 天；
  3. 不在本地 `blobCache` / 任何活跃设备当前 head 窗口需要的集合里。
- GC 由后台在同步结束后执行，采用 mark-sweep（先 List/收集引用集合，再分批删除），异常立即停止，不做激进清理。
- 若某设备离线超过保留窗口，回来时走快照恢复；若冲突合并需要的 base blob 已被 GC，降级为冲突副本，保证数据不丢。

---

## 8. 本地状态（IndexedDB）

独立数据库 `wugan-sync`，不使用旧插件的任何 store/key：

| store       | key      | value                                                                       |
| :---------- | :------- | :-------------------------------------------------------------------------- |
| `meta`      | 固定 key | `schemaVersion`、`vaultId`、`deviceId`、`seen` 向量、`crypto` 参数          |
| `files`     | `path`   | 当前已同步的文件表：`blobId`、`baseBlobId`、`size`、`mtimeMs`、`lastCommit` |
| `pending`   | `opId`   | 待推送 op、重试次数、创建时间                                               |
| `outbox`    | `seq`    | 已生成待提交的 commit 字节/hash、目标 head、当前状态，用于崩溃恢复          |
| `blobCache` | `blobId` | 有界 LRU 的最近内容缓存，用于三方合并与冲突恢复                             |
| `blobsMeta` | `blobId` | 已确认存在于远端的 blob 标记，减少重复 PUT                                  |

写入策略：

- 启动时把 `files` 索引加载到内存 Map，运行期 write-through。
- 一次同步批次只在最后用 **一个 `readwrite` 事务** 批量提交变化项。
- 无变化的探针不写 IndexedDB；不再每次同步把全量文件表 `JSON.stringify` 写盘。
- 升级 schema 时按版本逐级迁移，迁移前先备份元数据。

---

## 9. 加密设计（全新格式）

不使用 RClone/OpenSSL 格式，不兼容旧密文：

1. 默认开启端到端加密。密码 + `vault.json` 中的随机 16 字节 salt 派生 `masterKey`：
   - M0 在桌面与 iOS/Android 实测 **Argon2id**（Worker 中 WASM，参数从 `m=64MiB, t=3, p=1` 开始调优）与原生 **PBKDF2-SHA256**（600,000 次）的耗时/内存；
   - 根据实测结果锁定默认 KDF；无法加载 WASM 或低端设备超时则回退 PBKDF2；
   - `vault.json` 记录 KDF 与参数，后续可平滑升级。
2. `HKDF-SHA256(masterKey, info)` 派生出 `contentKey`、`metaKey` 两把子密钥。
3. 每个对象使用标准 `AES-256-GCM`：
   - commit/snapshot 使用随机 96-bit nonce；
   - blob 使用随机 blobNonce + 每块独立随机 nonce（见 6.4）；
   - AAD 绑定 `formatVersion + vaultId + objectType + objectKey/blobNonce + chunkIndex + totalChunks`，防止对象被调包/重放；
   - 大于 4 MiB 的 blob 按 4 MiB 分块，每块独立 nonce/tag，带块序号，支持移动端分块加解密与进度。
4. 加密范围：
   - blob：正文加密；
   - commit / snapshot：文件名、路径、元数据加密；
   - `head` 与 `vault.json`：仅含设备 id、序号、KDF 参数，不含路径/正文。
5. 完整性：解密后校验内容 hash 与 `blobId` 对应关系；损坏对象拒绝覆盖本地文件并标记为待恢复。
6. 密钥只存在内存中；卸载插件、切换密码、锁定时立即清除；大文件加密/解密放到 Worker，不阻塞输入。
7. 修改密码：创建新的 vault 代际，重新加密并上传新快照与新 blob，完成后清理旧代际；v1 不做原地 rekey。
8. 密码丢失不可恢复：明确提示用户保存恢复密码；不提供后门密钥托管。

---

## 10. 调度与无感体验

### 10.1 触发器

- **本地编辑**：`modify` 停笔防抖 1.2 秒（最长等待 15 秒）；`create/delete/rename` 防抖 500ms 批量合并。
- **切回前台**：`visibilitychange(visible)` / `window.focus` 立即探针，3 秒冷却。
- **网络恢复**：`online` 事件延迟 1 秒重放离线队列。
- **活跃窗口后台**：指数退避探活 `60s → 3min → 10min`，可关闭；移动端进入后台暂停。
- **手动**：命令面板提供“立即同步 / 全量校验快照”。

### 10.2 状态与通知

- 状态栏：`✓ 已同步`、`☁ 待同步 N`、`⟳ 同步中`、`⚠ 需处理`。
- 只有不可自愈错误弹 Notice：凭证失效、桶权限拒绝、密码错误、远端格式不兼容、快照缺失。
- 普通离线/超时/重试只在状态栏展示，不打断写作。

### 10.3 调度器规则

- 同一时刻只允许一个同步循环；正在同步时新事件只标记 `dirty`，结束后补跑。
- 本地写入优先于远端拉取，避免用户刚写的内容被远端旧版本覆盖。
- 同步循环可取消：插件卸载、切换 vault、修改密码时立即停止并清理定时器。

---

## 11. 存储适配器与 OSS/S3 要点

`RemoteStore` 接口：

```ts
interface RemoteStore {
  list(prefix: string): Promise<RemoteObject[]>;
  get(key: string, etag?: string): Promise<RemoteObject | null>;
  put(
    key: string,
    body: ArrayBuffer,
    contentType: string
  ): Promise<RemoteObject>;
  delete(key: string): Promise<void>;
}
```

S3 兼容适配器（v1 首选）：

- 传输优先走 Obsidian `requestUrl`，避免浏览器 CORS 问题，且不依赖 Node.js 内置模块。
- 支持 SigV4 签名；HTTPS 下可选 `UNSIGNED-PAYLOAD` 减少移动端上传前 SHA-256 计算，网关拒绝时自动回退。
- 阿里云 OSS：默认 Virtual-Hosted Style；`DeleteObjects` 必须带 `Content-MD5`；批量删除按 1000 个 key 分片。
- 由于采用单写者 head + 不可变 blob，**不依赖 `If-Match` 条件写，也不需要 `CopyObject` 重命名**：OSS 原生可用，重命名零流量由内容寻址天然保证。
- 对 `wugan/heads/`、`wugan/snapshots/` 请求带 `Cache-Control: no-cache`，避免自定义域名/CDN 缓存陈旧 ETag。
- 重试：对 429/503/网络超时做指数退避 + 抖动；上传并发固定双车道（小文件 16、大文件 2）。

后续适配器：WebDAV 只需实现同一 `RemoteStore` 接口；同步引擎、冲突、加密逻辑不变。

---

## 12. 测试与验证策略

- **单元测试**：schema 校验、commit 编解码、因果向量比较、三方合并、冲突副本命名、快照选择、KDF/AEAD 固定测试向量。
- **假远端**：内存 `FakeRemoteStore` 模拟多设备并发、丢包、重复 PUT、ETag 变化、延迟。
- **多设备仿真**：3 台设备并发修改同一文件、离线重连、日志超窗口、快照恢复、删除与重命名竞争。
- **本地存储测试**：IndexedDB 适配器（fake-indexeddb 或浏览器测试）验证单事务批量提交与 schema 迁移。
- **性能门槛**：万级文件无变更探针 0 次 IDB 写入；单篇笔记保存到远端 commit 可见 ≤ 300ms（同区 OSS 目标）；主线程同步逻辑单次 < 8ms。
- **每个里程碑**：`pnpm typecheck`、`pnpm build`、`pnpm check`、`pnpm test` 全绿。

---

## 13. 实施路线图

| 阶段   | 交付                                                                                     | 验收标准                                                    |
| :----- | :--------------------------------------------------------------------------------------- | :---------------------------------------------------------- |
| **M0** | 脚手架、本地 StateStore、CryptoProvider、schema/commit 编解码、Vitest 基础、KDF 基准测试 | 单测覆盖编解码、加密向量、IndexedDB 迁移；锁定默认 KDF/参数 |
| **M1** | S3 适配器、blob/commit/head 推送与拉取、单设备端到端                                     | 保存一篇笔记能在另一台设备拉取到；无变更探针只 List heads   |
| **M2** | 冲突判定与 diff3 三方合并、活跃编辑器保护、离线队列、outbox 崩溃恢复                     | 多设备并发仿真 0 丢字；断网写作联网自愈；崩溃重启可续传     |
| **M3** | 因果快照生成/恢复、日志窗口与 GC 保留规则、可选 segment 打包                             | 新设备冷启动可从快照恢复；超窗口不丢数据；GC 不删 base      |
| **M4** | 生命周期调度、状态栏、设置页、加密密码流程                                               | 切前台 < 1s 对齐；打字不卡顿；状态提示准确                  |
| **M5** | WebDAV 适配器 / 只读导出工具（可选）                                                     | 同一套核心协议在第二个存储后端通过集成测试                  |

---

## 14. 刻意不做（v1 Non-Goals）

- 不兼容 Remotely Save 的任何本地/远端数据格式、密文格式、设置项。
- 不支持直接用 rclone、S3 控制台或第三方工具修改远端仓库（v1 远端是插件私有仓库；以后可做只读导出）。
- 不做服务端推送、多用户实时协同、端到端实时同步（对象存储物理上做不到）。
- 不引入 Node.js 内置模块或 Electron 专属 API，保持移动端可用。
- 不做复杂的分布式共识/多写者 CAS；每台设备只写自己的流，冲突交给因果向量与合并层。
- 不为了兼容旧客户端而保留旧目录、旧文件名或旧加密算法。
- 不引入重型前端框架或 ORM，保持包体与启动速度。

---

## 15. 已确定的产品决策

1. v1 首发只做 S3 兼容后端（阿里云 OSS 深度适配，同时兼容 R2 / AWS / COS / MinIO）；WebDAV 放到 M5。
2. 默认开启端到端加密，采用标准 AES-256-GCM 随机 nonce；允许显式关闭进入明文模式；密码丢失不可恢复。
3. 单个 blob 超过 4 MiB 自动分块；支持大文件流式加解密，不设硬上限（受用户内存与存储限制）。
4. 旧 Remotely Save 远端导入只作为后续独立只读工具，不进入核心同步协议。
5. 新仓库不复制原项目任何文件；仅以本文档和后续独立实现为准。
6. 加密模式不做跨设备内容去重；重命名/移动仍零正文流量。KDF 默认值由 M0 基准测试锁定。
7. GC 必须遵守 7.7 的保留规则，宁可保留孤儿对象，也不删除可能需要的 base blob。
