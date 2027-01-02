# 无感同步（wugan-sync）架构优化、极致体验与最低成本完整方案（v0.5 路线图）

> **基线提交**：`main` / `83c7f50`（`package.json` `0.4.5`）  
> **参考输入**：结合历史架构评审交叉核对与仓库源码逐行审计整理，与 [设计文档](design.md) 约束对齐。  
> **生效范围**：作为 v0.5 周期架构治理、UX 升级与降本增效的统一实施蓝图。涉及协议门禁微调（§2.3）落地时，须同步更新 [docs/design.md](design.md) §15.7 / §16.2，保持单一事实来源一致。

---

## 0. 目标、原则与安全红线

### 0.1 三大核心目标

| 目标维度           | 核心衡量指标                                                                | 落脚点                                                                                                                               |
| ------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **最好的方案**     | 零协议破坏、零安全降级、最小必要架构切口、单源状态派生                      | 消除分散可变状态引发的静默缺陷（P0-A/B）；用薄 seam、单源注册表与显式装饰器止血；拒绝为洁癖推倒重写                                  |
| **最好的用户体验** | 零猜测上手、诚实不欺骗、零惊吓弹窗、零打扰编辑、当前笔记秒级优先            | 首启只读探测自动分流新建/加入、诚实状态栏、E1 Secret Key 可找回可扫码、非阻断提醒、推拉双侧优先                                      |
| **最低的使用成本** | 个人云账单趋近 ¥0、手机流量与耗电最小化、心智与误操作成本最低、维护半径可控 | 消除跨纪元写门禁 2× 全量重下、`key-wrap-v2` 304/Range、桌面切焦空轮询冷却、消除 IDB 写放大、云预设主推 R2 免费档、轻量化本月开销统计 |

### 0.2 不可动摇的护城河（严禁破坏）

1. **端到端加密与幂等底座**：18B `WGN1` 二进制信封、PBKDF2-SHA256（600k）+ HKDF 确定性 nonce、`fileSeed` 与冻结 `commitBytes` 重发、超时后回读确认而非盲目重放。
2. **本地隔离与 6 表红线**：严格按 `app.appId` 隔离 IndexedDB（`wugan-sync-${app.appId}`），严禁新增第 7 张表或升级 IDB schema 版本；`deviceId`、S3 AK/SK、子密钥永不写入 `.obsidian/plugins/wugan-sync/data.json`。
3. **跨纪元与清扫安全红线**：
   - `PreSweepRecheck` 每批（≤50 key）完整复核绝不降级；绝不开放常规后台自动云端清扫或删除未激活候选前缀；
   - 遵循 [docs/design.md](design.md) §15.7 与 §16.2：`Controller.verifySessionIntegrity` **不做跨周期 `verified` 布尔缓存**；每周期必须对当前纪元最新尾部、冻结状态与认证根做新鲜核验，且旧格式根一律拒绝。
4. **编辑器安全红线**：绝不向活跃编辑器写入 `<<<<<<<`；IME 组合输入与输入冷却期间绝不覆盖文档。
5. **零 Node/Electron 依赖与社区合规**：`src/` 严禁引入 Node 内置模块或 Electron API；UI 严禁直接赋值 `el.style.*` 或 `attr: { style }`（社区审核 `obsidianmd/no-static-styles-assignment` 红线）；严禁正则 lookbehind（兼容 iOS < 16.4）。

### 0.3 架构改造与数据流总览

```mermaid
flowchart LR
  subgraph UI["UI 与编排薄层（src/ui/）"]
    SWP["SessionWritePolicy\n（纯函数重算写权限）"]
    SSP["SyncStatusPresenter\n（诚实状态派生）"]
    ONB["首启预检引导 + 云预设\n（R2 免费首选 / OSS 成本提示）"]
    SKR["E1 Secret Key 找回\n+ 加密二维码回填"]
    COST["本月请求/流量/304 省流统计"]
  end

  subgraph SYNC["同步与安全门禁（src/sync/）"]
    WPF["WritePreflight\n（单写域共享，去重 2x→1x）"]
    KW["key-wrap-v2 增量读\n（强 ETag 304 + Range）"]
    EBC["不可变历史 epoch-rotate\n绑定证明缓存"]
    SCHED["Scheduler 桌面切焦空轮询冷却"]
    PRI["推/拉双侧活跃笔记优先"]
  end

  subgraph REMOTE["远端存储层（src/remote/）"]
    SWR["StrictWriteRemote\n（显式 fail-closed 装饰器）"]
    LANE["S3Store 三车道\ncontrol / data / chunks"]
    RETRY["frozen-idempotent\n429/503 有界重试"]
  end

  subgraph LOCAL["本地状态层（src/local/）"]
    MR["META_REGISTRY\n（单源保留/清除/阻断表）"]
    IDB["IDB 写放大节流\nreadText / blameHist / blameStaged"]
    LEASE["租约/世代令牌写前复核"]
  end

  SWP --> SYNC
  SSP --> UI
  ONB --> SYNC
  WPF --> KW
  WPF --> EBC
  SYNC --> SWR --> LANE --> RETRY
  SYNC --> LOCAL
  MR --> IDB
  LEASE --> IDB
```

---

## 1. 源码交叉复核：关键补漏与设计纠偏

在直接进入实施前，以下经最新源码核实的关键发现构成本方案的核心差异点：

1. **P0-B 不仅漏保留 `epochReadyForSync`，还丢失了整个 E2+ `VaultSession` 与 `deviceId`**：
   - 源码实证（`src/ui/controller.ts` `resetLocalIndex`）：重置后直接调用 `this.start(remote, { vaultId, keys }, ...)`，丢失 `epoch`、`epochId`、`authKey`、`rootRecordKey`、`rootRecordSha256`（前置的 `verifySessionIntegrity` 同样未传这些字段）。哪怕补上 `keepMeta`，E2+ 重置后仍会以残缺会话启动并立即报错。
   - 同时 `src/local/state-store.ts` `resetSyncIndex()` 的 `keepMeta` 未保留 `"deviceId"`，每次重置都在云端凭空新增一台幽灵旧设备，增加长期扫描与存储噪音。
2. **跨纪元写门禁是 2× 全链重复下载，且必须精准对齐 `docs/design.md` §15.7 / §16.2**：
   - 源码实证（`src/sync/engine.ts`、`src/ui/controller.ts`、`src/sync/vault-v2.ts`、`src/sync/admission-io.ts`）：每次写入先经 `assertEpochReadyForSession` 全量拉 `vault-v2.json` + `key-wrap-v2.ndjson` + 每个历史源纪元整份 `admission.ndjson`（含 `bypassCache: true` 展开 manifest）；随后 `guardWrite`（`verifySessionIntegrity`）再把上述全部网络请求与校验完整跑第二遍。
   - 方案采用**单写域 `WritePreflight` 去重 + 不可变历史绑定证明缓存 + `key-wrap-v2.ndjson` 强 ETag `304 + Range` 增量读 + `vault-v2.json` 内存不可变缓存**；同时严守 §15.7 / §16.2（不做跨周期 `verified` 缓存，每次仍真实发远端新鲜探测，不削弱 `root.json` 严格 `formatVersion: 2` 校验）。
3. **桌面切焦空轮询的隐性请求与费用放大**：
   - 源码实证（`src/sync/scheduler.ts` `focus()`）：只要失焦过一次（`blurredSinceFocus`）或距上次同步 `>= 500ms`，切回窗口就立即触发 `schedule(0)`。桌面端频繁 Alt+Tab 切软件会在无本地改动时产生大量无意义远端 `HEAD/GET/LIST` 请求。
4. **`archive` 计数位置精确纠偏**：
   - 桌面状态栏 `statusInfo()`（`src/ui/controller.ts`）未将 `archive` 算进冲突角标；真正把 `archive` 混入总数的是弹窗标题 `src/ui/status-modal.ts`（`冲突收件箱（N）`）。
5. **移动端按需附件策略明确默认关闭**：
   - 保留现有默认全量无感行为，**不**在移动端新建配置中强制开启大附件按需下载（默认关闭）；仅在设置与省流引导中提供清晰的一键开关，供需要省空间/省流量的用户主动启用。
6. **主动裁剪低性价比项**：
   - 砍掉 `obsidian://` deep link 配对 URI（应用内摄像头实时扫码 + 相册选图 + 粘贴导入已完整交付）与 `.canvas` 专用三方合并（受众极窄且易视觉错乱）。

---

## 2. 第一阶段（Phase 1）：止血、降本与信任底座

> **优先级**：P0（必做，立即见效）  
> **预计工作量**：4–6 天（拆为 Batch 1A / 1B / 1C 三个独立提交）  
> **核心价值**：根治静默不推送与重置卡死事故；把跨纪元 OSS/S3 写同步控制面流量与请求费打掉 >90%；消除桌面切焦空轮询与移动端 IDB 写放大；补上 E1 Secret Key 找回缺口。

### 2.1 根治 P0-A：写阻断策略纯函数化（`SessionWritePolicy`）

- **根因**：`src/ui/controller.ts` 在 `restore()` 未就绪时写入 `this.writeBlockReason`，后续 `startEpochSession`、`enterEpochAfterAuth`（fresh/ready）与 `openEpochCutover` 关闭回调调用 `start()` 时原样继承该历史字符串，导致完成 join/fresh 后静默处于只读态，本地修改永不推送，直到手动锁定再重输口令。
- **实施方案**：
  1. 新增纯函数模块 `src/ui/session-write-policy.ts`：

     ```ts
     export type WritePolicyInput = {
       provider: Provider;
       ossVersioning?: BucketVersioning;
       v2Effective?: Pick<V2Effective, "updateMode">;
       remoteSupportsPutIfMatch: boolean;
       sessionIntegrityError?: string; // sticky：仅显式 lock() 或重新认证成功时清零
       userPullOnly?: boolean;         // 为 Phase 3 主动只读镜像预留
       epochReadyBlockedReason?: string;
     };
     export function deriveWriteBlockReason(input: WritePolicyInput): string | undefined;
     ```
  2. 派生优先级：`sessionIntegrityError` > `epochReadyBlockedReason` > `ossReadOnlyReason` > `v2IfMatchReadOnlyReason` > `userPullOnly`。
  3. 移除 `Controller` 上可跨会话继承的 `this.writeBlockReason` 可变字段；改为维护结构化事实（`ossVersioningState`、`v2UpdateMode`、`sessionIntegrityError`），**每次 `start()` 入口强制调用 `deriveWriteBlockReason(...)` 实时重算**并写入 `engine.writeBlockedReason`。
  4. `restore()` 进入 unready 锁定态时仅更新锁定态提示，绝不污染后续 `start()`。
- **测试要求**：真实 E2+ 回归测试覆盖 `restore(unready) → join/fresh/ready → start`，探针断言确实走过 unready 分支且 `start()` 后 `engine.writeBlockedReason === undefined`、本地修改成功推送；同时验证 `sessionIntegrityError` 仍保持 sticky，不会被普通恢复或重试覆盖。

### 2.2 根治 P0-B：`resetLocalIndex` 完整会话重建 + `META_REGISTRY` 单源治理

- **根因**：`resetSyncIndex()` 清掉了 `epochReadyForSync` 与 `deviceId`；`resetLocalIndex()` 重置后直接用 `{ vaultId, keys }` 调 `this.start()`，丢失全部 E2+ 纪元会话字段并绕过 ready/marker 检查。
- **实施方案**：
  1. 新增 `src/local/meta-registry.ts` 单源注册表 `META_REGISTRY`（零新增 IDB 表），为所有 `meta` 键与前缀族声明 `resetPolicy` 与 `unbindPolicy`（`"preserve" | "clear" | "block"`）：
     - **`resetSyncIndex` 保留（`preserve`）**：`schemaVersion`、`storageFormat`、`snapshotGuard`、`vaultId`、`keys`、`credentials`、`credKey`、**`deviceId`（新增保留，消除幽灵设备）**、`isolations`、`syncLease`、`activityLog`、`diagnosticLog`、`ossRiskAck`、`ossUnknownVersioningAck`、`protocolVersion`、`v2VaultPin`、`attachmentState`、`epochJoinSupersededBox`、`retainedUnrecoveredConflicts`（及分片键）、`admissionCursors`、`admissionCursor`、`v2SecretKeyBox`、`v2SkKey`、`pendingV2InitBox`、`v2AuthKey`、**`epochReadyForSync`（新增保留）**、`verifiedEpochBindings`（不可变历史证明缓存，见 2.3）、`syncCostStats`（轻量开销统计，见 3.6）。
     - **`resetSyncIndex` 清除（`clear`）**：`seen`、`appliedRootSha256`（清除以重新物化当前纪元根与提交）、`scopeSkipped`、`caseAliases`、`dirtyPaths`、`sweepCursor`、`admissionEnabled`。
     - **阻断清除（`block`）**：`pullPlan`、`pullCursor`、`epochJoinMarker`、`epochFreshInitMarker`、`epochCutoverGuard`、`resolution`、`salvage`、`bulkRestore`、`conflicts`（及分片键）；`unbindRemote` 额外阻断 `retainedUnrecoveredConflicts` 与非空 `outbox`。
  2. 由 `META_REGISTRY` 单源生成 `clearBlockReason`、`assertResettable`、`resetSyncIndex` 白名单与 `unbindRemote` 白名单，彻底消除四处清单漂移。
  3. 重写 `Controller.resetLocalIndex()`：
     - 重置前用当前真实 `this.engine?.session`（或经 `verifyV2WithCachedKeys` 还原的完整会话）执行 `verifySessionIntegrity`，不再拼装残缺会话；
     - `resetSyncIndex()` 完成后，复用统一重启路径：通过 `verifyV2WithCachedKeys` + `getV2AuthKey()` 重建完整 `VaultSession`（含 `epoch`/`epochId`/`authKey`/`rootRecordKey`/`rootRecordSha256`），执行统一的 `isReadyForSession` + `joinMarker` + `freshMarker` 分流，并由 `SessionWritePolicy` 重算写权限。
- **测试要求**：
  - 单元测试校验所有源码写入的 `meta` 键均已在 `META_REGISTRY` 登记（防漏登）；
  - E2+ 回归测试：`resetLocalIndex()` 后完整保留 E2+ 会话字段、`deviceId` 不变、`epochReadyForSync` 保留、首次拉取正常重放当前纪元根与提交不抛 `EpochJoinRequiredError`；存在 `epochJoinMarker` 或 `epochFreshInitMarker` 时重置被明确阻断。

### 2.3 跨纪元写门禁与轮询降本（流量与请求费直降 >90%）

- **现状浪费**：每次普通写同步触发 `2×` 全链取证（`assertEpochReadyForSession` + `verifySessionIntegrity`），在切过 2~3 次密钥的 OSS 仓库中，每存一次笔记光控制面就反复下载数 MB 不可变历史 `admission.ndjson` 与整份 `key-wrap-v2.ndjson`；叠加桌面频繁 Alt+Tab 切焦无冷却空跑，持续产生冗余流量费与延迟。
- **实施方案（四层降本，严守 §15.7 / §16.2 红线）**：
  1. **单写域共享 `WritePreflight`（立省 50% 请求）**：
     - 在 `SyncEngine.exclusive()` 的单次写操作作用域内合并 `assertEpochReadyForSession` 与 `guardWrite`（`verifySessionIntegrity`）：仅做 1 次新鲜远端取证、1 次 pin 与 MAC 验签、1 次 `root.json` 严格校验、1 次纪元就绪断言，结果仅沿本次调用栈传递，**永不跨周期缓存 `verified`**。
     - `flushPending` 逐条推进时保持单条撤销/锁定检测语义。
  2. **不可变历史 `epoch-rotate` 绑定证明缓存（消除 $O(E \times \text{旧日志体积})$ 下载）**：
     - 原理：在 `oss-append-log` 模式下，任何已通过完整 `verifyEpochRotateAdmissionBinding` 校验的历史 `epoch-rotate` 行，其偏移、前缀哈希、候选行哈希与目标 `rootRecordSha256` 已被 `v2VaultPin.genesisSha256` 与 `key-wrap` 滚动链密码学钉死，永不可变。
     - 强绑定缓存键：

       ```ts
       proofKey = sha256(
         `${vaultId}|${genesisSha256}|${sourceEpoch}|${sourceEpochId ?? "root"}|${row.epoch}|${row.epochId}|${positionInWrap}|${sourcePrefixSha256}|${candidateLineSha256}|${row.rootRecordSha256}`
       );
       ```
     - 存储在内存 `Map` + `meta.verifiedEpochBindings`（定长最近 64 条，每条约 100B），仅在完整验证且通过 `admissionCursors` 钉扎后写入。
     - **红线守卫**：`verifiedSourceAdmission`（join/cutover 强取证场景）支持且默认传 `bypassProofCache: true` 全量重验；**绝不缓存当前纪元的可变 `admission.ndjson` 尾部或冻结状态**。
  3. **`key-wrap-v2.ndjson` 强 ETag `304 + Range` 增量读 + `vault-v2.json` 不可变缓存**：
     - 复用 `src/sync/admission-io.ts` 已经过真实 OSS 黑盒验证的条件读取模式：
       - `vault-v2.json` 经 `genesisSha256` 验证且与 `v2VaultPin` 匹配后在会话内存缓存（`lock()` / 换目标 / 异常时清空）；
       - `key-wrap-v2.ndjson` 每次写前带 `ifNoneMatch: cachedEtag` 发 `getRange(lastOffset)`：未变化返回 `304`（`0 B` 流量、0 次重解析），有追加返回 `206` 仅校验增量尾行；弱 ETag / 长度回退 / 错位立即 fail-closed 回退全量重验或抛错。
     - `root.json` 保持 §16.2 严格 `formatVersion: 2` 与 `authTag` 校验（单写域内经 `WritePreflight` 去重为 1 次，并支持强 ETag `304`）。
  4. **桌面切焦空轮询冷却（`src/sync/scheduler.ts`）**：
     - 有本地待推送变更（`this.pending`）时，切回窗口仍立即 `schedule(0)`，零延迟；
     - **无本地变更仅拉取检查时**，增加轻量冷却窗（如距上次成功空跑检查 `< 10s` 不因 Alt+Tab 立即重触发），砍掉高频切窗场景 70%+ 无效远端探测；移动端切回前台保持立即对齐（无冷却限制）。
  5. **文档同步**：落地同时更新 [docs/design.md](design.md) §15.7 / §16.2，明确写入单写域 `WritePreflight`、`key-wrap-v2` 304/Range 条件新鲜探测与不可变历史绑定证明缓存的契约边界。
- **测试要求**：
  - 在 `tests/perf/invariants-budget.test.ts` 新增 **E2/E3 跨纪元写同步请求与下行字节硬预算**：断言稳态 `push` 对历史 `admission.ndjson` 的 GET 为 `0`、对 `key-wrap-v2.ndjson` 命中 `304`（`0 B`）、对 `vault-v2.json` 重复 GET 为 `0`；
  - 篡改测试：修改 `key-wrap` 前缀任意 1 字节、替换 ETag、注入新 `epoch-rotate` 行或旧格式 `root.json` 时，立即绕过缓存并 fail-closed 拒绝写入；
  - 调度器测试：有 `pending` 切焦立即触发，无 `pending` 在 10s 冷却期内切焦不重复空跑。

### 2.4 IDB 读/写放大治理与租约迟到写入防护

- **现状问题**（`src/local/state-store.ts`）：`readText` 每次命中双表重写含 gzip `bytes` 整行；`putBlameStaged` 每次写入全前缀 cursor 扫描裁剪；`getBlameHist` 每次读取都异步写回 `usedAtMs`；移动端切后台租约过期后在途同步仍可能落盘过期状态。
- **实施方案**：
  1. **`readText` 节流近似 LRU**：读取路径改为纯只读事务；内存中收集待更新 `used` 的 `blobId` 队列，仅当距上次 `touch` 超过 60s 或积攒 ≥ 50 次时节流批量更新。
  2. **`getBlameHist` 节流 `usedAtMs`**：若 `Date.now() - row.usedAtMs < 10 * 60_000`（10 分钟）直接返回，零写盘。
  3. **`putBlameStaged` 轻量计数器裁剪**：内存追踪 `staged` 条目计数（首次写入按需 `count()` 初始化一次，零 IDB schema 变更），仅超过软阈值（`BLAME_STAGED_MAX_ENTRIES + 16`）时才开 cursor 裁剪。
  4. **同步会话写路径租约/世代令牌复核**：在 `SyncEngine` / `PullWrites` / `Cycle` 写 IDB 与落盘 Vault 前校验 `assertWriteLeaseActive()`（`!signal?.aborted && leaseOwned && lockGeneration === startGen`）。**明确不拦截**设置保存、日志记录、锁定/解锁等非同步会话的全局 `state.commit`。
- **测试要求**：探针断言连续 10 次 `readText` 命中仅触发 `0–1` 次 IDB 写事务；连续 10 次未超限 `putBlameStaged` 触发 `0` 次 cursor 扫描；租约过期后在途同步提交与磁盘写入被拒绝且不污染状态。

### 2.5 远端层韧性与 fail-closed 加固

- **实施方案**：
  1. **`StrictWriteRemote` 显式装饰器类**：替换 `src/sync/epoch-cutover.ts` 中的 `Proxy`，显式实现 `RemoteStore` 全部方法；对 `put`、`appendObject`、`delete`、`deleteMany` 统一前置 `assertStrictVersioningDisabled(inner)`，任何未显式声明放行的未来写方法默认 fail-closed。
  2. **`S3Store` 三车道分离**（`src/remote/s3-store.ts`）：
     - `control` 车道（并发 8）：专供 `list`、`head`、`probeBucketVersioning` 与控制面元数据对象（`vault*`/`key-wrap*`/`admission*`/`heads*`/`snapshots*`/`root.json`）；
     - `data` 车道（并发 12）：专供非 chunk 正文小对象 `get`/`put`；
     - `chunks` 车道（保持移动 2 / 桌面 4）：专供 4 MiB 大文件分片。
  3. **OSS 冻结 commit 429/503 有界重试**：
     - `PutOptions` 新增可选 `retryHint?: "frozen-idempotent"`（默认不开启）；
     - 仅 `src/sync/outbox.ts` 上传**已冻结字节且按 `(deviceId, seq)` 幂等同字节重放**的 commit 对象时显式传入，`requestRetryPolicy` 允许对其 `429 / 503` 做有界指数退避重试（≤ 3 次，尊重 `Retry-After`），普通 OSS 写入仍走 `unsafe-write`。
- **测试要求**：`StrictWriteRemote.deleteMany` 在版控非 `disabled` 时必定拒绝；`data` 车道占满时 `control` 车道零排队；`frozen-idempotent` 仅对 `429/503` 有界重试而普通 OSS 写不盲重试。

### 2.6 E1 Secret Key 安全找回与扫码回填

- **痛点**：第 1 纪元用户丢失初始恢复卡后，本机已安全存有 SK（`state.getV2SecretKey`），但导出恢复卡按钮受限于 `isEpochMulti()`（第 2+ 纪元），配对二维码也不含 SK，导致新设备只能手敲 33 位 SK。
- **实施方案**：
  1. 已解锁 2SKD 仓库设置新增入口：**「查看 / 扫码传输本机 Secret Key」**（E1 与 E2+ 通用）。
  2. **强前置认证**：必须重新输入当前同步口令并通过 `verifyRunningPassword` 验证后方可展示。
  3. 弹窗提供（关闭自动清空敏感 DOM）：
     - 当前纪元 `Secret Key` 展示与一键复制、`vaultId`/`genesisSha256`（折叠展示）；
     - **一键生成加密传输二维码**：复用 `src/ui/qr-pairing.ts`（PBKDF2-600k + AES-GCM + SVG 渲染），由用户设定临时 6 位口令或复用本仓库同步口令加密，另一台设备在解锁页通过应用内摄像头/相册选图/粘贴直接填入；
     - 解锁页与加入页新增**「从恢复卡文件（JSON/文本）回填 Secret Key」**按钮。
  4. **诚实边界**：明确注明「本机仅保存 Secret Key，不含 Recovery Key」，**绝不伪造原完整恢复卡**。
- **测试要求**：错误口令拒绝、正确口令导出、E1/E2+ 二维码加解密往返与恢复卡 JSON/纯文本回填解析单测。

### 2.7 诚实文案、命令正名与社区审核清理

- **实施方案**：
  1. `src/ui/recovery-card-modal.ts`：修正过时提示“需新建仓库迁移才能彻底撤销”→ 改为准确说明已支持「安全与密钥纪元」撤销切新纪元并手动清扫退役旧纪元（同时诚实保留“已外拷明文副本无法收回”边界）。
  2. `src/main.ts`：将命令 `全量校验快照` 改名为「**立即对齐并生成/校验快照**」，如实反映其 `applyBatch` 推送本地变更与写入快照的副作用。
  3. `src/ui/epoch-security-modal.ts`（第 79、137、668 行）：清理全仓库仅存的 3 处 `attr: { style }`，迁入 `styles.css` 类名，确保全局零内联样式违规。
  4. 同步更新 `README.md`、[docs/todo.md](todo.md) 与 [docs/feature-backlog.md](feature-backlog.md)：标清 `#04/#05/#17/#19/#21/#24/#25/#34/#35(前置)` 已交付状态，移除 v1 过时描述（口令丢失不可恢复、导出留半文件等），将本文作为现行路线图索引。

---

## 3. 第二阶段（Phase 2）：极致用户体验与零账单上手

> **优先级**：P1（高频日常体验跃升 + 个人长期使用成本最优）  
> **预计工作量**：5–7 天（拆为 Batch 2A / 2B 两个独立提交）

### 3.1 零困惑首启引导 + 成本导向云存储预设

- **实施方案**：
  1. **云存储一键预设模板**（按个人综合成本与无感程度排序，一键填充 Endpoint 模板、Region、ForcePathStyle 与成本提示）：
     - **Cloudflare R2（个人首选 · 零流量费）**：10 GB 免费存储 + **0 流出流量费** + 原生 `If-Match`（无需 OSS 追加日志，个人日常月账单通常 ¥0）。
     - **Backblaze B2**：10 GB 免费 + 极低存储费 + 标准 S3 兼容。
     - **阿里云 OSS（国内直连快）**：醒目标注“按公网流出流量与请求次数计费，且**必须关闭桶版本控制**（开启即自动进入只读保护）”。
     - **腾讯云 COS / MinIO 自建 / 坚果云 WebDAV（明确标注只读或兼容边界）**。
  2. **解锁前只读自动分流**：
     - 点击「连接并继续」时先执行只读 `diagnoseTarget(remote)`（严格零写入）：
       - 空前缀 → 明确提示「检测到空存储空间，将**新建端到端加密仓库**（设置同步口令并离线保存恢复卡）」；
       - 已有 `vault-v2.json` → 明确提示「检测到已有加密仓库，请输入**同步口令 + Secret Key**（支持扫码或恢复卡文件回填）接入本设备」；
       - 存在 v1 或无关文件 → 给出明确人话引导或升级入口。
     - 未配置远端时连接卡片默认展开；配置完成且已解锁后自动收起为一行摘要。
  3. **人话优先、术语下沉**：主界面统一使用自然中文（如“恢复密钥 / 仓库指纹 / 尚未完成加入对账”），`2SKD`、`genesisSha256`、`epochReadyForSync`、`admission` 等原始技术字段收进「技术详情」折叠区。

### 3.2 诚实状态栏 + 统一待办直达（`SyncStatusPresenter`）

- **实施方案**：
  1. 抽出纯函数 `src/ui/sync-status-presenter.ts`（零 DOM 依赖，全分支单测覆盖）：
     - 待处理冲突或 `held` 保全 → `⚠ N 个冲突`（点击直达并展开冲突收件箱）
     - 有跳过文件（超体积/范围跳过）且无待同步 → `✓ 已同步 · 跳过 N`（点击直达并自动展开「已跳过」区）
     - 有未下载云端附件且无待同步/跳过 → `✓ 已同步 · 仅云端 N`（点击直达并自动展开「附件空间」区）
     - 完全一致 → `✓ 已同步`
  2. 修正 `src/ui/status-modal.ts`：
     - 「冲突收件箱（N）」**仅计入**真正需要裁决的 `conflictItems + retainedGroups(held)`；
     - 「历史对账纯材料归档（M）」拆分为独立次级折叠区（灰标提示“不阻断同步，可随时查看导出或清理”）。

### 3.3 截断透明化 + 非阻断出站防呆提醒

- **实施方案**：
  1. **列表分页与扫描进度**：
     - 附件列表（现硬截 50 条）、单文件历史（现硬截 200 条，复用 `pathHistory` 已有 `offset/limit`）、云端回收站（现硬截 200 条）统一展示 `已显示前 N / 共 M 条` + **「加载更多」** 按钮；回收站打开扫描时展示进度提示与取消按钮。
  2. **非阻断出站提醒**：
     - 文件因超体积上限跳过、或单次新增超大文件（默认 > 20 MB，可配置）即将上传时，弹出**可点击的非阻断 Notice**（附「加入忽略」/「调整上限」快捷入口），绝不弹阻断后台同步的模态框。

### 3.4 移动端可控省流策略（按需附件保持默认关闭）

- **明确原则**：遵循用户决策，**移动端大附件按需下载保持默认关闭**（不擅自改变默认全量同步行为），仅提供清晰可选开关与省流工具：
  1. 在移动端设置与状态面板提供一键可选**「省流模式」**开关（默认关闭）：
     - 支持 `navigator.connection?.type` / `saveData` 特性检测，用户勾选「仅在蜂窝/省流网络自动开启」后在 Android 自动生效；
     - 同时兼容 iOS（无 `navigator.connection`），支持手动一键开启/关闭「省流模式」，开启后延后非 pin 大附件自动下载，正文点击链接仍可按需拉取打开。
  2. 在移动端附件空间面板保留清晰引导（“若想节省手机存储与流量，可在此开启大附件按需下载或释放本地副本”）。

### 3.5 活跃笔记推/拉双侧优先 + 定时勿扰暂停

- **实施方案**：
  1. **当前活跃笔记双侧插队**：
     - 监听 Obsidian `active-leaf-change` / `file-open`，自动调用 `cycle.prioritize(activePath)`（push 侧排最前）；
     - 同时在 `engine.ts` / `pull-writes.ts` 待下载与物化队列中将 `activePath` 提至队首（严格遵守 IME 与输入冷却保护）。
  2. **移动端回前台轻量对齐反馈**：切回前台时状态条展示「正在与云端对齐…」，结束后简短提示“已是最新”或“已更新 N 篇笔记”。
  3. **定时勿扰暂停**：现有「暂停同步」旁增加快捷选项（**暂停 30 分钟 / 2 小时 / 手动恢复**），状态栏显示倒计时（如 `⏸ 已暂停（剩 24m）`）；到期恢复前确认无正在进行的手动冲突解决或 epoch 事务后自动恢复。

### 3.6 轻量化本月同步开销统计（让“最低成本”看得见）

- **实施方案**：
  - 零远端开销、零新增 IDB 表：在内存累加并节流持久化（如每 5 分钟或会话结束写入 `meta.syncCostStats`，按自然月 `YYYY-MM` 滚动归零），统计：
    - 当月请求总数（读 / 写 / 控制面 `304` 命中次数）
    - 当月上传 / 下载加密流量（MB）
  - 在状态面板「技术详情 / 同步开销」折叠区一行展示，并提示 OSS/R2 粗略计费对照，让用户对云账单心中有数，也能直接验证降本优化效果。

---

## 4. 第三阶段（Phase 3）：进阶专业能力与结构收尾

> **优先级**：P2（前两阶段稳态后按需立项，每项独立可交付）  
> **预计工作量**：每子项 2–4 天

### 4.1 编辑器顶部 CM6 冲突提示条 + Hunk 级冲突勾选合并

- **顶部提示条**：CM6 扩展在当前冲突/held 笔记顶部展示只读提示条（「此笔记存在云端冲突版本 · [打开对比解决]」），绝不向正文插入任何冲突标记。
- **Hunk 级合并**：基于已有 `src/core/patience-diff.ts` / `diff3` 拆块，逐块选择「当前 / 另一版 / 两者」，生成最终文本后继续走现有 `resolveConflict(..., "custom")` 与全部保全守卫；补齐窄屏移动端 `.wugan-conflict-*` 样式。

### 4.2 真正的「云端完整性只读体检」

- 严格**零远端写入**：并发 `HEAD` 核验当前文件索引与快照引用的 `blob`、`ChunkManifest` 与分片（提供「快速抽检」与「全量体检」两档，避免大库误耗请求配额），列出缺块受影响笔记。缺块自愈作为后续独立可选项，严格遵守写门禁与确定性 `fileSeed`。

### 4.3 主动只读镜像（Pull-Only）+ 空闲自动锁定

- **Pull-Only**：默认关闭；开启后在底层套显式只读 `RemoteStore` 装饰器从根源阻断所有 `put/append/delete`，并通过 `SessionWritePolicy` 派生只读态；状态栏诚实显示「只读 · 本地未上传 N 条」。
- **空闲自动锁定**：可选超时（15 / 30 / 60 分钟，默认关闭），仅在无活跃编辑且无在途同步任务时调用 `lock()` 清理内存子密钥。

### 4.4 架构健康与 `docs/todo.md` 遗留收尾

- **斩断反向与环依赖**：将 `src/local/vault-adapter.ts` 与 `src/local/state-store.ts` 引用的纯类型/常量下沉至 `src/core/`；解开 `epoch-join-guard.ts` 与 `vault-v2.ts` 动态循环 `import`，并在 `scripts/` 加静态依赖边界检查防回流。
- **Controller 按需 Strangler**：按需要仅抽出 `SettingsCommitCoordinator` 与 Epoch 协调器，不动稳定路径。
- **遗留小项收尾**：
  - 排查并修复 [docs/todo.md](todo.md) 记录的 `visual-e2e` 手机模拟 `07-mobile.png` 超时；
  - 核对只读 GC 预览（`gc-manager.ts` / `gc-sweep.ts`）中硬编码前缀在 E2+ 下的统计口径（仍严格保持只读预览）；
  - 连接诊断弹窗补充 IAM / RAM 最小权限策略 JSON 一键复制生成器；
  - 活动日志增加按路径/级别筛选（保持 100 条上限不膨胀 `meta` 表）。

---

## 5. 明确不做清单（永久或本周期拒绝项）

| #   | 拒绝项                                                                          | 理由                                                                                                          |
| --- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1   | 跳过或弱化 `PreSweepRecheck`                                                    | 违反 `AGENTS.md` 与 `docs/design.md` §16.7 不可逆删除红线，永久不做                                           |
| 2   | 常规自动后台云端清扫 / 删除未激活候选前缀                                       | 违背数据安全红线，永久不做                                                                                    |
| 3   | `obsidian://` deep link 扫码配对 URI                                            | 应用内摄像头扫码 + 相册选图 + 粘贴导入已完备；URI 有 iOS 长度限制、二维码密度退化与双机兼容维护成本，ROI 过低 |
| 4   | `.canvas` 专用三方合并                                                          | 受众极窄，白板坐标/群组/连线合并极易视觉错乱                                                                  |
| 5   | 通用 `.obsidian/*.json` / 任意插件 `data.json` 递归合并                         | 各插件 JSON 语义异构，易产生语法合法但配置损坏的结果                                                          |
| 6   | 整库「时间机器」任意 commit 重放 / 命名里程碑                                   | 现有单文件历史、rename 溯源、回收站、批量熔断已覆盖主流恢复需求；先做列表分页 ROI 更高                        |
| 7   | 白名单目录选择性订阅（`#16`）                                                   | 跨白名单边界移动/重命名极易触发误删本地或云端歧义                                                             |
| 8   | 插件内（尤其移动端）整库明文一键导出                                            | 移动端 WebView 全库解密易 OOM 且易触发二次同步；继续维护原子落盘独立 CLI `dist/export.mjs`                    |
| 9   | 零解密跨云热备（`#10`）                                                         | OSS AppendObject 分代日志、key-wrap/admission 绑定与 epoch 证明无法简单跨桶复制热备                           |
| 10  | 图片压缩改写（`#18`）、消费级网盘原生接入（`#30`）、CRDT、公网临时分享（`#22`） | 破坏无损信任、触碰 OAuth/条件写红线或过度扩张安全暴露面                                                       |
| 11  | 双 Pull 落盘全量重写、`blame` 升 IDB v5、`packFile` 未 profile 先改             | 破坏稳定路径或缺乏根因证据，ROI 极差                                                                          |

---

## 6. 成本与体验量化对比

| 维度                            | 改造前现状                                                                                       | 按本方案落地后                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| **OSS / S3 跨纪元写同步流量费** | 每次写 2 遍全量拉 `vault-v2`、`key-wrap-v2` 与全部历史源纪元 `admission.ndjson`（单次可达数 MB） | 单写域 `WritePreflight` + 不可变历史证明缓存 + `key-wrap-v2` `304/Range` → **稳态控制面下行流量趋近 `0 B`（降幅 >95%）** |
| **桌面高频切窗空轮询**          | 每次 Alt+Tab 切回立即发远端探测                                                                  | 无本地变更时 10s 冷却 → **砍掉 70%+ 无效空跑请求**，有变更仍 0 延迟                                                      |
| **个人日常月云存储账单**        | 新手常盲选 OSS 且踩版本控制/公网流出计费坑                                                       | 预设首推 Cloudflare R2（10GB 免费 + 0 流出费），OSS 明确提示计费与关版控 → **90% 个人用户月账单 ¥0**                     |
| **移动端耗电与 Flash 写入**     | 每次读 `textBaseCache`/`blameHist` 都写 IDB；每次写 `blameStaged` 全前缀扫描                     | IDB 读路径零写、写路径计数器裁剪 + 可选省流模式（按需附件默认关闭不打扰）→ **显著降耗电发热**                            |
| **多设备接入与丢钥风险**        | E1 丢恢复卡只能手敲 33 位 SK；新建/加入共用界面靠猜；重置索引把 E2+ 会话弄崩且生幽灵设备         | E1 二次口令验证即可扫码传 SK；首启只读探测自动分流；重置索引完整重建会话并保留 `deviceId`                                |
| **日常同步信任感**              | 跳过/仅云端仍显示 `✓ 已同步`；归档算进冲突数吓唬人；`verify` 暗中推写远端                        | 诚实状态栏直达待办；归档独立折叠；命令正名；活跃笔记推拉双侧优先；本月开销透明可见                                       |

---

## 7. 分批交付顺序与验收门禁

### 7.1 推荐提交拆包（隔离并发会话未提交改动，每批独立可验）

1. **Batch 1A（安全止血）**：`SessionWritePolicy`（P0-A）+ `META_REGISTRY` 与 `resetLocalIndex` 完整会话重建（P0-B）+ `StrictWriteRemote` 显式装饰器 + 探针回归测试。
2. **Batch 1B（降本引擎）**：`WritePreflight` 去重 + 不可变历史 `epoch-rotate` 绑定证明缓存 + `key-wrap-v2.ndjson` 304/Range + `Scheduler` 桌面切焦冷却 + IDB 读/写放大节流 + 租约写前复核 + S3 三车道 & OSS 冻结 commit `retryHint` + `docs/design.md` §15.7/§16.2 同步 + `invariants-budget` 预算断言。
3. **Batch 1C（信任与密钥找回）**：E1 Secret Key 二次口令认证查看/扫码回填 + 恢复卡/README/todo/backlog 文案纠偏 + `verify` 改名 + `epoch-security-modal` 3 处 style 清理。
4. **Batch 2A（零门槛与诚实体验）**：首启只读探测自动分流 + 云预设（R2 首推）+ `SyncStatusPresenter` 诚实状态栏 + `StatusModal` 归档计数拆分 + 列表分页与非阻断大文件提醒 + 本月同步开销轻量统计。
5. **Batch 2B（可控省流与无感效率）**：移动端省流模式开关（按需附件保持默认关闭）+ 活跃笔记推/拉双侧优先 + 回前台轻量对齐提示 + 定时勿扰暂停。
6. **Batch 3（按需进阶）**：CM6 冲突提示条 + Hunk 合并 → 只读云端体检 → 主动 Pull-Only / 空闲锁 → 依赖边界静态守卫与遗留收尾。

### 7.2 必过门禁清单

- **每批通用门禁**：`pnpm typecheck && pnpm check && pnpm check:tests && pnpm test && pnpm build`
- **网络/协议改动追加**（Batch 1A / 1B）：`pnpm test:e2e:http` + `tests/perf/invariants-budget.test.ts` 请求数与字节预算零退化。
- **核心弹窗/首启改动追加**（Batch 1C / 2A）：`pnpm test:e2e:obsidian`（验证预置 v2 只读拉取、拒写与 UI 渲染零报错）。
- **移动端真机验收清单**（Phase 2 收尾前，iOS + Android）：
  - E1 Secret Key 加密二维码双机实扫与恢复卡回填；
  - 默认配置保持全量无感同步，手动开启「省流模式」后大附件延后下载、正文点击按需下载打开；
  - 切后台租约过期再回前台的轻量对齐与零过期落盘。
