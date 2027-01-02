# 性能与资源基准测试及优化路线

> 状态：**已刷新至 0.4.4 基线，用于指导 M1 测量与后续决策**。目标对应 [`docs/todo.md`](todo.md)“三、2 性能与资源基准（对应审计报告 §3.6、§3.7）”。
> 核验基线：`main@4639446`，插件版本 `0.4.4`，刷新日期 2027-01-02。
> 文中出现的毫秒数、倍数和内存阈值，除明确标为正确性/安全不变量外，都是**待实测校准的候选预算**，不是实测结果或既有验收线。

## 1. 结论与执行顺序

先建立可信测量，再按证据改代码。四项待办（以及 `0.4.3/0.4.4` 新增的真实 OSS 路径）不应同时被当作“必须优化”：

1. **先保住正确性与安全边界。** 默认不删除 WebDAV `put` 后的 `HEAD`，不缓存/跳过 `assertPublishingBeforeNewWrite`，不把离线冲突的保全改成必须能上传远端。纪元/准入问题由安全线拍板，性能线只交测量与候选设计。
2. **测量分三层。** 默认 `pnpm test` 只放零墙钟的请求数、索引/存储操作数、序列化字节数等确定性门禁；墙钟基准单独按需运行；真实 IndexedDB、Obsidian Electron/WebView、iOS/Android 另作真实环境验证，不能用 `fake-indexeddb` 的毫秒数代替。
3. **M1 只建测量与基线，不改生产行为。** 先证明四个课题（及真实 OSS 辅助轨）的真实成本、触发条件和可达性，特别要先确认：哪些路径实际写入大块 base64，哪些表单次操作会整包重写，WebDAV 的请求由哪一层发出，当前官方适配器是否真的走到所讨论的 admission 分支，以及 `0.4.4` 新增的 OSS `ListObjectsV2` / `probeBucketVersioning` / 增量 `getRange` 实际开销。
4. **M2 只做已被基线证明、语义局部且可回归的优化。** 候选包括 WebDAV 独立有界并发的 `PROPFIND`、更紧凑的 `rowsByFoldPath`、在证明不漏检并发编辑后减少冗余全量盘扫描；`MKCOL` 缓存只在重试确有占比时做。任何收益都先作为假设。
5. **M3 处理持久化/跨线问题。** 内联冲突与保全数据的长期方案需要格式、兼容、崩溃恢复和配额设计，不能把“改存本地文件”当作默认答案；admission 的 `If-None-Match → 304` 仅是待安全线证明的候选，而且最多省响应体流量与验签 CPU，不省每次 guard 的 RTT。

## 2. 仓库事实：方案所依赖的基线（`main@4639446`）

以下是静态核验得到的现状。“v1/v2”指仓库协议版本，“admission”指发布准入日志。

### 2.1 工程与测试边界

- 生产代码运行在 Obsidian 的 Electron/WebView；`src/` 不引入 Node 内置模块。IndexedDB 只有 `meta`、`files`、`pending`、`outbox`、`textBaseCache` 五张表；不缓存附件二进制，不维护独立 Lamport 时钟（`AGENTS.md`）。
- `package.json` 开发依赖为 Biome、esbuild、fake-indexeddb、Obsidian 类型、TypeScript、Vitest，**没有直接声明 `tsx` 或 `@playwright/test`**。因此按需微基准优先走现有 esbuild 打包到 `bench-results/` 后用 Node 22+ 执行，或直接写 `.mjs`。
- `tests/` 有 88 个 `*.test.ts`（另有辅助 `.ts`）。`vitest.config.mts` 默认包含 L1（排除 `e2e-http`/`webdav`），并加载 `fake-indexeddb/auto` 与只补全局 `window` 的 `tests/setup.ts`。真实 UI 自动化已有 `scripts/e2e/cdp.mjs`、`scripts/e2e/obsidian-e2e.mjs`、`scripts/e2e/servers.mjs`。
- 交付门禁是 `pnpm typecheck && pnpm check && pnpm check:tests && pnpm test && pnpm build`（测试规范见 [docs/testing/README.md](testing/README.md)）。性能脚本若新增依赖，必须单独说明理由，并保持默认测试/安装不被重工具拖慢。

### 2.2 课题 1：万级库的打开、扫描、增量应用与索引

- `StateStore.open()`（`src/local/state-store.ts:751-785`）对 `files` 一次 `getAll()`，然后逐行 `setRow()`；`conflicts`、`resolution`/`salvage` 等 meta 按需校验，**不是打开时对每个文件逐行 `valibot`**（`:607-613,772-776`）。
- `rows` 是 `Map<string, FileRow>`；`rowsByFoldPath` 当前是 `Map<string, Set<string>>`（`:674-738`）；每个尚无集合的折叠键会新建 `Set`，同折叠键多路径共用集合，删空即删除键。是否有足够堆占比值得改，由实测决定。
- `StateStore.commit()`（`:2404-2493`）的规范化/解析包括入参 `files` 的路径、`BlobRef`、`lastCommit` 浅拷贝，`pending`/`outbox` 的 schema 解析等；`conflicts` 仅在批内有增删时复制并逐项解析（`:2413-2425`）。IDB 事务里按需写表与 meta，最后条件写冲突（`:2478`）。`commitEpochJoinBox`（`:2208-2236`）同样具备 `touchConflicts` 条件；`commitEpochJoin`（`:2251-2358`）是切入新纪元的全量重置事务。
- **普通冲突未变时，`commit()` 不会重写 `conflicts`。** 只有 `touchConflicts = !!batch.conflicts?.length || !!batch.removeConflicts?.length` 为真才 `m.put([...nextConflicts.values()], "conflicts")`。若调用方把未变化的完整冲突数组再次传入仍会触发重写，这属于调用方问题。
- 真正的整包重写机会包括：增删/替换冲突集合中的任一条时重写**全部**已存冲突；`pull-writes.ts` 物化落账构造完整 `records` 并写回 `meta["retainedUnrecoveredConflicts"]`；join/切钥盒与计划索引也各自保存完整计划/内联字段（`docs/design.md:766-768`）。
- `Cycle.run()` 在冷启动扫描时调用 `disk.list()`；若本轮 `report.commits > 0`，还会再次遍历 `disk.list()`（`src/sync/cycle.ts:344-345`）。第二次扫描是否可删取决于 pull 物化后的内存快照、物化期间的新编辑、异常路径等语义，不能直接以“冗余”处理。

### 2.3 课题 2：内联二进制与保全载体

| 载体/键                                                              | 原始字段或写入点                                                                                                                                                                                                           | 何时写、为何重要                                                                                                                                            |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meta["conflicts"]`                                                  | `ConflictVersion.inlineBase64`；`src/sync/apply.ts:503,781` 对 rename 目标处未提交磁盘版本编码；`src/sync/engine.ts:591` 把 `local-held` 当前盘上内容编码；join 决策也会构造带内联字段的冲突                               | 冲突集合每变一次整体序列化写回；普通编辑冲突若已有已提交 `BlobRef` 不应误算为内联膨胀。无统一的“所有内联都 ≤64 KiB”上限                                     |
| `meta["retainedUnrecoveredConflicts"]` / `RetainedUnrecoveredRecord` | `inlineBytesBase64`、`copyInlineBase64`；`src/sync/pull-writes.ts:320,337,405,673,763,823,907,933`，`src/sync/engine-join.ts:124,2771,3092`                                                                                | 物化失败/不确定、拉取合并、pending 被保全时保存真实本地/合并字节；完成批次时过滤旧记录并写回完整数组。离线或冻结时远端不可依赖                              |
| join / 切钥盒、计划、持久化重试材料                                  | `epochJoinTxBox`、`epochJoinPlanIndexV1`、`epochCutoverDraftBoxV2`、`plannedBytesInlineBase64`、`baseInlineByPath` 等；见 `src/sync/epoch-join-guard.ts`、`epoch-cutover.ts`、`engine-join.ts` 及 `docs/design.md:766-768` | 用于跨步骤/崩溃恢复保留必要字节，可能与冲突记录、索引重复持有                                                                                               |
| 容量保全 C7                                                          | `meta.epochCapacityPreserveC7V1.localBytesBase64`，`src/ui/controller.ts:3746,3760,3774`，类型见 `src/sync/epoch-cutover.ts:331-340`                                                                                       | 为显式保全切钥保留本地字节；非普通热路径，但纳入同一有界性/恢复审查                                                                                         |
| `meta["resolution"]`（相邻观察项，非 base64 sink）                   | `PendingResolution.nextBytes`、可选 `copyBytes` 为 `Bytes`（`Uint8Array`），`src/local/state-store.ts:306-340,607,971,1333,2462-2463`                                                                                      | 人工冲突裁决的待执行计划存 `meta["resolution"]`，**不在 `pending` 表**；join 恢复时 `copyBytes` 会转成 `copyInlineBase64`（`src/sync/engine-join.ts:3092`） |
| 已提交待发送材料                                                     | `outbox` 中冻结的 `commitBytes`/上传草稿等                                                                                                                                                                                 | 属于需保留的待发送数据；单独确认存储形态、大小和上限                                                                                                        |

`admission`、密钥对象与认证标签中的 base64 是有界密码学字段，作为负对照，不与用户附件内联混为一谈。

### 2.4 课题 3：WebDAV 的并发、确认与重试

- `WebDavStore` 的 `small = Lane(16)` 同时服务非分片 `put`、`head`、`get`、`list` 等（`src/remote/webdav-store.ts:54`）；`chunks = Lane(mobile ? 2 : 4)` 只用于分片写（`:66`）。`list()` 当前是 `Depth: 1` 的串行栈式遍历（`:134-238`）。
- `put()` 成功后始终 `headRaw`，要求元数据有效且 `size === body.byteLength`，否则抛 `WebDAV write unconfirmed`（`:276-318`）；`info()` 拒绝缺失/弱 ETag、非法长度或时间（`:24-46`）。这是写入落盘确认的一部分，不能默认删掉。
- `put` 首写遇 `409` 才走逐级 `MKCOL`，之后重试一次 `PUT`；`MKCOL` 405 被容错接受，其他请求统一经 `request()` 走重试（`:89-133,276-318`）。当前无跨调用成功目录缓存。
- `retry()` **已经存在**（`src/remote/store.ts:271-292`）：对 408/429/503 及部分 5xx/网络错误最多四次尝试、指数退避+抖动；未读取 `Retry-After`，并发请求间也无共享限流状态。
- 直接用 `PUT` 响应头替代 `HEAD` 不成立：响应 `Content-Length` 是响应正文长度，不是新对象的存储长度。

### 2.5 课题 4：guard、能力组合、真实可达性与 OSS 新增路径

- `advance()` 在首次发布前和本轮尚未 admitted 的 blob/分片 `PUT` 前、commit `PUT` 前、head 写入前调用 `assertPublishingBeforeNewWrite`（`src/sync/outbox.ts:1053-1065,1184,1365,1428,1462`）；已 admitted 的行走本地确认零远端写。
- `readAdmission()`（`src/sync/admission-io.ts:242-311`）只有持有同一 state 的缓存且 `getRange` 可用时增量读；否则走 `fullRead`（`:214-238`，GET 全对象、32 MiB 硬上限、逐行 MAC/链校验、展开 manifest、计算状态、核对钉扎游标）。
- `isAdmissionActive()`（`:327-349`）对带 `epochId` 的会话直接为真；epoch 1 还取决于 v2/authKey、内存 `activeSet`、持久化标记或存在性 `HEAD`。其自身探测要与 guard 读取分开计数。
- **当前官方适配器下，“WebDAV + 已激活 admission + 无 getRange”不是可达热点。** `WebDavStore` 未声明 `supportsPutIfMatch === true` 或 `supportsAppendObject === true`，也无 `appendObject/getRange`；`vault-v2` 写入要求显式能力（`src/sync/vault-v2.ts:1687-1728`，WebDAV v2 默认只读）；`supportsHeadLog` 要求 `supportsAppendObject === true` 且有 `getRange`（`src/sync/head-store.ts:70`）。`S3Store` 只有 OSS 声明 `supportsAppendObject`，S3/R2 声明 `supportsPutIfMatch`（`src/remote/s3-store.ts:153-156`）。
- **0.4.3/0.4.4 新增的真实 OSS 路径（应同步纳入 M1 计数）**：
  - `S3Store.head()` 在 `mobile: true` 时直接使用 `lookupViaList`（`ListObjectsV2 maxKeys=1`）规避移动端 `HEAD 404 Stream closed`；桌面端遇 `Stream closed/IOException` 也会回退 `lookupViaList`（`src/remote/s3-store.ts:294-332`，提交 `7e03202`）。这对移动端请求耗时和列表配额有直接影响。
  - `assertOssWritePreconditions()`（`src/sync/admission-io.ts:375-416`，提交 `4639446`）通过 `probeRemoteBucketVersioning` 查询桶版本控制，并在 `permission-denied` 时按策略容忍未知；需将 versioning 探测单独记入 OSS 发布成本。
- `RemoteStore.get` 目前只有用于 `If-Match` 的 `etag` 选项，没有条件读“未修改”返回类型；WebDAV `request()` 把非 2xx（含 304）视为错误。304 若要做，是接口、适配器、缓存安全和调用方的共同变更，不是 `fullRead` 内部的小优化。

## 3. 测量体系与统计口径

### 3.1 三层，回答不同问题

| 层                    | 何时跑                              | 环境与用途                                                                                         | 可以断言什么                                                                                                                                 |
| --------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 0 确定性门禁** | 默认 `pnpm test` / PR               | Vitest、fake-indexeddb、计数 `RemoteStore`、`WebDavStore`/`S3Store` 计数 `Transport`；不设墙钟阈值 | 逻辑调用与实际 HTTP 方法次数、重试次数、IDB `put/delete` 与事务次数、JSON 序列化 UTF-8 字节、固定输出摘要/排序。锁住放大回归与能力分支可达性 |
| **Tier 1 按需微基准** | 显式 `pnpm bench:m1`（不进默认 CI） | Node 22+（esbuild 打包至 `bench-results/`），确定性种子，本地受控 WebDAV/OSS HTTP mock             | 带原始样本的墙钟/吞吐/扩展斜率、GC 后 retained heap（独立 GC 协议）、模拟限流行为。只代表 Node/fake-indexeddb 范围，不冒充真机               |
| **Tier 2 真实运行时** | 里程碑/发版前人工触发               | 隔离真实 Obsidian Electron（复用 `scripts/e2e/cdp.mjs`）、真机 iOS/Android、真实 WebDAV/OSS        | 真实 IDB 事务/落盘/配额、主线程 Long Task 与输入延迟、进程内存/RSS/OOM、真实限流与弱 ETag                                                    |

### 3.2 计数分层

- **网络**：`RemoteStore` 包装仅数逻辑 `list/get/put/head/getRange`；`WebDavStore`/`S3Store` 的 `PUT → 409 → MKCOL → PUT → HEAD`、`HEAD → ListObjectsV2` 回退及重试，包在注入的 `Transport.send` 或本地 HTTP 服务上计数。同时报告 `logicalCalls`、`wireRequestsByMethodAndStatus`、`retryAttempts` 与字节数。
- **IndexedDB**：区分 `StateStore.commit()` 次数、`files/pending/outbox/meta` 各表 `put/delete` 次数、事务次数，以及精确计算的逻辑 JSON UTF-8 字节。真实磁盘写放大只在 Tier 2 观察。
- **admission / 加密**：区分 `isAdmissionActive` 探测、`probeBucketVersioning`、`readAdmission` 的 `get`/`getRange`、返回 `fromFull`/增量、解析行数、verify/expand 耗时与下载字节。
- **计数器不改行为**：不改变并发顺序、请求头、缓存、重试或异常类型；不在计时热路径对大对象反复 `JSON.stringify`。

### 3.3 M1 固定口径（Seed、JSON Schema 与入口）

- **默认种子**：`WUGAN_BENCH_SEED=20270101`（Mulberry32 确定性 PRNG）。
- **固定数据集参数**：
  - 课题 1：`N ∈ [1000, 5000, 10000, 25000]`；目录深度 2–4 层；默认 99.9% 无折叠碰撞，另设 5% 大小写/Unicode NFC 碰撞对照组；背景冲突 `K ∈ [0, 50, 500]`（含少量大内联记录）。
  - 课题 2：Markdown `4 KiB / 128 KiB`，单分片二进制 `1 MiB / 4 MiB`，多分片 `12 MiB`（不可压缩伪随机字节与可压缩重复文本各一组）；叠放 `1 / 5 / 20` 条冲突。
  - 课题 3：目录数 `10 / 100 / 300`（宽浅树与窄深链各一组），对象数按比例分布；本地 mock RTT `2 ms / 40 ms / 100 ms`，另设 429 + `Retry-After` 与截断 PUT 故障对照。
  - 课题 4 / OSS：WebDAV v1（未激活）、WebDAV v2（只读）、OSS 激活（`getRange` 增量 + `probeBucketVersioning` + `mobile ListObjectsV2` vs 桌面 `HEAD`）、人工无 `getRange` 能力桩；admission 日志行数 `20 / 200 / 1000`。
- **统一输出文件**：写入 `.gitignore` 已忽略的 `bench-results/<runId>.json`：

  ```json
  {
    "schemaVersion": 1,
    "runId": "m1-20270102-...",
    "gitSha": "4639446",
    "dirty": false,
    "version": "0.4.4",
    "seed": 20270101,
    "env": { "node": "v22.x", "platform": "win32", "arch": "x64", "cpus": 0, "totalMemBytes": 0 },
    "scenarios": [
      {
        "id": "state.open.10k",
        "tier": 1,
        "unit": "ms",
        "warmup": 2,
        "samples": [],
        "failures": [],
        "counters": {},
        "summary": { "n": 0, "median": 0, "min": 0, "max": 0, "mad": 0, "iqr": 0 }
      }
    ]
  }
  ```
- **样本与统计规则**：小样本 `N ≤ 20` 只报 `median / min / max / mad / iqr` 与原始点；`p95` 需 `N ≥ 40`，`p99` 需 `N ≥ 200`。延迟与 GC 后 retained heap 分协议测量，不静默剔除离群点。复杂度斜率 `α`（`log y = α log N + c`）中 `α > 1.25` 仅作人工排查告警，不作 CI 失败条件。
- **M1 入口命令**：
  - 确定性门禁（随 `pnpm test` 执行）：`tests/perf/invariants-budget.test.ts`
  - 按需微基准：`pnpm bench:m1`（打包并运行 `scripts/bench/run-m1.ts`，输出 `bench-results/m1-latest.json`）

### 3.4 硬门禁与暂定性能预算

**A. 硬门禁（不可为性能目标妥协）**

- 同步、冲突保全、离线/冻结、join/切钥既有安全与恢复测试全过；4 MiB 分片、五张 IDB 表、18 B 信封等约束不变。
- 默认 `pnpm test` 零墙钟断言。
- `StateStore.commit()` 无冲突增删时 `meta.put("conflicts")` 次数必须为 `0`。
- 并发 `list()` 的任何候选实现必须与串行 oracle 的结果、去重、排序、`startAfter/maxKeys` 完全一致。
- 内联持久化方案必须保持最多五张 IDB 表、不新增附件二进制缓存、不要求离线/冻结时上传远端、旧格式可读且清理不丢唯一副本。
- Mid-flight Freeze 断言：任一 guard 观测到冻结后零新 blob/commit/head 写请求并抛 `EpochFrozenError`（不要求撤回已在线上的请求）。

**B. 暂定性能预算（全部待 M1/M2 真实环境校准，非既定验收线）**

| 课题              | 暂定预算/观测重点                                                                                                                    | 不行动条件                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 1 万级库          | 真 IDB 下 10k `open()` < 800 ms、单次长任务 < 50 ms；增量 10 文件 `apply` < 150 ms；逻辑行留存 < 1.5 KiB/row（区分对象字节与堆增量） | 真机已流畅且索引堆占比 < 10% 时仅保留回归                              |
| 2 内联冲突        | 记录 `rawBytes`、`encodedBase64Bytes`、`logicalMetaJsonBytes`、Node `heapUsed/external/arrayBuffers` 及真机配额/RSS                  | 仅在所有 sink 实测有界且无写放大/配额风险时不改格式                    |
| 3 WebDAV          | 100 目录、RTT 100 ms 下测 `list()` 相对串行分布与 429/重试；`HEAD` 仅观测占比不设默认裁剪线                                          | 目录轮数极少或并发触发重试风暴则不提高并发；`MKCOL` 重试 < 5% 则不缓存 |
| 4 admission / OSS | 输出三轨+OSS 可达矩阵与 `get`/`getRange`/`ListObjectsV2`/`probeBucketVersioning`/验签 CPU 归因                                       | WebDAV 写路径不激活 admission；OSS 增量成本可接受则不做 304            |

## 4. 四个课题怎么测

### 4.1 万级库：拆解 `open`、增量提交、批量拉取与盘扫描

- **S1**：`N = 1k / 5k / 10k / 25k`，预置合法 `files`/meta，新连接 `open()`（拆 IDB 读取、索引构建、meta 解析）。
- **S2**：10 个新增/修改/删除/重命名，测 `commit()` 的规范化、单事务写与索引更新。
- **S3**：1,000 行批量 `commit()`；另核查 `Cycle.run()` 在 `report.commits > 0` 下的二次 `disk.list()` 路径。
- **S4**：99.9% 无碰撞 vs 5% 折叠碰撞，测 `Set` 分配、查找、删空回收与 GC 后 retained heap。
- **S5a / S5b**：共享课题 2 的冲突 fixture。S5a 在 `K = 0/50/500` 条背景冲突下提交普通小文件，断言 `meta.put("conflicts")` 为 0；S5b 新增/删除/替换一条冲突，测 `rewriteBytes` 与 `affectedRecords`。
- **S5c**：`retainedUnrecoveredConflicts` 与 join/切钥盒的独立重写与重复持有成本。

### 4.2 内联二进制：生命周期表与三维度指标

- 共享 fixture 覆盖 Markdown/二进制各档位、`apply.ts` rename 目标内联、`engine.ts` `local-held`、`pull-writes.ts` 保全记录、`engine-join.ts` / `epochCapacityPreserveC7V1`、`PendingResolution`（独立计为 `Bytes` 近亲）。
- 分开记录三维度指标，不混成单一倍率：
  1. `logicalMetaJsonBytes`：生产序列化后的精确 UTF-8 JSON 字节。
  2. Node 留存内存：独立 GC 协议下的 `heapUsed`、`external`、`arrayBuffers` 增量。
  3. 真实运行时（Tier 2）：Obsidian Electron RSS、`QuotaExceededError`、真机 WebView 存活。
- M3 候选并列评审，不预设赢家：**A** 五表内分块/分键、**B** 受控本地冲突副本文件、**C** 在线且已 admitted 时远端 `BlobRef` + 离线兜底（以及保持现状/限额/复用现有副本）。

### 4.3 WebDAV：有界并发、限流与写入确认

- 矩阵：10 / 100 / 300 目录（宽浅树 vs 窄深链），RTT `2 / 40 / 100 ms`，强 ETag / 429+`Retry-After` / 截断 PUT / 409 目录共享。
- 重点观测：逻辑调用 vs wire HTTP 方法次数、`PROPFIND` 轮数与串行基线耗时、`put` 后 `HEAD` 占比、`MKCOL` 重试占比、并发度与 429 放大。
- 候选动作：优先评估独立 `listLane` 有界并发 `PROPFIND`（保留 `Depth: 1`，首错取消、收敛、排序与分页与串行 oracle 一致）；`Retry-After` 限流按需补齐；`MKCOL` 会话缓存按占比门控；`put` 后 `HEAD` 默认永久保留。

### 4.4 admission 与 OSS 真实路径：可达矩阵与成本归因

- **四轨可达矩阵**：
  1. WebDAV v1（未激活 admission）：验证普通写前 guard 零远端 GET。
  2. WebDAV v2（只读）：验证不进入发布/写路径。
  3. OSS 激活（具备 `AppendObject` + `getRange`）：测增量 `getRange`（空/非空）、`probeBucketVersioning`、移动端 `ListObjectsV2` 替代 `HEAD`（`7e03202`）与桌面 `HEAD` 差异、真实 HMAC/链验签 CPU。
  4. 人工能力桩（active 但无 `getRange`）：仅作 fail-closed/回退设计对照，不代表当前官方适配器热点。
- **候选 `If-None-Match → 304`**：仅交安全线评审，不由性能线擅自实现；要求显式条件读接口、强 ETag 与 `authKey/vault/epoch/epochId` 绑定、弱/缺/错配回退、200 全验、冻结追加改变验证器等证明义务。

## 5. 候选优化与决策表

| 候选                                       | 阶段/优先级                     | 现状与前提                                              | 放弃/降级条件                                    |
| ------------------------------------------ | ------------------------------- | ------------------------------------------------------- | ------------------------------------------------ |
| 计数仪表与四课题+OSS 基线                  | **M1 必做**                     | 当前无 bench 脚本/计数测试；不动生产代码                | 不适用                                           |
| 课题 2：大内联/保全稳定性治理              | **P0 候选（M1 测绘，M3 拍板）** | 多条可达路径可内联实际字节，无统一上限                  | 所有 sink 实测有界且真机无写放大/配额风险则不改  |
| WebDAV 独立有界并发 `PROPFIND` + 必要限流  | **P0 候选（M2 优先）**          | 串行 Depth:1；`small` 共享；已有 retry 无 `Retry-After` | 轮数极少、或被限流打回、无法保序取消则降级       |
| 紧凑 `rowsByFoldPath`（单值/集合）         | **P1 证据门控（M2）**           | 当前每折叠键 `Set`                                      | 索引堆占比 < 10% 且构建非瓶颈则保留 `Set`        |
| 调用方冗余冲突提交 & 二次 `disk.list()`    | **P1 证据门控（M2）**           | 已有批级 `touchConflicts`；二次扫描真实存在             | 无冗余且扫描占比低，或无法证明不漏并发编辑则保留 |
| `MKCOL` 成功目录会话缓存                   | **P1 证据门控（M2 可选）**      | 首写 409 后逐级 `MKCOL` 无缓存                          | `MKCOL` 重试占比 < 5% 则不做                     |
| `open()` 分片让出 / 审视 `commit()` 校验   | **P2 证据门控**                 | `open()` 非逐行 valibot；`commit()` 解析占比未知        | 真机无 > 50 ms 长任务或解析非主导则不做          |
| 默认去掉 `put` 后 `HEAD`                   | **不建议**                      | 验证强元数据与长度；PUT 头不能替代                      | 无法证明等价则永久保留                           |
| 课题 4：304 条件读                         | **跨线评审**                    | 仅 OSS 增量可达；304 需改接口且不省 RTT                 | 安全线未批或增量成本可接受则止于证据包           |
| 跳过/缓存 `assertPublishingBeforeNewWrite` | **不做**                        | 安全强约束                                              | 不在性能优化授权内                               |

## 6. 分阶段路线

### M1：测得准，不改生产行为（本阶段）

- 产出：
  - `tests/perf/counting-transport.ts`：双层请求计数（逻辑 `RemoteStore` + `Transport.send`）、IDB 事务/`put`/`delete` 计数、确定性 PRNG 与逻辑 UTF-8 JSON 字节计算。
  - `tests/perf/invariants-budget.test.ts`：默认 `pnpm test` 运行的 Tier 0 零墙钟不变量测试（含 `StateStore.commit()` 零 `conflicts` 重写、`WebDavStore` `PUT→409→MKCOL→PUT→HEAD` wire 计数、`S3Store` mobile `ListObjectsV2` 计数、admission 四轨可达性与冻结观测点断言）。
  - `scripts/bench/run-m1.ts`（`pnpm bench:m1`）：esbuild 打包至 `bench-results/` 后用 Node 22+ 跑四课题+OSS 微基准，产出 `bench-results/m1-latest.json`。
  - `docs/perf-baseline-0.4.4.md`：M1 实测基线报告（含四课题数据、内联 sink 生命周期表、WebDAV 分解、admission/OSS 可达矩阵与 M2/M3 建议）。

### M2：Tier 2 真实 IDB 校验 + 低风险局部优化

- 复用 `scripts/e2e/cdp.mjs` 与隔离真实 Obsidian Electron Vault 测真实 IDB、`PerformanceObserver` 长任务与大值写入（另行标注真机 iOS/Android 待补测）。
- 按 M1 证据优先试点 WebDAV 独立 `listLane`/有界 `PROPFIND`、紧凑索引或冗余扫描处理；前后同 seed 对照。

### M3：持久化格式与跨线决策

- 课题 2：基于 M1/M2 数据选定 ADR（A/B/C 或维持/限额），补兼容读、故障注入与配额压测。
- 课题 4：仅当真实活跃热点且安全线批准规范时推进，否则止于证据包与负向测试。

## 7. 执行清单

- [x] 基线刷新至 `main@4639446`（`0.4.4`，94 个测试文件），补充 `0.4.3/0.4.4` OSS 路径。
- [ ] 默认测试只加确定性计数/字节/结构断言，零墙钟阈值。
- [ ] 每个基准记录 seed、环境、SHA/dirty、原始样本；小样本不报 p99；不静默删离群值。
- [ ] 并发优化不饿死共享操作、不绕过限流/校验；`HEAD` 与发布 guard 默认保留。
- [ ] 大内联优先保离线/冻结可恢复、旧数据可读、清理不丢唯一副本。
- [ ] 交付前通过 `pnpm typecheck && pnpm check && pnpm test && pnpm build`。

## 附录：Gemini 咨询记录（历史留存）

- 2027-01-01 使用 Gemini 网页版（Plan 模式、模型 `Neon`）完成两轮独立咨询与异议复核（共 45 分 09 秒，会话 <https://gemini.google.com/app/3180cedef0931209>，原文归档于 `D:/Temp/gemini-wugan-perf-20270101-1/`）。
- 核心修正：删除对 `StateStore.commit()` 伪 dirty 缺口的假设；撤回“大内联默认改本地文件”；纠正“WebDAV active admission 每次 fullRead”为不可达路径；将 `If-None-Match → 304` 降为跨线待证候选；统一统计口径、三层测量与无新增重依赖工具链；保留对 `PendingResolution` 存储位置与 CDP 适用范围的源码校正。
- 剩余不确定性全部交由 M1/M2 实测与安全线评审回答，不再继续纯讨论。
