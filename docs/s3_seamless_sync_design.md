# S3 无感同步精简实战方案

> **适用范围**：`无感同步` S3 同步引擎（Desktop Electron & Mobile iOS/Android），**深度适配阿里云 OSS（同时保持对 R2 / AWS / COS / MinIO 通用兼容）**  
> **设计原则**：**最小复杂度拿走 95% 无感体感**——不造多余分布式轮子、不破坏既有 S3/RClone 密文兼容性、**把阿里云 OSS 最贵的公网下行流量压到趋近于零**。

---

## 1. 目标体感与边界

面向个人跨设备 Obsidian 知识库（500–30,000 篇笔记，2–5 台设备），目标是**“配好即忘”**：

| 场景 | 目标体验（阿里云 OSS 同区 RTT ~20–40ms） | 核心手段 |
| :--- | :--- | :--- |
| **写完笔记保存** | **≤ 150–250ms** 静默落云，与库规模无关 | Dirty Tracker + 极简设备环形日志（2 RTT） |
| **换设备打开 Obsidian** | 切回前台 **< 500ms** 最新笔记到位 | `visibilitychange`/`focus` 触发 1 RTT 探针 |
| **后台探活（无变更）** | **1 RTT（~30ms）**，仅 ~1.2 KB 下行 | 只列 `_rs_meta/devices/`（2–5 个对象比 ETag） |
| **打字流畅度** | 主线程阻塞 **< 8ms**，打字 0 掉帧 | 本地与加密 $O(\Delta)$ + 单事务 IDB + 砍全量 Plan 写盘 |
| **正在编辑遇远端更新** | 不弹错、不跳光标、不丢字 | 停笔延迟合并 + `vault.process` + 冲突静默留副本 |
| **断网/地铁写作** | 零报错弹窗，联网自动补齐 | 持久化离线队列 + `online` 自动重放 |

> **物理边界**：S3 无服务端推送。单人跨设备切换（电脑 ↔ 手机）可做到 **100% 无感**；若两台设备同时亮屏要求半秒内同屏联动，纯 S3 的下限是活跃期 10–15s 轻量探针。

---

## 2. 总体架构

全方案仅保留 **5 块高 ROI 核心组件**，无快照压缩、无打包块、无复杂 GC：

```mermaid
flowchart TD
    subgraph UX["P4 无感体验层"]
        U1["生命周期触发器 (focus / visibilitychange / online)"]
        U2["持久化 Dirty Tracker & 离线队列"]
        U3["活跃文档停笔合并 (threeWayMerge + vault.process)"]
        U4["静默状态栏 (仅致命错误弹窗)"]
    end

    subgraph SYNC["P3 极简双模同步引擎"]
        E1["Turbo 模式: Per-Device 压缩环形日志 (最近 150 条, O(1)/O(Δ))"]
        E2["Compat 回退: 标准全量扫描 (超窗口 / 每日 1 次兜底对账)"]
    end

    subgraph LOCAL["P1 本地与加密 O(Δ) 引擎"]
        L1["三路并行起飞 + 内存 Write-Through prevSync"]
        L2["单事务批量 IDB 提交 + Delta-Only SyncPlan"]
        L3["prevSync 双向密文名缓存 + Worker 60s 热保活"]
    end

    subgraph NET["P0 + P2 轻量传输层"]
        N1["断口补齐: setPrevSyncHint / rmBatch / etag / 去双重解密"]
        N2["UNSIGNED-PAYLOAD + 固定双车道 (小文件 16 / 大文件 2)"]
        N3["CopyObject 零流量重命名 + 可选 If-Match 防覆盖"]
    end

    UX --> SYNC
    E1 -.超 150 条或每日校准.-> E2
    SYNC --> LOCAL
    SYNC --> NET
```

---

## 3. P0：补齐现网 4 处已写未接线的断口（前置必做）

当前 S6–S10 底层已在 `src/fsS3.ts` / `src/s3Client.ts` 落地，但上层存在 4 处断口，必须先接通：

1. **接通 `setPrevSyncHint`**：将 `pro/src/sync.ts` 中加载 `prevSync` 的步骤提前至远端 `walk` 之前（并与 `fsLocal.walk` 并行），调用 `fsRemote.setPrevSyncHint?.(prevSync)`，使 `useAccurateMTime` 真正从 $O(N)$ `HeadObject` 降为 $O(\Delta)$。
2. **透传 `rmBatch`**：在 `src/fsEncrypt.ts` 增加 `rmBatch(keys)` 透传至 `innerFs.rmBatch`，在 `pro/src/sync.ts` 删除阶段聚合远端删除项，一次请求删 1,000 个对象。
3. **修复 `etag` 透传与条件写**：补全 `src/fsEncrypt.ts` 在加密模式下丢弃 `etag: innerEntity.etag` 的问题；在同步比对中引入 `normalizeEtag`；开启 `s3.enableConditionalPut` 时上传透传 `ifMatch` / `ifNoneMatch`，遇到 `412` 转入安全冲突合并。
4. **消除 `isPasswordOk()` 双重解密**：`FakeFsEncrypt.isPasswordOk()` 改为直接调 `this.innerFs.walkPartial()`，仅解密第 0 个 `keyRaw` 校验密码，不再把第一页 1,000 个文件名白白解两遍。

---

## 4. P1：本地状态与加密引擎 $O(N) \to O(\Delta)$

解决“网络很快，但本地主线程卡顿、CPU 空转、IDB 狂写盘”的问题：

1. **三路并行起飞**：`prevSync` 加载、`fsLocal.walk()`、远端 `ListObjectsV2`（或 Turbo 探针）通过 `Promise.all` 并发启动，不再串行等待。
2. **`prevSync` 双向密文名缓存**：启动时从 `prevSync` 构建 `Map<keyRaw, key>`；远端列出的未变对象直接 $O(1)$ 查表还原明文路径，**零密码学计算**（彻底消灭 OpenSSL 20,000 轮 PBKDF2 重复计算和 RClone 批量 Worker 通信），仅新增/改名文件走解密。
3. **加密器短周期热保活（60s Idle TTL）**：在插件实例按 `(password, method)` 缓存派生好的密钥与 1 个热 Worker，空闲 60 秒自动 `terminate()`，改密码或卸载插件立即清理；非 `smart_conflict` 文本上传直接 Transferable 零拷贝进 Worker。
4. **Write-Through 内存索引 + 单事务批量 IDB 提交**：
   * 首次加载 `prevSync` 到内存 `Map<string, Entity>`，后续稳态同步零 IDB 全量读取。
   * 同步结束后收集所有变更项，用 **1 个原生 IDB `readwrite` 事务**一次性提交（替代每文件开 1 次独立事务）。
5. **瘦身 `SyncPlan` 与热路径**：
   * 0 变更同步 **零 IDB 写入**；有变更时仅写入 `change === true` 的条目，不再每次把全量 $N$ 节点做 `JSON.stringify`。
   * 热路径去掉 `unixTimeToStr`（仅导出日志时懒格式化）、用浅拷贝替代 `cloneDeep`、上传时复用已获取的 `localStat` 省掉二次 `stat()`。

---

## 5. P2：轻量传输优化（极少代码，极高收益）

1. **`UNSIGNED-PAYLOAD`（带兼容回退）**：HTTPS 下（`s3.enableUnsignedPayload` 默认开启）对 `PUT` / `UploadPart` 签 `x-amz-content-sha256: UNSIGNED-PAYLOAD`，省去移动端上传前对每个文件和分片算全量 WebCrypto SHA-256 的 CPU 开销；`DeleteObjects` 保持 `Content-MD5`（阿里云 OSS 强制要求）。若个别网关拒收 `UNSIGNED-PAYLOAD`，自动回退为标准 SHA-256 并缓存降级状态。
2. **固定双车道调度（SJF）**：
   * **小文件快车道**（`< 256 KB`）：并发 **16–20**（阿里云 OSS 单桶 QPS 上限极高且国内 RTT 低，高并发稳且极快，确保笔记毫秒级落盘）；
   * **大文件限流车道**（`≥ 256 KB`）：并发 **2**（防大附件队头阻塞笔记、防移动端 OOM）。
   * 沿用 `NativeS3Client` 现有的 `429/503` 退避重试，无需额外拥塞状态机。
3. **`CopyObject` 双向零流量重命名（阿里云 OSS 省钱王炸）**：
   * 通过 `vault.on('rename')` 捕获本地重命名映射 `oldPath -> newPath`（校验 `mtime/size` 未改）。
   * 写端直接向 OSS 发 `PUT /<newKey>` + `x-amz-copy-source: /<bucket>/<RFC3986编码后的oldKey>` + `x-amz-metadata-directive: COPY`（同桶内服务端零流量拷贝，保留原 `mtime` 元数据，仅收 1 次极便宜的写请求费），再由 `rmBatch` 删除旧 key；
   * 读端从对方 Journal 读到 `op: "rename"` 直接本地 `vault.adapter.rename()`，**彻底免掉阿里云 OSS 最贵的公网下行流量**！

---

## 6. P3：极简 Per-Device 环形日志协议（Turbo 模式核心）

不搞 `deltas/` 目录、不搞 `snapshots/`、不搞 Compaction GC——**整个协议在远端只有 1 类文件**：

```text
<remotePrefix>
├── ... (原有笔记与附件对象，100% 不变，兼容 RClone 与老版本)
└── _rs_meta/
    └── devices/
        ├── <deviceId_A>.json.gz[.enc]  # 仅设备 A 写，最近 150 条变更，gzip 后仅 ~2–3 KB！
        └── <deviceId_B>.json.gz[.enc]  # 仅设备 B 写，最近 150 条变更，gzip 后仅 ~2–3 KB！
```

### 6.1 为什么这个设计天生契合阿里云 OSS？

* **天然绕开 OSS 不支持 S3 `If-Match` 条件写的短板**：`src/s3Client.ts` 中 `aliyun-oss` 的 `supportsConditionalPut` 为 `false`。每台设备只写自己那 1 个文件（严格单写者），**零写冲突、不依赖 `If-Match` CAS**，阿里云 OSS 原生满血运行。
* **把 OSS 最贵的下行流量砍掉 99.9%**：
  * 探活只列 `_rs_meta/devices/`（2–5 个文件 ≈ **1.2 KB 下行**），对比 ETag 未变直接结束（0 字节额外下载）；
  * 仅对**私有的设备日志文件本体**做原生 `CompressionStream('gzip')` 压缩（不碰用户笔记本体，100% 保持 RClone 密文互通），150 条 JSON 变更日志压到 **~2–3 KB**，跨端拉取日志几乎零流量；
  * `GET` 读取日志文件时附带 `If-None-Match`（阿里云 OSS 原生支持 `304 Not Modified`），二次防冗余下行。
* **免费白嫖精确修改时间（0 次 `HeadObject`）**：每条 `JournalEntry` 直接携带 `mtimeCli`，无需在 OSS 上发昂贵的 `HeadObject` 即可跨端保持精确修改时间。
* **零 GC、零快照维护**：定长保留最近 `MAX_JOURNAL_ENTRIES = 150` 条变更；若某台设备离线太久落后超窗口（或新设备冷启动），自动回退跑 1 次标准全量扫描对齐即可。
* **零隐私泄露**：开启加密时，先 gzip 再用现有 RClone/OpenSSL 加密存为 `.enc`，远端不泄露任何明文路径；`_rs_meta/` 加入 `isSpecialFolderNameToSkip`，老客户端自动忽略。

### 6.2 数据结构（TypeScript Schema）

```ts
export const MAX_JOURNAL_ENTRIES = 150;

export interface DeviceJournal {
  schemaVersion: 1;
  deviceId: string;           // 本机持久化随机短 ID (nanoid 10 位)
  cipherFingerprint: string;  // 密码+加密方法摘要，防止混用不同密码
  seq: number;                // 本设备单调递增序号 (每条变更 +1)
  minSeq: number;             // entries[0].seq (用于判断对方是否落后超窗口)
  updatedAtMs: number;
  entries: JournalEntry[];    // 按 seq 升序，最多保留最近 150 条
}

export interface JournalEntry {
  seq: number;
  op: "put" | "del" | "mkdir" | "rmdir" | "rename";
  key: string;                // 明文相对路径（整文件加密存储）
  keyRaw: string;             // 远端实际对象 key（去 remotePrefix）
  oldKey?: string;            // 仅 rename
  oldKeyRaw?: string;
  size: number;
  sizeEnc: number;
  mtimeCli: number;
  mtimeSvr: number;
  etag?: string;
}
```

### 6.3 读写时序与兜底规则

```mermaid
sequenceDiagram
    participant A as 设备 A (刚写完 daily.md)
    participant S3 as S3 Bucket
    participant B as 设备 B (手机切回前台)

    Note over A,S3: 推送路径 (总计 2-3 RTT, ~150-300ms)
    par 并发：探活其他设备 + 上传本地脏文件
        A->>S3: ListObjectsV2("_rs_meta/devices/")
        A->>S3: PUT <enc("daily.md")> (可选 If-Match)
    end
    S3-->>A: 其他设备 ETag 未变 + PUT 200 (newEtag)
    A->>S3: PUT _rs_meta/devices/devA.json.gz.enc (追加 1 条, 截断保留 150 条, ~2-3KB)
    S3-->>A: 200 OK → 更新本地内存 Map & IDB

    Note over B,S3: 拉取路径 (总计 2-3 RTT, <500ms)
    B->>S3: ListObjectsV2("_rs_meta/devices/")
    S3-->>B: 发现 devA.json.gz.enc 的 ETag 变化
    B->>S3: GET _rs_meta/devices/devA.json.gz.enc (带 If-None-Match)
    S3-->>B: 取出 seq > lastSeenSeq[devA] 的变更 (daily.md)
    B->>S3: GET <enc("daily.md")>
    S3-->>B: 密文内容 → 解密 + 停笔安全写入 + 记录 lastSeenSeq[devA]
```

**3 条兜底边界**：
1. **窗口溢出回退**：拉取到某设备的 `minSeq > lastSeenSeq[dev] + 1`（或首次冷启动无记录）→ 自动执行 1 次标准全量扫描对齐，然后记录最新 `seq` 回到 Turbo 轨道。
2. **多端并发改同一文件**：本机脏文件与远端新增变更命中同一 `key`（或上传触发 `412`）→ 拉取远端版本走三方合并（`threeWayMerge`），绝不静默覆盖。
3. **外部工具修改校准（Reconcile）**：每 24 小时或手动点击“全量校准”时，后台静默跑 1 次标准 `ListObjectsV2` 全量对账，兼容 RClone / 控制台直接改桶。

---

## 7. P4：无感体验层（UX Layer）

1. **持久化 `DirtyTracker` + 离线静默排队**
   * 监听 `vault.on('create' | 'modify' | 'delete' | 'rename')`，将脏 key 与重命名映射实时写入轻量内存集 + 异步持久化到 IDB。
   * 断网/弱网失败时保留队列不清空、**绝不弹错误 Notice**，仅在状态栏显示 `☁ 待同步 (N)`；监听 `window.online` 恢复后延迟 1s 自动补推。
2. **生命周期触发器（事件驱动为主，为 OSS 省请求数与流量）**
   * **本地编辑**：`modify` 防抖 **1.5s**（最大等待 15s）触发 Turbo 推送；结构变动（新建/删除/重命名）防抖 **500ms** 合并批量操作。
   * **切回前台**：`visibilitychange`（visible）与 `window.focus` 立即发 1 次 Turbo 探针（3s 冷却防抖）。因 OSS 国内 RTT 仅 20–40ms，切回前台半秒内即可对齐。
   * **后台静止**：默认**不做 15s 高频盲轮询**，改为仅在窗口活跃时低频兜底探活（如 `60s → 3min → 10min` 指数退避，可关闭）；移动端进后台自动暂停，月请求数压至 3,000 次以内。
3. **活跃编辑器停笔安全合并**
   * 拉取到非活跃文件：直接 `vault.adapter.writeBinary()` 静默落盘。
   * 拉取到当前正在打开的活跃 `.md` 文件：
     * 若最近 2 秒内有键盘输入：延后 2–3 秒待用户停笔再处理，绝不打断输入法；
     * 停笔后用 `threeWayMerge(editorText, remoteText, baseText)` 合并：无硬冲突则通过 `vault.process()` 写入并恢复光标行号；存在同行硬冲突则**不往正文插 `<<<<<<<`**，静默把远端保存为 `.conflict-<devId>.md` 并在状态栏轻提示。
4. **分级静默通知 + 开关**
   * 仅致命不可自愈错误（凭证失效、桶权限拒绝、密码不匹配、触发删除比例保护熔断）弹 `Notice`；其余全部走状态栏微图标。
   * `S3Config` 新增可平滑回退配置：`syncEngineMode?: "compat" | "turbo"`、`enableUnsignedPayload?: boolean`、`seamlessBackgroundSync?: boolean`。

---

## 8. 阿里云 OSS 专项避坑与最佳实践清单

针对阿里云 OSS 的接口规范与计费特点，实现与部署需落实以下 6 条细节：

1. **强制 Virtual-Hosted Style**：OSS 默认禁止 Path-Style（会报 `SecondLevelDomainForbidden`），`s3Config.forcePathStyle` 保持 `false`（仅绑定了自定义域名的场景除外）。
2. **`CopyObject` 中文路径编码**：Obsidian 笔记大量含中文、空格与括号，`x-amz-copy-source` 必须严格做 RFC 3986 逐段百分号编码（复用 `encodeS3UriPath`），保留 `/` 分隔符并带上 `x-amz-metadata-directive: COPY` 保留 `mtime` 元数据。
3. **`DeleteObjects` 必须带 `Content-MD5`**：阿里云 OSS 对 `POST ?delete` 强制校验 `Content-MD5`（`s3Client.ts` 预设已默认开启 `requireContentMd5OnDeleteObjects: true`，单批上限 1,000 个 key）。
4. **防 OSS 并发覆盖的替代方案**：因 OSS 不走 S3 `If-Match` 条件写，Turbo 模式下在推送单文件前先校验对方设备 Journal 是否有同 `key` 的新提交；若并发修改同一笔记，直接走三方合并而非盲写覆盖；若后续需要进一步加固，可在 OSS 预设中对**新建对象**可选启用原生 `x-oss-forbid-overwrite: true`（仅防覆盖新建，不破坏 S3 签名）。
5. **自定义域名 / CDN 缓存防污染**：若用户给 OSS 挂了自定义域名或 CDN，必须为 `_rs_meta/devices/*` 配置不缓存规则（请求侧已带 `cache-control: no-cache`），否则切设备探活会读到陈旧 ETag。
6. **存储类型与成本建议**：Bucket 务必使用**标准存储**（低频/归档有 64 KB 最小计量与数据取回费，对海量小 `.md` 文件会成倍放大费用）；配合本方案后，10,000 篇笔记的个人多端同步月均流量通常 **< 50 MB**、月均总费用（含存储+请求+流量）控制在 **¥1 以内**。

---

## 9. 实施路线图（5 个独立可验收里程碑）

每阶段均需通过 `npm test`、`npx tsc --noEmit --skipLibCheck`、`npm run build2`、`npm run build:s3` 与 `biome check`：

| 阶段 | 交付内容 | 主要文件 | 核心验收标准 |
| :--- | :--- | :--- | :--- |
| **M0** | 补齐现网 4 处断口（`setPrevSyncHint` / `rmBatch` / `etag`+`If-Match` / 去双重解密） | `src/fsEncrypt.ts`, `pro/src/sync.ts`, `src/copyLogic.ts` | 稳态 `HeadObject=0`；批量删 1,500 文件 = 2 请求；`412` 不覆盖 |
| **M1** | 三路并行、`prevSync` 双向密文名缓存、Worker 60s 保活、内存索引 + 单事务批量 IDB、Delta-Only Plan | `pro/src/sync.ts`, `src/fsEncrypt.ts`, `src/encryptRClone.ts`, `src/localdb.ts` | 万级文件 0 变更稳态同步本地 CPU+IDB **< 30ms**，IDB 写入 **= 0** |
| **M2** | `UNSIGNED-PAYLOAD`、固定双车道调度（16/2）、`CopyObject` 零流量重命名 | `src/s3Client.ts`, `src/fsS3.ts`, `pro/src/sync.ts` | 重命名 50MB 文件上传流量 **= 0 B**；大小文件混传不堵小笔记 |
| **M3** | 极简 Per-Device 压缩环形日志（最近 150 条）+ 超窗口回退 + 每日 Reconcile | `src/s3Journal.ts`（新）, `src/dirtyTracker.ts`（新）, `pro/src/sync.ts` | 万级库改 1 篇笔记同步 **≤ 250ms**；探活 **1 RTT (~1.2KB)**；多端并发仿真 0 丢字 |
| **M4** | 生命周期触发器、持久化离线队列、活跃文档停笔合并、静默状态栏 | `src/main.ts`, `src/lifecycleScheduler.ts`（新）, `src/editorSafeWriter.ts`（新） | 正在编辑文档光标不跳；断网写作零弹窗且联网自愈；切前台 <1s 同步 |

---

## 10. 刻意不做的清单（Non-Goals）

为防止过度设计与维护膨胀，以下特性明确**不纳入**本方案：

* **不做 Packfile 小文件打包**：只加速一年一两次的换机冷启动，却引入双套存储、偏移索引与脏洞 GC，一致性风险极高；OSS 上 16–20 并发 Keep-Alive 已足够快。
* **不做分片并发 `ListObjectsV2`**：有了 Per-Device 环形日志后日常不扫桶，每天 1 次后台对账多花 1–2 秒完全无感；切分 `start-after` 一旦漏边界反而有误删风险。
* **不做 Desktop 独立 Node HTTP/2 栈**：维护两套传输栈会踩代理/证书/TLS 差异坑，复用 Obsidian `requestUrl` 成本最低、兼容性最好。
* **不对用户笔记本体做私有 gzip 压缩**：加密模式压缩笔记会破坏 RClone 密文互通，明文模式 `Content-Encoding` 易引发 ETag 与长度兼容问题；**仅对我们私有的 `_rs_meta/devices/*.json.gz[.enc]` 日志做 gzip 压缩**（无任何兼容风险，且把每次拉取日志的下行流量从 20 KB 压到 2–3 KB）。
* **不做 AIMD 拥塞状态机与大文件断点续传**：OSS 单桶 QPS 上限极高，固定双车道（16–20 / 2）+ 现有退避重试已覆盖 95% 场景；个人笔记库绝大部分为小文件，等确有百 MB 视频刚需再按需扩展。
* **不做 `deltas/` 目录与 `snapshots/` Compaction**：150 条定长压缩环形日志覆盖 99% 日常跨端同步，超窗口直接回退全量扫描，砍掉 70% 协议代码与全部 GC 复杂度。
