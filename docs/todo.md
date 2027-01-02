# 无感同步（wugan-sync）待办清单

> 整理日期：2027-01-02  
> 对应分支：`main`（v0.5 路线图见 [roadmap-v0.5.md](roadmap-v0.5.md)）  
> 相关文档：[v0.5 路线图](roadmap-v0.5.md) · [功能规划总表](feature-backlog.md) · [设计文档](design.md) · [E2E 验收](e2e.md)

本文记录 `fix/audit-findings` 分支完成源码审计修复与跨端加密二维码配对后，仍待完成、合入或验收的全部事项。

---

## 一、本分支已完成（备查）

- **审计修复**：纪元命名空间历史列表（`src/sync/history.ts`）、结构化文本禁止拼接冲突（`src/sync/conflicts.ts`、`src/ui/conflict-modal.ts`）、离线导出工具增强与原子落盘（`tools/export.ts`、`tools/export-cli.mjs`）、`Scheduler.now()` 重放等待、`snapshot-manager` 缓存复用、`StateStore` `rowsByFoldPath` 索引、`apply.ts` 消除线性扫描、出站首传哈希复用、`vault-adapter.ts` `toArrayBuffer` 零拷贝、WebDAV 并发车道拆分（桌面 4 / 移动 2，小文件 16）。
- **可支持性与诊断**：零遥测有界匿名诊断日志（`src/core/diagnostics.ts`，复用 `meta` 表保持 5 张 IDB 表；含 `summary` 健康聚合、纯文本脱敏摘要与导出前泄漏自检）、可视化「匿名诊断与只读预检」弹窗（`src/ui/diagnostic-report-modal.ts`，支持复制 JSON/文字摘要、桌面下载/移动分享、重新只读预检与二次确认清空）以及非抛出深度只读预检 `diagnoseTarget()`（保留部分能力结果、错误响应 `Date` 时钟偏差、OSS `probeBucketVersioning` 403 区分与修复建议，严格零远端写入/删除）。
- **跨端加密二维码配对**：桌面端与手机端均支持「生成配对二维码」与「扫码导入配对」（`src/ui/qr-pairing.ts`、`src/ui/qr-pairing-modal.ts`、`src/ui/settings.ts`），复用 `config-transfer.ts` 的 PBKDF2-SHA256（600k）+ AES-GCM 加密，支持摄像头实时扫码、选择图片/系统拍照、粘贴配对文本三种方式，关闭弹窗时自动释放摄像头轨；不含同步口令、2SKD Secret Key、`deviceId` 与本地子密钥。
- **回归测试补强**：`tests/audit-fixes.test.ts`（后续已归并入 `history`/`conflict`/`export`/`scheduler`/`snapshot`/`cycle`/`webdav-store.test.ts`）、`tests/supportability.test.ts`、`tests/fault-injection.test.ts`（覆盖分片中断/清单 PUT 失败/本地变更恢复、`apply` 写盘/删除/重命名/部分批次中断、WebDAV 408/429/401/403/412/502/503/畸形 XML/缺 `href`）、`tests/diagnostic-report-modal.test.ts`、`tests/conflict-modal.test.ts`、`tests/audit-gaps.test.ts`（已归并入 `scheduler`/`e2e-http.test.ts`）、`tests/qr-pairing.test.ts`。

---

## 二、高优先级：合入与代码收尾

### 1. Rebase 到主分支最新提交并合入

- 主工作树当前已前进至 `3715171`（`fix(epoch): close dot round-8 materialization, recovery, and root-format gaps`）。
- 已知重叠文件：
  - `src/ui/controller.ts`（`3715171` 改动 +5 行）
  - `src/ui/settings.ts`（`3715171` 改动 +14 行；本分支改动集中在「配置迁移」按钮与 `exportDiagnostics`）
- 合入前执行步骤：
  1. 在 `fix/audit-findings` 上 rebase 到 `3715171` 并解决上述两处 UI 合并。
  2. 重新跑通 `pnpm typecheck && pnpm check && pnpm build && pnpm build:export && pnpm test`。
  3. 确认主工作树测试与真实桌面验收无回归后合入。

### 2. 核查 GC 模块硬编码路径前缀

当前以下位置仍硬编码 `wugan/commits/`、`wugan/heads/`、`wugan/blobs/` 前缀（本分支未改动，避免与纪元清理状态机耦合）：

- `src/sync/gc-manager.ts:29`：`const commitsRoot = "wugan/commits/";`
- `src/sync/gc-manager.ts:253,276,284,302`：`wugan/blobs/`
- `src/sync/gc-sweep.ts:20,114`：`wugan/blobs/`
- `src/sync/gc-sweep.ts:192`：`["wugan/commits/", "wugan/blobs/"]`
- `src/sync/gc-sweep.ts:206`：`["wugan/heads/", "wugan/commits/", "wugan/blobs/"]`

> 注意：正式版云端清理仍只开放存储分析与只读预览，任何前缀调整都必须严格遵循 `AGENTS.md` 与 `docs/design.md` 的纪元安全边界，不得开放未激活候选前缀或常规自动删除。

### 3. 用户文档与 README 同步

- 更新 `README.md` 与使用说明：
  - 跨端加密二维码配对流程（桌面↔手机、手机↔手机、桌面↔桌面，以及 2SKD 仓库仍需输入同步口令与 Secret Key 的说明）。
  - 匿名诊断与只读预检弹窗及脱敏报告导出说明。
  - `dist/export.mjs` 新增参数（`--verify-only`、`--include-config`、`--config-dir`）与原子导出说明。
  - 补齐 `docs/feature-backlog.md` 中 `#04` 与 `#24` 的实现状态。

---

## 三、待实机验收与性能基准

### 1. iOS / Android 实机验收（对应审计报告 §5.2.5）

- [x] **Android 真机**（realme `RMX5200` / Android `17` / WebView `144` / Obsidian `1.16.2`）：后台 `11.9 s` 回前台与 `am force-stop` 冷重启均正常恢复（详见 [`docs/perf-baseline-0.4.4.md`](perf-baseline-0.4.4.md) §12）。_（iOS 真机待补测）_
- [ ] Wi-Fi ↔ 蜂窝网络切换与断网重连下的自动恢复与幂等性。
- [x] **Android 真机** 12 MiB 加密分片上传/下载（`c2` 堆增量 `0 MB`，上传 `4.92 MiB/s`、下载 `2.39 MiB/s`；对照 `c4` 上传 `6.26 MiB/s`、下载 `4.88 MiB/s`，暂保留默认 `2`）。_（iOS 真机 OOM 峰值待补测）_
- [x] **Android 真机** IndexedDB 持久化与多 Vault 隔离（`ms`/`valley` 与临时库均为精确 5 表，`data.json` 键名审计零 `deviceId` / S3 密钥 / 子密钥）。
- [ ] 移动端「生成配对二维码」在深色/浅色主题下的清晰度与另一台设备实扫成功率（需实体双机摄像头）。
- [ ] 移动端「扫码导入配对」在系统相机权限拒绝时的降级体验（相册选图 / 系统拍照 / 粘贴文本）。
- [ ] 移动端 `obs://` / 分享导出配置兼容性与切前台对齐耗时（目标 < 1 秒）。
- [x] 使用真实 OSS 桶完成一次离线 `dist/export.mjs` 完整恢复演练（含 `--verify-only` 与 `--include-config`，v2 `oss-append-log` 仓库，逐字节一致并已清理临时前缀）。

### 2. 性能与资源基准（对应审计报告 §3.6、§3.7）

- [x] **M1 方案刷新与基线建立**（`d252161`）：已刷新 [`docs/perf-benchmark-plan.md`](perf-benchmark-plan.md) 至 `0.4.4`，落地 Tier 0 零墙钟测试 [`tests/perf/invariants-budget.test.ts`](../tests/perf/invariants-budget.test.ts)、`pnpm bench:m1` 微基准与基线报告 [`docs/perf-baseline-0.4.4.md`](perf-baseline-0.4.4.md)。
- [x] **万级文件库基准（M2 代码已完成 / Tier 2 Electron 已实测）**：
  - M1 Node/`fake-indexeddb` 实测 `StateStore.open()` 线性健康（`α = 0.950`，10k 中位 `35.7 ms`），但 `rowsByFoldPath` 单例 `Set` 占比达 96.7%–99.9%（10k 分配 9,987 个 `Set`、仅 13 个真碰撞，留存 `~162 B/row`）→ **M2 已改为 `Map<string, string | Set<string>>`**，碰撞升/降格与删空清理回归通过。
  - Tier 2 隔离真实 Obsidian Electron（`1.16.2` / Chromium `156`）实测：10,070 行 + 17.5 MiB 旁键库 `open()` 中位 **`47.4 ms`**（**0** 个 >=50 ms 长任务，`conflictBytesHits=0`，`retainedBytesHits=0`）；10 文件提交中位 **`4.5 ms`**（0 长任务）；`report.commits > 0` 时二次 `disk.list()` 调数 `1 → 2`、内存 `CycleDisk` 占比 `0.6%–0.7%`。iOS/Android 真机仍待实机验收。
- [x] **内联二进制冲突体积（M3 方案 A1 已落地）**：
  - 决策记录：[`docs/adr-m3-inline-conflicts.md`](adr-m3-inline-conflicts.md)（保持 5 张 IDB 表、零 Vault 污染、零云端上传）。
  - 已落地 `conflict:<id>` 轻量元数据分键 + `conflict-bytes:<id>:<role>` 原始 `Uint8Array` 旁键 + 按需懒读 + 同事务防孤儿清理 + `open()` 一次性原子迁移（损坏项 fail-safe 保留旧键）。
  - 同 seed 基准：`mutate_1_conflict.k500` 从 `3,076,923 B`（`751.20×`）降至 **`4,803 B`（`1.17×`，-99.84%）**，耗时从 `3.619 ms` 降至 **`0.405 ms`（8.9×）**；4 MiB 冲突直写跳过 `encodeBytesBase64` 并消除 +33% 膨胀。
  - Phase 2 已落地（`retained:<id>` + `retained-bytes:<id>:<inline|copy>` + `contentDigest` 兼容 + `resetSyncIndex()` 保留 + `RetainedMaterialModal` 按需懒读）：`mutate_1_retained.k500` 受影响记录数 **1**、写入 **`4,398 B (1.07×)`**、`open()` 零加载旁键字节；Tier 2 隔离真实 Obsidian 实测 24 MiB 冲突库 `open()` 堆增量 **`0 B`**，4 MiB 懒读中位 **`8.5 ms`（0 长任务）**，对比旧版同步 base64 编码 **`67.1 ms`（1 个 `76 ms` 长任务）**。
- [x] **WebDAV 往返开销（M2 已落地）**：
  - 已实现独立 `listLane` 有界并发 `PROPFIND`（桌面 4 / 移动 2，保留 `Depth: 1`、首错取消与收敛）、修复 `maxKeys` 字典序排序缺陷、新增会话级 `knownDirs` `MKCOL` 缓存与失效回退。同 seed 基准下列表提速 **3.12×–3.94×**，冷启动冗余 `MKCOL:405` 从 **28 降至 1（-96.4%）**。
  - `put` 后置 `HEAD` 继续保留（热目录占总请求 50%），未经服务商等价校验不默认裁剪。
- [x] **`assertPublishingBeforeNewWrite` 与 OSS 路径（已完成真实桶验证与条件 `getRange` 优化）**：
  - 官方 `WebDavStore` 不支持写路径 admission（仅 OSS 激活增量可达），不给只读 WebDAV 补写能力，WebDAV 304 维持不做。
  - **真实 OSS 黑盒已确认**：无 `If-None-Match` 时精确/超界 EOF `Range: bytes=<size>-` 返回 **`200 OK` 全量对象**（每次无增长读取均全量下载 + 全量 HMAC 验签，1,000 行中位 `87.3 ms`）；携带强 `If-None-Match` 时未变化返回 **`304 Not Modified`（`0 B` + 强 `ETag` + `x-oss-next-append-position`）**，追加后返回 **`206` 仅含增量尾字节**，删除重建/覆盖均更换 ETag 返回 `200`。
  - 已在 `S3Store.getRange` / `FakeRemoteStore.getRange` / `readAdmission` / `readHeadLog` 合入强 ETag 条件读（保留实时探测，零下载零复验；弱/错位 ETag 与错位 `nextAppendPosition` 一律 fail-closed），并均已通过真实 `S3Store` → 真实 OSS 烟测（`304` / `0 B`）。
  - 核查确认 `bootstrapEpoch1Admission` 的 `2× bucketVersioning` 与 `2× scanInitialHeadAdmits` 均为一次性迁移的锁前/锁后安全屏障，不予合并裁剪。
  - **Android `17` / Obsidian `1.16.2` / WebView `144.0.7559.132` 实测确认**：缺失对象的 `HEAD 404` 仍 100% 触发 `Stream closed`（`2.2 s` vs `lookupViaList` `90 ms`），移动端维持 `ListObjectsV2` 绕过；同期发现并修复 Android `requestUrl` 对 `DELETE` 注入 `application/x-www-form-urlencoded` 导致的 OSS V4 `403 SignatureDoesNotMatch`（`src/remote/s3-store.ts` 对 OSS `DELETE` 显式携带 `content-type: application/octet-stream`）。
  - 桌面 `32 MiB` 并发对比实测 `c4` 最优（上传 `8.71 MiB/s`、下载 `4.97 MiB/s` vs `c6`/`c8` 下降），维持桌面分片并发 `4`。
- [x] **大文件与主线程管线优化（`70bb452`）**：
  - `unpackFile()` 改为滑动窗口并发下载，`RemoteStore.get(..., { chunk: true })` 与上传共享 `chunks` 车道（桌面 `4` / 移动 `2`）。
  - 内联保留载荷路径改为直接传递原始 `Uint8Array`（移除 `apply.ts` / `pull-writes.ts` / `status-modal.ts` 中的冗余 `encodeBytesBase64`）。
  - 断点续传通过 `skipChunks` 跳过已上传分片重加密与重传（`src/crypto/blob.ts` + `src/sync/outbox.ts`）。
  - `engine.recover()` 复用 `precheckHeadRollbacks()` 的 `listHeadRefs` 结果（`!rotated` 且无 `salvage` 时减少 1 次冗余远端列举）。
  - `src/crypto/keys.ts` 的 `base64()` 改为 `0x8000` 分块编码，避免大载荷栈溢出。

---

## 四、延后项与后续路线图（独立立项）

以下事项涉及较大协议/架构扩展或独立 UX 迭代，建议单独开分支推进（编号对应 `docs/feature-backlog.md`）：

| 类别       | 事项                                                                                 | 说明                                                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配对体验   | `obsidian://` URI 自动拉起配对（`#27`）                                              | `extractPairingText()` 已预留解析 `obsidian://wugan-sync?pair=...`；后续在 `controller.ts` 注册 `registerObsidianProtocolHandler` 即可实现系统相机直扫拉起导入弹窗。                                                                    |
| 冲突与合并 | `.canvas` / `.obsidian/*.json` 语义合并（`#11`）                                     | 在现有 YAML Frontmatter 合并基础上放开受控大小的非 `.md` 合并通道，失败自动降级冲突收件箱。                                                                                                                                             |
| 冲突与合并 | 冲突块级（Hunk-by-Hunk）勾选合并（`#12`）                                            | 交互式逐块选择左右版本。                                                                                                                                                                                                                |
| 同步核心   | 任意因果前沿重放（Arbitrary Causal Frontier Replay）                                 | 审计报告中的 L 级独立课题，用于更精细的历史/分叉恢复。                                                                                                                                                                                  |
| 同步核心   | 离线重命名折叠（`#33`）                                                              | 减少离线改名产生的删除+新增抖动。                                                                                                                                                                                                       |
| 移动端     | 大附件按需下载与本地空间释放（`#05`）                                                | 需在 `StateStore` 增加显式 `evicted`/`cloudOnly` 标记防止误判为删除。                                                                                                                                                                   |
| 移动端     | 网络感知与省流策略（`#06`）                                                          | 蜂窝网络延后大附件 / 仅 Wi-Fi 自动同步（兼容 iOS 无 `navigator.connection`）。                                                                                                                                                          |
| 安全与恢复 | 可选 `WUGAN_RECOVERY_CARD` / 紧急恢复码（`#19`）                                     | 与现行 2SKD 恢复卡体系对齐评估。                                                                                                                                                                                                        |
| 安全与恢复 | 空闲自动锁定与高安全启动模式（`#20`）                                                | 长时间无操作后自动清理内存子密钥。                                                                                                                                                                                                      |
| 生态与运维 | 零解密跨云迁移 / 多云密文热备（`#10`）                                               | 跨桶原样复制密文对象。                                                                                                                                                                                                                  |
| 生态与运维 | 国际化 i18n（`#35`）                                                                 | 先收敛 `settings.ts` 文案再引入语言包。                                                                                                                                                                                                 |
| 生态与运维 | 只读镜像设备模式（`#13`）、同步暂停/勿扰（`#17`）、云端体检与图形化离线导出（`#09`） | 按用户需求排期。                                                                                                                                                                                                                        |
| 视觉验收   | 排查 `visual-e2e` 手机模拟超时                                                       | `pnpm test:e2e:visual -- --skip-build` 前 6 张桌面截图通过，切换手机模拟后等待 `.wugan-status-view .wugan-log-change-path`（`mobile recent activity`）连续 2 次超时（`07-mobile.png` 仍为 `2026/12/30` 旧图；`70bb452` 未改动该路径）。 |
