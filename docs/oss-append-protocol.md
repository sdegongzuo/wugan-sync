# 阿里云 OSS 可靠同步协议（成立方案 D）

## 1. 目标与边界

- 阿里云 OSS 通过 `AppendObject` 的 `position` 原子校验获得严格单调的设备 Head 通道，不再依赖 OSS 不支持的 `If-Match`。
- 已有 OSS 仓库升级后自动迁移并正常同步：不重建仓库、不重传 blob/commit/快照、不丢本地修改。
- 不再兼容旧版本客户端；多台设备升级前，新旧客户端互不可见对方的新提交。新客户端不读取/写入旧 `wugan/heads/*.json`（迁移只读种子与只读降级除外）。
- 真实 GC 继续禁用，仅保留 Dry-run 预览。`AppendObject` 的日志分代在真实 GC 开放前不主动删除。
- S3 / Cloudflare R2 / WebDAV 继续使用原 `wugan/heads/<deviceId>.json` + `If-Match`，协议不变。
- OSS 版本控制门禁保留：`wugan/vault.json` 创世与 `wugan/commits/*` 仍依赖 `x-oss-forbid-overwrite`，桶开启/暂停版本控制时该头失效。移除“实验性 / 仅单设备改密”定位，仅保留桶环境要求提示。

## 2. 对象布局

```text
<root>/wugan/
├── vault.json                                  # OSS 创世文件，创建后永不覆盖（keyVersion = 1）
├── vault-meta.ndjson                           # 仅 OSS：每次改密追加一条完整 VaultMeta
├── heads-log/
│   └── <deviceId>.<000001..999999>.ndjson      # 仅 OSS：追加式 Head 日志，Content-Type: application/octet-stream
├── heads/
│   └── <deviceId>.json                         # S3/R2/WebDAV 使用；OSS 仅作为升级前遗留/只读降级
├── commits/<deviceId>/<000000000000>.json.gz.enc
├── blobs/<blobId>
├── snapshots/
├── devices/
├── retired/
└── gc/
```

- Head 日志对象始终用 `application/octet-stream` 与 `Accept-Encoding: identity`，避免 OSS 自动 Gzip 去掉 `ETag`/`Content-Length`。
- 日志行使用 UTF-8 无缩进 JSON + `\n`，单行严格 `0 < byteLength <= 1024`。

### 2.1 Head 日志行

```ts
interface OssHeadLogEntry {
  v: 1;
  head: DeviceHead; // 复用现有严格 DeviceHead（保留 status?: "active" | "retired"）
  kind: "publish" | "heal" | "migrate";
  opId: string; // 8..64 字符随机标识
  actorDeviceId?: string; // 仅 kind = "migrate" 且跨设备提升时出现
}
```

行内 `head` 必须通过现有严格 `DeviceHead` schema，且 `head.deviceId` 必须等于对象 key 中的 `deviceId`、`minRetainedSeq <= latestSeq + 1`。

### 2.2 改密日志行

```ts
interface OssVaultMetaLogEntry {
  v: 1;
  keyVersion: number; // >= 2，严格递增；vault.json 隐式 keyVersion = 1
  meta: VaultMeta; // 复用严格 VaultMeta
  opId: string;
  updatedAtMs: number;
  updatedByDeviceId: string;
}
```

所有条目 `meta.vaultId` 必须等于 `vault.json` 的 `vaultId`；尾行损坏、版本不递增或 vaultId 不一致均 fail-closed。

## 3. 读取算法

### 3.1 列举

1. OSS 调用 `ListObjectsV2(prefix="wugan/heads-log/")`，分页取全；按 key 正则解析 `deviceId` 与 6 位 `gen`。
2. 每台设备只选择最大 `gen` 的对象作为当前 Head；旧分代对象即使收到迟到追加也完全不可见。
3. 字典序中 `<deviceId>.000002` 紧跟在 `<deviceId>.000001` 后；分页期间新分代最多下一轮发现，不丢提交。
4. 本地缓存每设备 `{ gen, offset, etag, head }`（复用/扩展 `meta` 中的 Head 状态）。无变更探针只做 1 次 List；`gen/size/etag` 未变即 0 次 GET。
5. 非 OSS 后端继续 List `wugan/heads/`，每个 key 即一台设备的 JSON Head。

### 3.2 尾部与增量读取

- 调用 `getRange(key, startByte)`，固定 `Range: bytes=startByte-`、`Accept-Encoding: identity`。
- 响应必须检查状态：
  - `206`：解析 `Content-Range: bytes start-end/total`，校验 `end - start + 1 === body.byteLength`；以 `end + 1` 更新本地 offset，以响应 ETag 更新缓存。
  - `200`：OSS 对越界/不规范 Range 回退全量；`rangeStart = 0`、`totalSize = body.byteLength`。若 `totalSize < local.offset`，先做 `head(key)` 复核，确认后才判定截断/回退。
- 冷启动或跨代：`startByte = max(0, size - 4096)` 读尾部；4096 内找不到完整行再扩大一次到 64 KiB；仍无完整行则报错。
- 解析在字节层按 `0x0A` 切分后再 UTF-8 解码；Range 从中间进入时丢弃第一个 `\n` 之前残片。最后一条非空数据必须以 `\n` 结尾，JSON/schema 失败立即中止，不静默退回上一行。
- 增量读到多行时逐行验证 `deviceId`、`latestSeq`/`minRetainedSeq` 非递减，取最后一行。

### 3.3 只读降级与旧仓库

- 正常可写迁移完成后只读 `heads-log/`（`legacy: "none"`），忽略旧 `heads/`。
- 在只读模式（版本控制门禁等）、独立只读导出工具与设备/GC 预览读取中，使用按设备合并回退（`legacy: "missing"`）：已有 `heads-log` 日志的设备只读新日志，尚无新日志的设备回退读取其旧 `heads/<id>.json`。旧库未迁移可只读，部分迁移中途也不会漏掉尚未迁移设备的旧 Head；已迁移设备仍忽略旧客户端对 `heads/` 的迟到写入。
- 正常可写同步在首次操作前自动完成迁移（见第 5 节），之后旧 Head 即使被旧客户端写入也不影响新客户端。

## 4. 写入与发布算法

### 4.1 AppendObject 语义

- 请求：`POST /<key>?append&position=N`，`append` 与 `position` 均参与 OSS V4 签名。
- 同一 position 至多一个并发请求成功；其余返回 `409 PositionNotEqualToLength`，可带 `x-oss-next-append-position`。`position=0` 对非空对象等价于原子 `createOnly`；已有 Normal 对象返回 `ObjectNotAppendable`。
- 写入请求归入 unsafe-write：仅 `429/503` 自动重试；`408/500/502/504/网络错误` 绝不自动重放。`4xx/5xx` 不计费。
- `200` 返回 `ETag` 与 `x-oss-next-append-position`；若缺失 `x-oss-next-append-position`，适配层返回 `nextAppendPosition: undefined`（**不得用 HEAD 的对象总长度冒充本次追加结束位置**，并发追加会使总长度偏大）；`ETag` 缺失则 `head` 补齐。写入方始终以 `getRange(key, position)` 回读 `[position, position + byteLength)` 的实际字节比对确认写入内容，而非只比长度。
- 每次发布后按需回读尾部确认最新记录与 `DeviceHead`，再推进 Outbox/本地 `seen`。

### 4.2 发布与分代轮转

1. 前置顺序不变：上传 blob/分片 → manifest → `createOnly` 上传 commit → 发布 Head。
2. 发布 Head 前读取本机最新分代对象：
   - 若远端 `latestSeq === seq`：按幂等成功采纳，不重复追加。
   - 若远端 `latestSeq > seq`：报错“远端 Head 领先于 Outbox”，不重写。
   - 若最新分代对象大小 `>= 4 MiB`：切换到 `gen + 1`、`position = 0`；否则在当前分代 `position = size` 追加。
   - **追加计划与真实日志尾绑定**：`appendHeadLog` 在每次尝试前用 `getRange` 实读当前最大分代的真实尾行，确认末行以 `\n` 结尾，并以该末行的真实结束字节偏移作为本次 `position`（禁止直接把 List 返回的 `size` 当作追加位置后盲目写旧 entry）；同时相对真实尾行校验 `latestSeq`、`minRetainedSeq`、`retired` 非降级：尾行 `latestSeq === seq` 返回 conflict 幂等采纳，尾行 `latestSeq > seq` 报“远端 Head 领先于 Outbox”，仅尾行 `latestSeq < seq` 才执行追加。并发场景下迟到或旧内容请求只会因 position CAS 失败或尾行检查被拒绝，不会在新 position 写入较低 seq 形成 `1 → 3 → 2`。
3. 追加记录 `kind: "publish"`，带 `opId`。若 `409`（仅限 `PositionNotEqualToLength` 或无 code 的 409；`ObjectNotAppendable`/`FileAlreadyExists`/其他 4xx 立即报错，412 不属于 AppendObject 位置竞争）：下一轮重新 List 并实读该设备最新尾行再分情况：
   - 尾部 `latestSeq === seq`：上次超时已落地或同 seq 幂等，采纳；
   - 尾部 `latestSeq < seq`：刷新 position/选择分代后重试（最多 8 次）；
   - 尾部 `latestSeq > seq`：同 `deviceId` 双实例分叉，立即报错中止。
4. 分代轮转与提交合并为同一次追加（首条 record 放在新 `gen` 的 `position=0`），两个同 `deviceId` 实例同时轮转只有一个成功，另一个按 409 读取新分代尾部判定幂等、跟随或分叉。
5. 所有读路径只认最大 `gen`；旧分代迟到追加不可见；真实 GC 禁用期间不删旧分代（约每 4 MiB/代，几年才增一个对象）。

### 4.3 回退检测与自愈

- 仍保留 `latestSeq < localSeen` 检测：
  - 其他设备：拒绝同步并提示等待修复，保持本地文件/`seen`/Outbox 不变。
  - 本机：仅在持久化 `deviceId`、仓库身份、退休/归档校验通过，且验证 `remote.latestSeq+1 .. localSeen` 连续 commit 存在后，向自己最新分代追加一条 `kind: "heal"`、`latestSeq = localSeen` 的记录（不降级 `minRetainedSeq`/`status`）；日志缺失或被覆盖为 Normal 时按“不得自动重建缺失旧身份”与只读门禁边界处理。
- 本机日志被删导致 Head 缺失时不得自动重建旧身份；日志被外部覆盖为 Normal 时报错，不覆盖外部对象；仅当确认内容未领先且日志对象不可追加时允许切到 `maxGen + 1` 重新开始（默认保持保守报错）。
- 写后回读尾部确认 `latestSeq`、`minRetainedSeq`、`deviceId` 与 ETag。

## 5. 旧 OSS 仓库迁移（升级后正常同步旧库）

触发：OSS 后端且本机 `meta.ossHeadLogMigrated !== true`（新设备首次连接旧库同样触发）。

### 5.1 本地状态原则

- 保留本地 `seen`、`files`、`pending`、`outbox`、`conflicts`、`scopeSkipped` 等全部状态；不重传已有 blob/commit/快照。
- 迁移完成后刷新/清理旧 `headEtags`（旧 key 与新 key 不同），避免把旧 ETag 当作新日志缓存。

### 5.2 种子化旧 Head

1. List 旧 `wugan/heads/`，逐个读取并严格校验 `DeviceHead`；损坏或身份不一致则报错中止迁移。
2. 只迁移在 `heads/` 存在旧 Head 或已存在 `heads-log/` 日志的设备 `id`。**缺少旧 Head 且缺少新日志时，禁止仅凭本地 `seen` 重建该设备旧 Head**（本地 `seen` 可能来自已退休/已清理设备；此时从 `localSeq` 到 `localSeq` 的 `verifyCommits` 是空区间等于未验证）。对每个可迁移设备计算候选 `candidateSeq = max(legacy.latestSeq, localSeen[id] ?? 0)`。
3. 若 `candidateSeq > legacy.latestSeq`，必须验证远端 `wugan/commits/<id>/<legacy.latestSeq+1 .. candidateSeq>.json.gz.enc` 连续存在；缺失则报错，不静默降级。
4. 向 `heads-log/<id>.000001.ndjson?append&position=0` 追加首条记录：
   - `kind: "migrate"`
   - `head.latestSeq = candidateSeq`
   - 保留 `legacy.minRetainedSeq`、`status`、`formatVersion`、`updatedAtMs`
   - `actorDeviceId` 可选记录执行提升的客户端
     若返回 409，说明其他客户端已先种子化，忽略并进入下一步。

### 5.3 迁移期单调提升（防止旧 Head 被迟到请求压低而死锁）

当任意客户端发现某设备日志尾行仍是 `kind: "migrate"`（或仅有刚种子化的 `migrate` 行），且本机 `localSeen[id] > remote.latestSeq`，可追加一条 `kind: "migrate"` 提升记录，但必须同时满足：

1. 远端尾行 `kind === "migrate"`（设备自身尚未以新客户端发布 `publish/heal`）；
2. 已验证远端 `commits/<id>/<remote.latestSeq+1 .. localSeen[id]>` 连续存在；
3. `latestSeq` 严格提高，`minRetainedSeq` 不降低，`status` 不把 `retired` 降回 `active`。

一旦该设备自己写出任意 `kind !== "migrate"` 的记录，跨设备迁移提升永久失效；后续写入仍由该设备单写者完成。若设备自身与提升写入同时竞争同一 position，OSS 只放行一个：设备成功则对方读到更高 seq 收手；提升成功则设备收到 409 后读取尾行，刷新 position 重试自己的更高 seq。

### 5.4 完成

- 所有旧 Head 已有对应 `heads-log`（种子成功或已存在）且本机 `localSeen` 不超过各日志最新 seq 后，写入本地 `meta.ossHeadLogMigrated = true`。
- 迁移是幂等的：中途失败重试会跳过已存在对象（409），已提升记录不会重复造成回退。
- 新设备加入已迁移旧库：直接读取 `heads-log`；若库尚未迁移（`heads-log` 为空），以只读/可写各自规则走上述种子流程。
- 旧客户端后续写旧 `heads/` 不会影响新客户端；旧设备升级后按第 5.3 节提升自己的 Head，随后正常增量同步。

## 6. OSS 改密协议

- OSS 创世：`wugan/vault.json` 仍用 `createOnly`（版本控制门禁通过后创建），此后永不覆盖。
- 读取有效元数据 `readEffectiveVaultMeta`：
  1. 全量 GET `wugan/vault-meta.ndjson`；
  2. `200`：严格逐行解析，校验换行、`keyVersion` 严格递增、`vaultId` 一致，返回最后一条 `meta` 与 token `{ position, keyVersion, lastOpId }`；
  3. `404`：回退 GET `wugan/vault.json`，返回 `keyVersion = 1`、`position = 0`。
- `connect` / 解锁、`verifyRunningPassword`、改密、自愈时 vaultId 校验、只读导出统一走该函数；S3/R2/WebDAV 保持读 `vault.json`。
- OSS 改密：生成随机 `opId`，按当前 position 追加 `keyVersion + 1` 的新 `VaultMeta`：
  - `200`：成功；
  - `409 PositionNotEqualToLength`：其他设备已抢先改密，中止并提示重新解锁（`ObjectNotAppendable`/`FileAlreadyExists` 报对象不可追加错误，不当成并发改密；412 不属于追加位置竞争）；
  - 超时/5xx/网络未知：不盲重放，立即 GET `vault-meta.ndjson` 核验：尾行 `opId` 一致则成功；`keyVersion > 旧版本` 且 `opId` 不同则并发冲突；**超时不取消已发出的 HTTP 请求，迟到成功仍可能占用原 position**，因此回读仍为旧版本时也必须报“原请求最终结果未知”，提示用户保留本次新旧两套口令、不要立即换另一新口令重试，稍后锁定并重新解锁验证哪套口令已生效（严禁提示“未写入可安全重试”）；无法回读核验同样报“无法确认远端改密结果”。
- 旧 OSS 仓库无需迁移：首次改密前自然回退 `vault.json`；首次改密以 `position=0` 创建日志。
- 旧客户端改密只写 `vault.json`，新客户端忽略其中的 crypto（只使用 vaultId）；因此仍要求全部设备升级后使用改密。
- **安全边界（改密不是访问撤销）**：改密只重新包裹而不轮换 `vaultMasterKey`；OSS 的 `vault.json` 永不覆盖且 `vault-meta.ndjson` 只追加不清理，历史 `wrappedMasterKey` 永久保留在桶内。因此知道旧口令且能读取桶对象的人，可从任一历史行解包出同一个主密钥并解密新旧数据。改密只改变后续解锁所用的口令，不能撤销旧口令持有者或已解锁设备；口令泄露后唯一有效撤销方式是轮换 `vaultMasterKey` 并用新主密钥重加密/重建新仓库（v1 列为后续加固项）。

## 7. RemoteStore 扩展

```ts
interface RemoteError {
  status: number;
  code?: string;
  headers?: Record<string, string>; // 小写 key
}

interface AppendResult {
  etag: string;
  nextAppendPosition: number | undefined; // 响应头缺失时为 undefined，由 getRange 回读字节核验
}

interface RangeGetResult {
  status: 200 | 206;
  bytes: Uint8Array;
  etag: string;
  rangeStart: number;
  rangeEnd: number;
  totalSize: number;
}

interface RemoteStore {
  readonly supportsAppendObject?: boolean; // OSS: true
  appendObject?(
    key: string,
    position: number,
    body: Uint8Array,
    contentType: string,
    options?: { signal?: AbortSignal }
  ): Promise<AppendResult>;
  getRange?(
    key: string,
    startByte: number,
    options?: { signal?: AbortSignal }
  ): Promise<RangeGetResult>;
}
```

- S3Store 实现 OSS `appendObject`/`getRange`；`supportsPutIfMatch` 对 OSS 仍为 false，`supportsAppendObject` 为 true。
- `requestRetryPolicy` 将 append 归入 unsafe-write，range get 归入 read。
- `Cache-Control: no-cache` 规则增加 `heads-log/` 与 `vault-meta.ndjson`。
- FakeRemoteStore 支持 Appendable 对象、position CAS、409 头、Range 206/200、延迟落地/超时故障注入。

## 8. 模块与 UI 调整

- 新增协议层：`OssHeadLogEntry`/`OssVaultMetaLogEntry` schema、Head 仓库抽象（list/read/append/rotate/migrate）、Vault 元数据仓库抽象、OSS 迁移状态机。
- Engine/outbox/snapshot-manager/devices/gc-manager/gc-sweep/tools/export 统一通过 Head 仓库抽象读取 Head，不再直接硬编码 `heads/`。
- IndexedDB `meta` 增加 Head 日志缓存（gen/offset/etag/head）与 `ossHeadLogMigrated` 标志；不增加新表。
- 移除 OSS“实验性”门禁与单设备改密限制；保留版本控制门禁/只读模式及环境提示（未开启版本控制、无 WORM/冷归档限制）。

## 9. 验收用例

1. 延迟落地：旧 position 的 AppendObject 延迟到新 Head 发布后才到达，OSS/Fake 返回 409，远端最新 Head 不回退。
2. 超时实际成功：服务端已追加但客户端收到超时，不重放，下次同步/回读按 `opId`/`latestSeq` 幂等收敛，Outbox 清空且不重复行。
3. 同 deviceId 双实例并发发布/同时轮转：只有一个成功，另一个识别分叉并报错，不静默覆盖。
4. 旧库迁移：预置旧 `wugan/heads/{A,B,retired}.json`、commits/blobs/snapshots 与本地 seen/files/outbox；A 先升级、B 稍后、C 全新冷启动，验证自动种子、无重传、旧 Head 被压低时通过见证 commits 提升且不阻塞、最终三端收敛。
5. 旧库只读：版本控制门禁触发只读时，`heads-log` 为空的旧库仍可拉取/导出；部分迁移（部分设备有日志、部分仅有旧 Head）时按设备合并读取不漏设备；某设备有日志后忽略其旧 Head。
6. Range 边界：跨多字节 UTF-8 截断的 4 KiB 尾部、206/200 回退、Content-Range 校验、损坏尾行 fail-closed、增量 offset 更新。
7. 分代轮转（测试降低阈值）：跨 `000001 -> 000002` 无缝续传，旧分代迟到追加被所有读路径忽略。
8. 并发改密：双设备同时首次改密（position=0）与二次改密（position=P），恰好一端成功一端 409；超时已落地按 opId 确认；新设备读取最新 keyVersion；旧 OSS 仓库首次改密无需迁移。
9. 回归：S3/R2/WebDAV 原条件写与 `vault.json` 改密不变；快照、设备管理、GC Dry-run、只读导出、真实 GC 保持禁用；全套 `pnpm typecheck && pnpm check && pnpm test && pnpm build` 通过。
10. 真机冒烟：真实 OSS 上验证 OSS4-HMAC-SHA256 的 `?append&position=` 签名、AppendObject 200/409 头、Range 206/200、application/octet-stream 不丢 ETag、Obsidian requestUrl 透传响应头。

## 10. 2SKD v2 密钥元数据协议（`vault-v2.json` 与 `key-wrap-v2.ndjson`）

自 0.4.0 起，新建 OSS v2（2SKD）仓库不再写入 `wugan/vault.json` 或 `wugan/vault-meta.ndjson`（两者与 v2 创世互斥，共存即 fail-closed）。数据面 Head 日志、commit、blob、snapshot 协议与第 2–9 节完全一致。

### 10.1 `wugan/vault-v2.json`（不可变创世）

- Content-Type `application/json`，无缩进 UTF-8 JSON（`VaultV2Genesis`，`v.strictObject` 拒绝未知字段），字段：`formatVersion: 2`、`updateMode: "oss-append-log"`、`vaultId`、`keyVersion: 1`、`crypto`（`KeyWrapV2Crypto`）、`recoveryWrap`（`RecoveryWrapV2 | null`）、`genesisMac`（base64 32B HMAC-SHA256）、`createdAtMs`、`createdByDeviceId`。请求带 `cache-control: no-cache`。
- 只能以 `put(..., { createOnly: true })`（OSS `x-oss-forbid-overwrite: true`）创建，且创建前必须确认桶版本控制未开启/暂停。创建后任何协议流程都不覆盖或删除该对象；`key-wrap-v2.ndjson` 未写入时有效状态即创世 `keyVersion = 1`。非空 `wugan/` 目录或已存在 `vault.json` 时拒绝初始化 v2。
- 非 OSS 后端使用 `updateMode: "if-match-object"` 时，创世仍是不可变 `vault-v2.json`，更新写入独立的 `wugan/key-wrap-v2.json`（首次 `createOnly` / `If-None-Match: *`，后续 `If-Match` 最新 ETag；仅 `supportsPutIfMatch === true` 的适配器可写，否则只读）。

### 10.2 `wugan/key-wrap-v2.ndjson`（密钥更新追加日志）

- 每条记录 `KeyWrapV2Entry`（strictObject）：`v: 1`、`vaultId`、`keyVersion`（从 2 起连续严格 `+1`）、`crypto`（重新生成的当版本正常包裹）、`recoveryWrap`、`mac`（base64 32B HMAC）、`opId`、`updatedAtMs`、`updatedByDeviceId`。每行以单个 `\n` 结尾。请求带 `cache-control: no-cache` 与 `Accept-Encoding: identity`（读取时按字节偏移/全文读取，不做分代轮转）。
- 读取约束：对象总大小 `0 < size <= 4 MiB`，行数 `1..10,000`，单行字节数 `<= 8192`，必须 UTF-8 严格解码且最后一字节为 `0x0a`；所有行 `vaultId === genesis.vaultId` 且 `keyVersion` 从 2 逐行递增 1。违反任一条件抛 `V2LogCorruptError`（或 schema 错误），拒绝按最后一行或前缀截断容错读取。
- `genesisMac` 与每行 `mac` 使用由 `master` 经 `HKDF-SHA256(master, emptySalt, "wugan-v2-record-auth-v1")` 派生的 HMAC-SHA256 密钥计算；每行 MAC 绑定创世对象原始字节哈希 `genesisSha256Hex` 与完整包裹字段，杜绝拼接历史包裹伪造高 `keyVersion`。
- 写入条件：先 `assertPinCompatible` 并确认本地缓存 `authKey` 与当前口令/SK 派生的 `authKey` 一致，再 `appendObject(keyWrapV2LogPath, st.position, body, "application/octet-stream")`。`st.position` 为本次已认证日志对象的完整字节长度（无日志时为 0）。
- 冲突、超时与残尾处理：
  - 409 position 冲突、409 `ObjectNotAppendable`/`FileAlreadyExists` 或超时/408/5xx 分类处理：`ObjectNotAppendable` 直接报「对象被外部覆盖、停止改密」；position 冲突与模糊错误均**回读整份日志并用 `authKey` 验全部 MAC** 后判断：最新行 `opId` 且 `effectiveWrapSha256` 与本条完全匹配时视为已提交成功并原子推进本地 pin；若已被他人更高 `keyVersion` 占用或 position 冲突则报并发冲突；若回读未变则报「结果不确定/迟到请求仍可能占用原位置」，提示保留新旧口令/恢复密钥稍后锁定重新解锁核实，绝不自动重放。
  - 若回读发现残尾（`V2LogCorruptError`），立即抛「OSS 追加对象不支持原地截断修复，请在新前缀/新桶用本地明文重建」错误，**绝不向残尾后继续追加**。正常返回 200 后同样回读确认 `opId` 生效再推进 pin。
