# 测试用例升级与验证提速方案（基线 `4639446` 终稿）

> 状态：**方案已全部落地**（核心提速、L1/L2 拆分、夹具去 v1 化、导出锚点修复、E2E 分步退出码、`§1.5` v1 强制升级门禁与 Phase 4 Batch 1→5 归并均已完成）。
> 基线：`main@4639446`（已合入黑盒反馈 01–06 修复及 11 个测试文件回归补测）。
> 策略对齐：负责人已确立 **v1 不再兼容常规同步，新版本必须显式升级到 v2（2SKD）后才能同步**（见 `docs/testing/blackbox-testing-plan.md` §1.5、`B-03`、`B-04`）。

## 1. 基线事实（`4639446` 实测与核对）

### 1.1 代码与用例规模

- `tests/*.test.ts`：94 个文件、700 个测试声明（`^\s*(test|it)(\.\w+)?\(`；`test.each` 展开后实际执行 **887** 个用例）、47,111 换行（含尾行计法 47,205 行）；`skip/todo` 为 0。
- `dot-review-*.test.ts`：19 个文件、14,556 行、148 个声明；另有 `settings-review-fixes.test.ts`（13T）、`audit-fixes.test.ts`（7T）、`audit-gaps.test.ts`（3T）共 3 个审阅/审计补丁文件。
- 假 DOM 与 Mock 重复：`vi.mock("obsidian"` 见于 23 个文件；`FakeEl` 见于 12 个文件（9 个 `dot-review-*` + `diagnostic-report-modal`、`progress`、`status-view`）；`waitIdle` 见于 4 个 `dot-review-*-ui` 文件。
- 大超时字面量：`120_000/240_000/300_000` 分布在 18 个文件（`dot-review-round14=14`、`round4-softlimit-ui=10`、`pull-plan-cross-epoch=10`、`round4-ui=7`、`round13=6`、`epoch-join=6`、`epoch-cutover=5`、`epoch-sweep=4`、`round3-ui=3`、`round8-ui=3`、`sync-terminal-invariants=3`，其余 7 文件 1–2 处）；另有 12 个文件含 `60_000`。
- v1 调用面与导出锚点：`tests/` 中 37 个文件调用 v1 `createVault()`（23 文件）或 `connect()`（19 文件）；`password-only` 在 `tests/` 仅见于 `tests/settings-review-fixes.test.ts:720`，在 E2E 见于 `scripts/e2e/obsidian-e2e.mjs:1850-1866`；`tools/export.ts:111-112` 仍对 `vault-v2.json` 与 `vault.json` 同时存在一律抛错，与 `docs/design.md:633` 原地升级保留 `vault.json` 锚点冲突。
- 门禁现状：`vitest.config.ts:4` 使用 `include: ["tests/**/*.test.ts"]`，把 `tests/e2e-http.test.ts` 与 `tests/webdav.test.ts` 混入默认 `pnpm test`；`.github/workflows/ci.yml:40-50` 尚未单独调用 `pnpm test:e2e:http`。

### 1.2 `4639446` 默认 `vitest run` 完整实测基线

- **实测环境**：Windows、14 逻辑核、干净导出的 `4639446`、`node node_modules/vitest/vitest.mjs run`（默认配置）。
- **总结果**：94 个文件全绿，**887 passed / 0 failed**；Vitest 报告 `Duration 386.45s (tests 99%, transform 1%)`（约 6 分 26 秒）。
- **单文件墙钟 Top 8**：

| 文件                                           | 墙钟耗时 | 展开用例数 | 主要特征                                                        |
| :--------------------------------------------- | :------- | :--------- | :-------------------------------------------------------------- |
| `tests/pull-plan-cross-epoch.test.ts`          | **384s** | 33         | 几乎等于全量墙钟；`L798` 第 27 轮合并终态矩阵每格 7–11s CPU     |
| `tests/dot-review-round14.test.ts`             | **323s** | 36         | 14 处大超时，大量多纪元切钥与认证裁决                           |
| `tests/dot-review-round4-softlimit-ui.test.ts` | **300s** | 6          | 仅 6 用例即耗 300s，单用例约 50s                                |
| `tests/dot-review-round8.test.ts`              | **283s** | 23         | 多组 `it.each` 切钥/恢复变体                                    |
| `tests/sync-terminal-invariants.test.ts`       | **279s** | 20         | `L253` `setupE2Pair` + 13 次 `unlockVaultV2` / 6 次 `joinEpoch` |
| `tests/dot-review-round9.test.ts`              | **278s** | 24         | 持久 `held` 与物化未知状态机                                    |
| `tests/dot-review-round3-softlimit.test.ts`    | **243s** | 2          | 仅 2 用例即耗 243s，单用例超 2 分钟                             |
| `tests/epoch-sweep.test.ts`                    | **155s** | 4          | 多轮切钥+清扫全链路                                             |

- **尾部形态**：运行至约 360s 时，14 个 worker 中已有 13 个空转退出，仅剩 1 个 worker 以 94% CPU 串行跑 `tests/pull-plan-cross-epoch.test.ts:798` 合并终态矩阵；全量墙钟 386.45s 已被单个长尾文件直接锁死。

## 2. 慢与尾部拖延的真实根因及复现测量

### 2.1 根因分层（附代码证据）

1. **第一主因：单文件串行长尾 + 每次 `setup` 反复执行真实 600k PBKDF2**
   - `tests/pull-plan-cross-epoch.test.ts:78` 的 `setupE2Pair` 在 `L84` 调 `unlockVaultV2`，后续 `cutoverAndJoinY` 在 `L118`、`L148` 继续重复解锁；`tests/sync-terminal-invariants.test.ts:253` 的 `setupE2Pair`（`L259` 解锁）同理。`L798` 的 `test.each` 矩阵每个格子都完整重跑 `setupE2Pair()`，叠加 `src/sync/epoch-box.ts:171,212` 每次写盒派生两次（写+回读验证），单格耗 7–11s CPU，单文件串行 384s 直接决定全量墙钟。
   - 中段 14 个 fork worker 并发跑多文件时，每个进程默认 4 个 libuv 线程争抢 14 核也会放大单次 PBKDF2 抖动；但**仅限 `maxWorkers` 无法拆开单文件 384s 长尾**，若压低 worker 数反而可能拖慢中段并行，导致总墙钟不降反升。
2. **第二原因：未关闭的 `Scheduler` 定时器/监听与 HTTP keep-alive 拖慢退出**
   - 核实 `src/sync/scheduler.ts:428-438`：`stop()` 同时负责清除 `this.timer` / `this.retryTimer`（`clear()`）、中止 `this.controller`、结束 `replayWaiters` 以及移除 `start()`（`src/sync/scheduler.ts:97-109`）注册在 `document`/`window` 上的全部 `this.cleanup` 监听器。若测试不调 `stop()`，会按场景残留 10s `idle()` 实定时器（`scheduler.ts:264,325`）或跨测试污染全局事件监听。
   - 现存漏停点：`tests/audit-fixes.test.ts:330-403` 创建默认 `background = true` 的 `scheduler` 从未调用 `stop()`（仅 `L398` 停了 `scheduler2`）；`tests/scheduler.test.ts:128-151` 亦缺 `stop()`（因 `background = false` 暂未挂起，仍属清理缺口）。
   - `scripts/e2e/servers.mjs:380-383` 与 `scripts/e2e/servers.mjs:624-627` 的 `close()` 仅调 `server.close(...)` 未调 `server.closeAllConnections?.()`，Node 22 `fetch()`（undici）keep-alive 连接可把每个本地 HTTP 测试的关闭拖延至 `keepAliveTimeout`（默认 5s）。
3. **掩护放大：`waitIdle` 轮询与超大超时**
   - `tests/dot-review-round3-ui.test.ts:262-273`、`round4-softlimit-ui.test.ts:266-277`、`round4-ui.test.ts:270-281`、`round8-ui.test.ts:279-290` 的 `waitIdle(modal, 90000)` 以 25ms+15ms 轮询 `modal.busy`，非死循环，但 90s 上限与 120s–300s 用例超时掩盖了 PBKDF2 慢与真实卡顿。

### 2.2 跨平台复现与进程完整退出测量方法

要求同时记录 **Vitest 报告的 `Duration`** 与 **进程完整退出墙钟**，两者之差直接暴露退出阶段残留句柄/keep-alive 拖延；JSON 报告一律输出到系统临时目录，绝不污染仓库根目录。

- **Windows PowerShell 7**：
```powershell
$out = Join-Path $env:TEMP "wugan-vitest-baseline.json"
Measure-Command {
  node node_modules/vitest/vitest.mjs run --reporter=json --outputFile=$out
}
# A/B 对比 maxWorkers（仅在需要评估并发配置时运行）
$env:UV_THREADPOOL_SIZE = "4"
Measure-Command {
  node node_modules/vitest/vitest.mjs run --maxWorkers=6 --reporter=verbose
}
Remove-Item Env:UV_THREADPOOL_SIZE -ErrorAction SilentlyContinue
```

- **POSIX sh（macOS / Linux）**：
```sh
OUT="${TMPDIR:-/tmp}/wugan-vitest-baseline.json"
time node node_modules/vitest/vitest.mjs run --reporter=json --outputFile="$OUT"
# A/B 对比 maxWorkers
time UV_THREADPOOL_SIZE=4 node node_modules/vitest/vitest.mjs run --maxWorkers=6 --reporter=verbose
```

## 3. 安全提速方案（零生产后门、不降 schema 校验）

### 3.1 为什么否决“底层函数加可选 `kdf?` 参数”

`src/crypto/keys.ts:11`（私有 `kek`）、`src/crypto/two-secret.ts:340`（私有 `deriveKek`）、`src/sync/epoch-box.ts:67`（私有 `deriveBoxKek`）的上层调用链（`buildKeyWrapV2`、`withUnlockedMasterV2`、`writeEpochBox`、`readEpochBox`、`deriveEpochBoxKek`）散布在 `src/sync/vault-v2.ts`、`src/sync/epoch-cutover.ts`、`src/sync/engine-join.ts` 共 25+ 处。仅在底层加 `kdf?` 测试无法传参，全链路透传则侵入过大且易留生产旁路。

### 3.2 四层可落地提速方案

1. **层 A（零 `src/` 改动）：合法 v2 夹具快照克隆 + 消减 `setupE2Pair` 重复解锁**
   - 新增 `tests/helpers/v2-fixture.ts`：
     - **完整 v2 引擎夹具 `createV2VaultSnapshot()`**：每个测试文件在 `beforeAll` 执行 **1 次真实 600k** 的 `prepareVaultV2Draft` + `commitPreparedVaultV2` + `unlockVaultV2`，冻结 `FakeRemoteStore` 对象快照、`StateStore` 初始持久化记录（含 `v2VaultPin`、缓存 `authKey` 等）与完整合法 `VaultSession`（含 `vaultId`/`keys`/`protocolVersion: 2`/`authKey`/`keyVersion`/`epoch`/`epochId`）；每个 `it()` 深克隆远端、IDB 状态与 session 副本独立运行。这样天然满足 `src/sync/engine.ts:1470-1478`（`verifyV2WithCachedKeys`）与 `src/sync/epoch-join-guard.ts:173-188`（`readAdmissionBoundEffectiveV2`）的全部校验，绝不构造残缺假 session。
     - **纯信封密钥夹具 `createEnvelopeKeysOnly()`**：仅调用 `deriveMasterKeys`（`src/crypto/keys.ts:149`）生成 `{ contentKey, metaKey }`，**严格限定用于不进入 `SyncEngine`、不触发准入守卫的纯信封/分片加解密单测**（如 `blob`/`envelope` 编解码测试）。
     - **双端 E2 快照复用**：改造 `tests/pull-plan-cross-epoch.test.ts:78` 与 `tests/sync-terminal-invariants.test.ts:253` 的 `setupE2Pair`，在 `beforeAll` 完成 1 次 E1→E2 切钥与双端建态快照，各矩阵格从 E2 快照克隆起步，直接砍掉 `L84`/`L259` 的逐格重复 600k 解锁。
2. **层 B（极简模块 seam）：仅用于多纪元 E1→E5 切钥与 UI 弹窗状态机**
   - 新增 `src/crypto/pbkdf2.ts`，精确导出两个纯函数（零环境变量、零可选 override、零生产钩子），严格保持各调用方既有 Web Crypto 原语与 `AGENTS.md` 第 4 条非导出子密钥约束：

     ```ts
     import { type Bytes, utf8 } from "./bytes";

     // 供 src/crypto/two-secret.ts:364 与 src/sync/epoch-box.ts:86 使用（调用方继续走 HKDF + importKey(..., false, ["encrypt","decrypt"]) 并 fill(0) 清零）
     export async function pbkdf2Sha256Bits(
       password: string,
       salt: Bytes,
       iterations: number
     ): Promise<Bytes> {
       const base = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveBits"]);
       return new Uint8Array(
         await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, base, 256)
       );
     }

     // 供 src/crypto/keys.ts:20 使用（直接 deriveKey，KEK 原始字节不落 JS 内存，保持 extractable: false 与 ["encrypt","decrypt"]）
     export async function pbkdf2Sha256AesKey(
       password: string,
       salt: Bytes,
       iterations: number
     ): Promise<CryptoKey> {
       const base = await crypto.subtle.importKey("raw", utf8(password), "PBKDF2", false, ["deriveKey"]);
       return crypto.subtle.deriveKey(
         { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
         base,
         { name: "AES-GCM", length: 256 },
         false,
         ["encrypt", "decrypt"]
       );
     }
     ```
   - 保留 `src/core/schema-v2.ts:29`、`src/crypto/two-secret.ts:30-37`、`src/sync/epoch-box.ts:14,19` 的 `>= 600_000` 硬校验不变。
   - **不在 `pbkdf2.ts` seam 覆盖范围内的其他 600k 位置**：`src/ui/config-transfer.ts:8,45-50` 与 `src/ui/qr-pairing.ts:17,124` 保持直调 Web Crypto，不接入 `pbkdf2.ts`（其测试本就属于强制真实 600k 清单）。
   - **测试侧 `vi.mock` 规范与探针断言**：`tests/helpers/fast-kdf.ts` 只导出纯实现函数（`createFastPbkdf2Mock()`，返回对 `password`/`salt`/`iterations` 均敏感的确定性 SHA-256 实现与 `calls` 计数；AES-GCM 分支通过 `crypto.subtle.importKey("raw", bits, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])` 保持不可导出语义），**不在 helper 内部调用 `vi.mock`**。每个选用加速的测试文件在文件顶层显式声明：

     ```ts
     const kdfMock = vi.hoisted(() => ({ calls: 0 }));
     vi.mock("../src/crypto/pbkdf2", async () => {
       const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
       return createFastPbkdf2Mock(kdfMock);
     });
     // 文件末尾或 afterAll 必须加探针断言，防止相对路径/hoist 失效却误以为开了加速：
     afterAll(() => { expect(kdfMock.calls).toBeGreaterThan(0); });
     ```

3. **层 C（长尾拆分、句柄清理与并发 A/B）**
   - **句柄与连接清理**：`scripts/e2e/servers.mjs:380-383,624-627` 在 `server.close` 前调用 `server.closeAllConnections?.()`；补齐 `tests/audit-fixes.test.ts:330-403` 与 `tests/scheduler.test.ts:128-151` 的 `finally { await scheduler.stop(); }`。
   - **单文件长尾拆分（条件触发）**：在层 A + 层 B 落地并复测后，若 `tests/pull-plan-cross-epoch.test.ts`（或任一单文件）仍超过阈值（如 `> 15s`）拖住全量尾部，将其 `test.each` 矩阵按场景拆为 2–3 个文件以恢复文件级并行。
   - **`maxWorkers` 改为 A/B 可调项**：不在 Phase 1 写死 `maxWorkers: 4`。在层 A/B 落地后用 §2.2 命令对比默认、`--maxWorkers=6`、`--maxWorkers=8` 与 `UV_THREADPOOL_SIZE=4` 的墙钟，仅保留实测最优值。
4. **层 D（超时回收）**
   - 提速验收稳定后，将 18 个文件的 `120_000/240_000/300_000` 超时回收到 `15_000`–`30_000`，将 4 个 UI 文件 `waitIdle` 默认超时从 `90_000` 回收到 `5_000`。

### 3.3 强制保留真实 600k（严禁 `vi.mock("../src/crypto/pbkdf2")`）清单

`crypto.test.ts`、`two-secret.test.ts`、`vault-v2.test.ts`、`vault-v2-s3-adapter.test.ts`、`v1-to-v2-upgrade.test.ts`、`change-password.test.ts`、`qr-pairing.test.ts`、`config.test.ts`、`e2e-http.test.ts`、`webdav.test.ts`，以及 `epoch-cutover.test.ts` 保留 1 条真实 600k 端到端切钥冒烟用例（独立文件或独立 describe 验证 `EpochBoxRecord.iterations === 600_000`）。

## 4. v1 强制升级策略下的测试调整（保留 / 改造 / 新增）

| 分类                                       | 涉及文件 / 用例                                                                                                                                                                                                                                                                                                                 | 处理策略                                                                                                                                                                                                                                                                                                                 |
| :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **必须保留（v1 读取、升级、升级前导出）**  | `crypto.test.ts`、`two-secret.test.ts`、`v1-to-v2-upgrade.test.ts`、`oss-vault-meta.test.ts`、`change-password.test.ts`（`unlock` 原语）、`export.test.ts`（v1 只读备份）、`e2e-http.test.ts:325-486`（v1→v2 升级 E2E）                                                                                                         | 完整保留，守护存量 v1 解包、元数据读取、原地无损升级与升级前只读导出                                                                                                                                                                                                                                                     |
| **策略落地时改为断言“拒绝 v1 常规同步”**   | `vault.test.ts`、`controller-v2.test.ts`、`controller-oss.test.ts`、`settings-review-fixes.test.ts:720`（`password-only`）、`dot-review-r2.test.ts`（2 处 `connect`）                                                                                                                                                           | 不直接删除；随 `blackbox-testing-plan.md` §1.5 拦截代码同步改造为：连仅含 `vault.json` 老库时 fail-closed 阻断常规同步并引导升级、取消零远端写，移除 `password-only` 新建分支                                                                                                                                            |
| **借用 v1 作夹具的常规单测（约 25 文件）** | `apply`、`attachments`、`audit-fixes`、`audit-gaps`、`commit-fetch`、`convergence`、`cycle`、`devices`、`epoch-pure`、`fault-injection`、`fold`、`gc`、`hidden`、`history`、`oss-append-adapter`、`oss-migration`、`outbox`、`progress`、`readonly`、`rollback`、`same-target`、`scope`、`snapshot`、`sync`、`vault-list-bound` | 进 `SyncEngine` 的切至 `createV2VaultSnapshot()` 克隆合法 v2 会话与远端；纯信封单测切至 `createEnvelopeKeysOnly()`，彻底脱离 v1 `createVault`/`connect`                                                                                                                                                                  |
| **非升级 HTTP / 桌面 E2E 去 v1 化**        | `e2e-http.test.ts:89-269`（S3 E2E）、`e2e-http.test.ts:271-323` & `webdav.test.ts:71-159`（WebDAV E2E）、`scripts/e2e/obsidian-e2e.mjs:1850-1867`                                                                                                                                                                               | S3 E2E 改测默认 v2 建库+同步+改密+导出；WebDAV 按 `docs/design.md:643,713` 与 `src/ui/controller.ts:2750,2769-2774`（默认 `supportsPutIfMatch !== true`）拆为：①直测 `WebDavStore` 传输原语（`PROPFIND/MKCOL/PUT(If-None-Match/If-Match)/DELETE`）、②预置 v2 库测只读连接/拉取/导出与拒建 v2/拒写密钥、③存量 v1 拦截引导 |
| **新增必补回归**                           | `tests/export.test.ts`、`tests/e2e-http.test.ts`、`tests/controller-v2.test.ts`                                                                                                                                                                                                                                                 | ①修 `tools/export.ts:111-112` 后补“带合法 `migratedFromV1.v1VaultSha256` 锚点可导出 + 非法共存拒导”（`B-04` + `I-06`）；②v1 拦截未确认前远端写 = 0（`B-03`）                                                                                                                                                             |

## 5. 测试瘦身分批计划与逐文件处置表

**原则**：0 个整文件无条件直接删除；887 项实测不变量零丢失；先抽共享 helper，再按 5 个独立可合批次逐批过门禁，严禁一次大爆炸重写。

### 5.1 共享脚手架前置（Batch 0）

- `tests/helpers/obsidian-dom.ts`：统一 12 个含 `FakeEl` 文件与 4 个 `waitIdle` 文件的假 DOM 脚手架（约消除 3,000+ 行重复代码）。
- `tests/helpers/v2-fixture.ts` + `tests/helpers/fast-kdf.ts`：统一合法 v2 快照克隆、纯信封密钥夹具与纯函数快速 KDF 实现。
- `tests/helpers/epoch-harness.ts`：从 `tests/pull-plan-cross-epoch.test.ts:78`（`setupE2Pair`）、`tests/sync-terminal-invariants.test.ts:253`（`setupE2Pair`）与各 `dot-review-*` 抽出共享的 OSS mock、E1→E2 切钥快照与写入计数器。

### 5.2 分批归并顺序（每批独立 PR、独立过门禁）

| 批次        | 源文件（数量/声明数）                                                                                                                             | 目标归并文件                                                                                                   | 必须保留的代表性不变量（含 `4639446` 与黑盒 I 组映射）                                                                                                        |
| :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Batch 1** | `dot-review-r2.test.ts`（40T）、`dot-review-round2-owner.test.ts`（1T）                                                                           | `vault-v2.test.ts`、`controller-v2.test.ts`、`epoch-cutover.test.ts`                                           | OSS 版控 `disabled` 门禁、三种密钥更新写前门禁、密钥日志容量预检、会话完整性、跨 lock owner 交接（`B-01/B-05/B-06/B-08/I-01`）                                |
| **Batch 2** | `dot-review-round2-cutover.test.ts`（10T）、`round2-epoch.test.ts`（6T）、`round3.test.ts`（15T）、`round4.test.ts`（5T）、`round5.test.ts`（3T） | `epoch-cutover.test.ts`、`epoch-join.test.ts`、`epoch-sweep.test.ts`、新建 `epoch-recovery-invariants.test.ts` | C7 只读核验（不净拒写且不自动同步）、C8 门禁、revision+1、fresh 空库免 join、退役清扫白名单与 `PreSweepRecheck`（`I-01/I-02/I-03/I-05`）                      |
| **Batch 3** | `dot-review-round8.test.ts`（6T）、`round9`（5T）、`round10`（5T）、`round11`（4T）、`round12`（5T）、`round13`（6T）、`round14`（19T）           | 新建 `epoch-held-invariants.test.ts`、`epoch-auth-adjudication.test.ts`                                        | 物化未知、持久 `held` 逻辑基线、`retainedUnrecoveredConflicts`、普通入口拒 held、授权前像与并发 tips 收敛、第 16 轮认证裁决（`I-04` 及 `4639446` 终态不变量） |
| **Batch 4** | `dot-review-round3-softlimit.test.ts`（2T）、`round3-ui`（3T）、`round4-softlimit-ui`（4T）、`round4-ui`（7T）、`round8-ui`（2T）                 | 新建 `epoch-wizard-guards.test.ts`（共用 `obsidian-dom.ts`）                                                   | 64 KiB 准入软限保全、strict C7、`lockGeneration` 防复活、UI 归档导出与只读零写（`I-01/I-04/G-02`）                                                            |
| **Batch 5** | `settings-review-fixes.test.ts`（13T）、`audit-fixes.test.ts`（7T）、`audit-gaps.test.ts`（3T）                                                   | `settings.test.ts`、`scheduler.test.ts`、`e2e-http.test.ts` 及 `history/conflict/export/snapshot/webdav/bytes` | `audit-fixes:L316`（task 中调 now + stop）与 `audit-gaps:L59`（now 重入 now）不等价均保留；`audit-gaps:L126` 导出子进程 E2E 并入 `e2e-http.test.ts`           |

### 5.3 其余文件处置总览

- **迁出默认 `pnpm test`**：`tests/e2e-http.test.ts`、`tests/webdav.test.ts`（由 `pnpm test:e2e:http` 专职运行并纳入 CI）。
- **保留骨干（约 70 文件）**：所有领域测试（`crypto`、`two-secret`、`core`、`fold`、`apply`、`conflict`、`convergence`、`cycle`、`outbox`、`state`、`scope`、`hidden`、`snapshot`、`rollback`、`gc`、`s3`、`oss-*`、`vault*`、`epoch-*`、`pull-plan-cross-epoch`、`sync-terminal-invariants`、`bundle`、`release`、`settings` 等）全部保留在 `pnpm test`。

## 6. 门禁、CI、`package.json` 与 `vitest.config.ts` 配套改动

1. **`vitest.config.ts`**：
   - 新增 `exclude: ["tests/e2e-http.test.ts", "tests/webdav.test.ts"]`（默认 `pnpm test` 仅跑 L1）；
   - `maxWorkers` 不在 Phase 1 硬编码，待 Phase 2 完成 A/B 实测后再决定是否写入配置。
2. **`package.json`**：
   - 核实：`tests/e2e-http.test.ts:202-211` 与 `tests/audit-gaps.test.ts:134-142` 当前均在测试内用 `esbuild.build` 临时打包 `tools/export-cli.mjs`，未读取预构建的 `dist/export.mjs`；为直接验证真实发布产物，改用已构建的 `dist/export.mjs`（缺失即报错），脚本更新为：
     - `"test:e2e:http": "pnpm build:export && vitest run --config vitest.e2e.config.ts"`（**新增** `vitest.e2e.config.ts`：用 `mergeConfig` 合并主配置并覆盖 `include: ["tests/e2e-http.test.ts", "tests/webdav.test.ts"]`、`exclude: []`，避免主配置 `exclude` 过滤掉这两个文件）；
     - 新增 `"test:all": "pnpm test && pnpm test:e2e:http"`。
3. **`.github/workflows/ci.yml:40-50`**：
   - 保持 `Test`（`pnpm test`）→ `Build`（`pnpm build`）→ `Build read-only export CLI`（`pnpm build:export`）；
   - 在 `Build read-only export CLI` 之后、`Audit production dependencies` 之前新增步骤：

     ```yaml
     - name: Local HTTP & Export CLI E2E
       run: pnpm test:e2e:http
     ```

4. **`AGENTS.md`**：更新交付门禁——默认 `pnpm typecheck && pnpm check && pnpm test && pnpm build`；改网络层/WebDAV/v1→v2/导出 CLI 追加 `pnpm test:e2e:http`；改建库/核心弹窗追加 `pnpm test:e2e:obsidian`；L4 黑盒永不进入默认 `pnpm test` 或 CI。

## 7. 分阶段实施步骤与验收标准

| 阶段                                 | 动作                                                                                                                                                                                                                                                                             | 验收标准                                                                                                                                                       | 预计耗时               |
| :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------- |
| **Phase 1（止血与句柄清理）**        | 拆分 `e2e-http`/`webdav` 并同步 `package.json`/`ci.yml`/`AGENTS.md`；修 `servers.mjs` `closeAllConnections` 与 `audit-fixes`/`scheduler` `stop()`；改造 `pull-plan-cross-epoch.test.ts:78` 与 `sync-terminal-invariants.test.ts:253` 的 `setupE2Pair` 做 `beforeAll` E2 快照复用 | 进程退出墙钟与 Vitest `Duration` 差值收敛至毫秒级；`pull-plan-cross-epoch.test.ts` 相对 384s 基线显著下降；`pnpm test:all` 与 CI 全绿                          | 0.5–1 天（待实测校准） |
| **Phase 2（PBKDF2 提速与长尾治理）** | 抽 `src/crypto/pbkdf2.ts`（双导出签名）；建 `v2-fixture.ts`、`fast-kdf.ts`；在非 600k 重文件顶层接入 `vi.mock` + hoisted 计数器探针；回收 18 文件大超时与 4 文件 `waitIdle`；若单文件仍超阈值则拆分矩阵文件并做 `maxWorkers` A/B 实测                                            | 相对 386.45s 基线压入秒级（具体目标**待实测校准**）；强制真实 600k 清单零引入 `fast-kdf`；所有开启 `fast-kdf` 文件探针 `calls > 0`；`schema-v2.ts:29` 校验不变 | 1 天（待实测校准）     |
| **Phase 3（随 v1 策略同步）**        | 修 `tools/export.ts:111-112` 锚点兼容并补测；随 §1.5 拦截落地改造 5 个 v1 协议行为测试；25 个夹具单测迁 `createV2VaultSnapshot()` / `createEnvelopeKeysOnly()`；改造 S3/WebDAV HTTP E2E 与 `obsidian-e2e.mjs:1850-1867`                                                          | `B-03`/`B-04`/`I-06` 对应 L1/L2 回归全绿；WebDAV 无 `If-Match` 只读/拒建路径覆盖完整；`pnpm test:e2e` 全绿                                                     | 1–1.5 天（待实测校准） |
| **Phase 4（分批瘦身）**              | Batch 0 抽 `obsidian-dom.ts` 与 `epoch-harness.ts`，按 Batch 1→5 分 5 个独立 PR 归并 19 个 `dot-review-*` 与 3 个审阅/审计文件                                                                                                                                                   | 文件数从 94 收敛至约 75；删去 3,000+ 行重复假 DOM/脚手架；887+ 展开用例核心不变量零丢失；每批独立过 CI                                                         | 1.5–2 天（待实测校准） |
| **Phase 5（可选增强）**              | `scripts/e2e/obsidian-e2e.mjs` 增加 `--only <step>` 与统一 `0/2/3/4` 退出码（对齐 `blackbox-testing-plan.md` §1.4、§5.2）                                                                                                                                                        | `HARNESS_ERROR` 与 `PRODUCT_FAIL` 自动分离，支持单步复测                                                                                                       | 1 天（待实测校准）     |

## 8. 评审记录

- 首轮方案（基线 `cb2305c`）：2 轮评审已完成，记录链接 `https://gemini.google.com/app/3990291ef1cd461f`。
- 本轮修订（基线 `4639446`）：完成 2 轮评审定稿——对齐 `4639446` 887 实测全绿（386.45s）与 384s 单文件长尾基线，对齐“v1 停止常规同步、强制升级 v2”产品策略，修正 `pbkdf2.ts` 双签名与顶层 `vi.mock` 探针规范，改用合法 v2 快照克隆替代裸 session，补齐跨平台测量与 `Scheduler.stop()`/`closeAllConnections` 清理，明确 `dot-review-*` 五批独立归并顺序；记录链接 `https://gemini.google.com/app/669dd7800bb8e847`。
- 当前状态：**全部完成**（原始基线 `386.45s` / 94 文件 / 887 用例 → 瘦身后 `30.66s` / 81 文件 / 894 用例 → **二轮去冗余优化后 L1 `25.41s`（进程退出 `25.86s`、86 文件、896 用例全绿；提速约 15.0×）+ L2 `12.61s` 并发争抢时全绿（单跑 `~5.7s`、2 文件、9 用例）**，`pnpm build:only` 与 `pnpm build:export` 全绿；仅余 `tests/oss-head-log.test.ts` 为并发会话未提交改动，未混入本轮提交）：
  - **二轮去冗余优化（`dde8377`、`9bd259c`、`2ab4466`、`5276d5b`、`b6815a5`）**：
    - CI/脚本去重：新增 `build:only` 与 `test:e2e:http:nobuild`，`.github/workflows/ci.yml` 消除重复 `tsc --noEmit` 与重复 `pnpm build:export`。
    - 调试日志与超大超时回收：移除 `epoch-held-invariants.test.ts` 3 处遗留 `console.log`；回收 7 个 `fast-kdf` 文件内 69 处 `60_000`–`300_000` 遗留超时至 `30_000`（保留 `epoch-cutover-real-kdf.test.ts` 真实 600k 的 `60_000`）。
    - 长尾拆分（消除 28.5s 串行尾部）：`epoch-auth-adjudication`（28.52s）拆为 `epoch-auth-preimage` / `epoch-auth-adjudication` / `epoch-auth-convergence` / `epoch-auth-interrupts`；`epoch-held-invariants`（28.42s）拆为 `epoch-held-invariants` / `epoch-held-recovery` / `epoch-held-ui`。
    - 消除 v1 `connect()` 500ms 延迟与脚手架去 v1 化：`rollback.test.ts`（`6.90s` → `0.21s–0.36s`）与 `oss-migration.test.ts`（`6.31s` → `0.28s–0.31s`）接入 `fast-kdf` 并复用 `beforeAll` 单次 `vault.json` 种子；`vault.test.ts` 与 `sync.test.ts` 纯夹具调用迁至 `createEnvelopeKeysOnly()`（保留 `same-target`/`vault-list-bound`/`oss-append-adapter` 及 `sync` 前 5 条真 v1 契约测试）。
    - 共享 helper 统一（净删 651 行）：新增 `tests/helpers/mem-disk.ts` 统一 9 处本地 `memDisk`/`textDisk`/`auditMemDisk`；扩展 `tests/helpers/obsidian-dom.ts` 并统一剩余 6 处重复 `FakeEl`/`MockEl` 及 6 个拆分 epoch 文件里的 `ModalEl` 子类。
    - `scripts/e2e/obsidian-e2e.mjs` step 12 补齐独立跑 `--only 12` 的明确提示（`--only 1,12`）；`vitest.config.mts` 评估确认 84 个 L1 文件中仅 22 个无 mock/IDB（62 个依赖 `vi.mock` 或 `fake-indexeddb`），故保留 `isolate: true` 以避免全局状态串扰（理论上限节省仅 `~1.6s`）。
  - **防劣化守卫与新会话指引（`e1a7274`、`30d4209`）**：
    - 新增零依赖守卫 `scripts/check-test-hygiene.mjs`（`pnpm check:tests`），接入 `.github/workflows/ci.yml` 硬门禁，拦截新建 `dot-review-round*.test.ts`、私建 `FakeEl`/`MockEl`/`memDisk`/`textDisk`/`auditMemDisk`、遗留 `console.log`、非白名单 `> 30_000` 超时、11 个真 600k 文件误 mock `pbkdf2` 及缺失 `fast-kdf` 探针。
    - CI 的 `Test` 步骤同时输出 JSON 报告至 `${{ runner.temp }}/vitest-l1.json`，经 `--report` 打印最慢 Top 5 并对超软预算（总计 `45s` / 单文件 `15s`）发 warning。
    - 新增一页式最佳测试指引 [README.md](README.md) 并在 `AGENTS.md` 第 12 条挂为单行入口。
  - Phase 1（`ec1e0f2`）：L1/L2 配置拆分与 CI 接入、`closeAllConnections` 与 `Scheduler.stop()` 句柄清理、`tests/helpers/v2-fixture.ts` 快照复用（`pull-plan-cross-epoch` / `sync-terminal-invariants`）。
  - Phase 2（`0ef088b`）：提取 `src/crypto/pbkdf2.ts` 双纯函数 seam 与 `tests/helpers/fast-kdf.ts` 探针，接入 26 个非 600k 重文件并保留 10 个强制真实 600k 文件 + `epoch-cutover-real-kdf.test.ts`；首次回收到 `59.74s`（`--maxWorkers=6` 为 `53.69s`）。
  - Phase 3a（`c0155ef`）：修复 `tools/export.ts` 允许合法 `v1→v2` 迁移锚点导出并补回归。
  - Phase 3b / 3c（`72b39ba`、`a9f5621`）：18 个夹具测试迁至 `createEnvelopeKeysOnly()` / `createV2VaultSnapshot()`。
  - Phase 4 Batch 0（`50de9b2`）：抽出 `tests/helpers/obsidian-dom.ts` 与 `tests/helpers/epoch-harness.ts`，归并并删除 `tests/audit-gaps.test.ts`。
  - Phase 5（`8f8f9f0`）：`scripts/e2e/obsidian-e2e.mjs` 增加 `--only <step>` 与 `0/2/3/4` 分类退出码。
  - 收尾提速与清理（`d6e12c7`）：`dot-review-round3-softlimit.test.ts`（`243s` → `2.50s` 单跑）与 `dot-review-round4-softlimit-ui.test.ts`（`300s` → `6.25s` 单跑）改为 `beforeAll` 准入近软限快照复用；清理剩余 `60_000` / `120_000` 超时并迁移 `vitest.config.mts` / `vitest.e2e.config.mts` 消除 ESM 警告。
  - `§1.5` v1 强制升级策略与 E2E 同步（`290eeca`，`src/ui/controller.ts` 改动随 `8f3f0f2` 入库）：`Controller` 阻断 v1 常规同步（零远端写，支持条件写时引导原地升级 v2，不支持时拒绝并提示先导出）；移除 `password-only` 与 `vaultMode`；同步 `docs/design.md`、`AGENTS.md`、`controller-oss`/`controller-v2`/`dot-review-r2`/`settings`/`settings-review-fixes`/`webdav`/`e2e-http`/`scripts/e2e/obsidian-e2e.mjs`。
  - Phase 4 Batch 1（`f8c197e`）：`dot-review-r2` + `round2-owner` → `tests/controller-v2-guards.test.ts`（41T，保留真实 600k `vault-v2`/`controller-v2` 不被 `fast-kdf` 污染）。
  - Phase 4 Batch 2（`4b9fca2`）：`round2-cutover`/`round2-epoch`/`round3`/`round4`/`round5` → `tests/epoch-cutover-guards.test.ts`（16T）与 `tests/epoch-recovery-invariants.test.ts`（31T）。
  - Phase 4 Batch 3 & 4（`c6a8c34`）：`round8–14` + `round3/4/8-ui` → `tests/epoch-held-invariants.test.ts`（56T）、`tests/epoch-auth-adjudication.test.ts`（49T）、`tests/epoch-wizard-guards.test.ts`（14T），复用 `tests/helpers/obsidian-dom.ts`；**保留 `dot-review-round3-softlimit.test.ts` 与 `dot-review-round4-softlimit-ui.test.ts` 独立并行**。
  - Phase 4 Batch 5（`141a2ec`）：`settings-review-fixes`（13T）并入 `tests/settings.test.ts`（31T）；`audit-fixes`（7T）拆入 `history`/`conflict`/`export`/`scheduler`/`snapshot`/`cycle`/`webdav-store.test.ts`（L1 并发单测）。
