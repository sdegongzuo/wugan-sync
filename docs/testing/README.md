# 测试最佳实践指引（wugan-sync）

新增或修改测试、选夹具、排查慢测试或跑 E2E 时先看本页。历史瘦身记录见 [test-suite-slimming-plan.md](test-suite-slimming-plan.md)，L4 手工黑盒规范见 [blackbox-testing-plan.md](blackbox-testing-plan.md)。

## 1. 放到哪一层、跑什么门禁

| 层级                   | 运行命令                                                            | 包含范围                                                                       | 何时必须跑                                       |
| :--------------------- | :------------------------------------------------------------------ | :----------------------------------------------------------------------------- | :----------------------------------------------- |
| **L1 单元/集成**       | `pnpm test`                                                         | `tests/**/*.test.ts`（排除 `e2e-http`/`webdav`），自动含 `fake-indexeddb/auto` | 每次改动默认必跑                                 |
| **L2 本地 HTTP & CLI** | `pnpm test:e2e:http`（CI 预构建后用 `:nobuild`）                    | `tests/e2e-http.test.ts`、`tests/webdav.test.ts`、`dist/export.mjs` 子进程     | 改动网络层、WebDAV、S3/OSS、v1→v2 升级或导出 CLI |
| **L3 真实 Obsidian**   | `pnpm test:e2e:obsidian`（可加 `--skip-build`、`--only 1,12`）      | `scripts/e2e/obsidian-e2e.mjs` 12 步双库 E2E                                   | 改动默认建库、解锁、核心弹窗或发版前             |
| **L4 真云黑盒**        | 手工执行（见 [blackbox-testing-plan.md](blackbox-testing-plan.md)） | 真实 S3/OSS/WebDAV 账号，**永不进默认 `pnpm test` 或 CI**                      | 大版本发版或协议变更验收                         |

> **归并原则**：审阅或修 bug 补测直接并入对应领域文件（如 `epoch-cutover.test.ts`、`settings.test.ts`、`controller-v2-guards.test.ts`）；单文件接近 **1200 行** 或单跑超过 **15s** 时按主题拆为并行文件，保持命名语义化（勿新建 `dot-review-round*.test.ts`）。

## 2. 夹具与共享 Helper 速查（`tests/helpers/`）

先复用下列 helper，避免在测试文件内重写 DOM / 内存盘 / 假 KDF：

| 文件                                                     | 适用场景                                 | 关键导出                                                                                                                         |
| :------------------------------------------------------- | :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| [v2-fixture.ts](../../tests/helpers/v2-fixture.ts)       | 新测试标准夹具（零 v1 `connect()`）      | `createEnvelopeKeysOnly()`（纯加解密，不进 `SyncEngine`）、`createV2VaultSnapshot()`（`beforeAll` 建一次合法 v2 库并 `clone()`） |
| [fast-kdf.ts](../../tests/helpers/fast-kdf.ts)           | 非密码学重测试加速（跳过真 600k PBKDF2） | `createFastPbkdf2Mock(counter)`                                                                                                  |
| [obsidian-dom.ts](../../tests/helpers/obsidian-dom.ts)   | UI / Modal / Setting 测试                | `FakeEl`、`createObsidianUiHarness()`、`sleep()`、`waitIdle()`                                                                   |
| [mem-disk.ts](../../tests/helpers/mem-disk.ts)           | 内存 `Disk` 实现                         | `createSimpleMemDisk()`、`createHookedMemDisk()`、`createAuditMemDisk()`、`createTextDisk()`                                     |
| [epoch-harness.ts](../../tests/helpers/epoch-harness.ts) | 纪元切钥与写入审计                       | `setupE1Vault`、`activateCutover`、`openFreshE2Device`、`ossRemote`、`setVersioning`、`trackWrites`、`trustedDisk`               |

### 最小代码模板

**A. 纯信封 / 分片测试（不进 `SyncEngine`）**

```ts
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

const keys = await createEnvelopeKeysOnly();
const session = { keys, vaultId: crypto.randomUUID() };
```

**B. 完整 v2 引擎测试（`beforeAll` 单次种子克隆）**

```ts
import { beforeAll, test } from "vitest";
import {
  createV2VaultSnapshot,
  type V2VaultSnapshot,
} from "./helpers/v2-fixture";

let snap: V2VaultSnapshot;
beforeAll(async () => {
  snap = await createV2VaultSnapshot(); // 或 { updateMode: "oss-append-log" }
});

test("example", async () => {
  const { remote, state, session } = await snap.clone();
  // ... 独立 remote / state / session，结束时 state.close()
});
```

**C. 非真 600k 重测试启用 `fast-kdf`（必须带 `afterAll` 探针防静默失效）**

```ts
import { afterAll, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});
```

## 3. 自动守卫与真 600k 清单

`pnpm check:tests`（[check-test-hygiene.mjs](../../scripts/check-test-hygiene.mjs)）在本地与 CI 自动强制校验：

1. 仅允许白名单保留 `dot-review-round3-softlimit.test.ts` 与 `dot-review-round4-softlimit-ui.test.ts`，禁止新建 `dot-review-round*.test.ts`。
2. 测试文件禁止私建 `class FakeEl` / `class MockEl` 或 `function memDisk` / `textDisk` / `auditMemDisk`。
3. 测试文件禁止遗留 `console.log(`。
4. 默认测试超时上限 **`30_000`**（仅白名单：`epoch-cutover-real-kdf.test.ts` `60_000`、`e2e-http.test.ts` `45_000`）。
5. 启用 `fast-kdf` 必须含 `afterAll` + `.calls).toBeGreaterThan(0)` 探针；且以下 **11 个强制真 600k 文件严禁 mock `src/crypto/pbkdf2`**：
   - `crypto.test.ts`、`two-secret.test.ts`、`vault-v2.test.ts`、`vault-v2-s3-adapter.test.ts`、`v1-to-v2-upgrade.test.ts`、`change-password.test.ts`、`qr-pairing.test.ts`、`config.test.ts`、`e2e-http.test.ts`、`webdav.test.ts`、`epoch-cutover-real-kdf.test.ts`。

**CI 耗时软预算**：本地全量 L1 `<= 45s`、单文件 `<= 15s`（当前实测基线：`~25s` / 86 文件）；GitHub Actions 2-vCPU runner 实测约本地 3.5 倍，CI 步骤通过 `WUGAN_SOFT_TOTAL_BUDGET_MS=120000` / `WUGAN_SOFT_FILE_BUDGET_MS=20000` 覆盖预算（实测 `87.3s`，最慢单文件 `12.3s`）。CI 通过 `--report` 自动打印最慢 Top 5 并对超预算项发 warning；本地需要硬拦截时运行 `node scripts/check-test-hygiene.mjs --report <json> --strict-timing`。

## 4. 常见陷阱（Gotchas）

- **v1 `connect()` 有 `delay(500)`**：每次在空桶上调 `src/sync/vault.ts` 的 `connect()` 会真实等待 500ms。除明确测 v1 初始化契约的用例外，统一走 `createV2VaultSnapshot()` 或 `beforeAll` 单次 `createVault()` 复用 `wugan/vault.json`。
- **保持 `isolate: true`**：大多数 L1 文件依赖 `vi.mock("obsidian")` 或 `fake-indexeddb`，全局关闭隔离会串扰状态。
- **测时单独跑 L1**：同时并行跑 L1 + L2 + `esbuild` 会争抢 CPU，导致耗时虚高（例如 25s 涨到 36s）。
- **桌面 E2E 单步依赖**：`pnpm test:e2e:obsidian --only 12`（WebDAV）复用第 1 步生成的 v2 S3 种子，单跑 WebDAV 需传 `--only 1,12`。
- **CI 避免重复编译**：[ci.yml](../../.github/workflows/ci.yml) 已拆开 `pnpm typecheck` → `pnpm build:only` 与 `pnpm build:export` → `pnpm test:e2e:http:nobuild`，新增 CI 步骤勿再混用完整 `pnpm build` / `pnpm test:e2e:http`。
- **RTK 过滤 `pnpm check` 报错时**：用 `rtk bypass pnpm exec biome check --diagnostic-level=error .` 查看原始诊断。
- **拆/删测试或改 CI 后的收尾检查**：用 `rg` 扫 `docs/` 清掉旧文件名/旧计数引用；修改 `.github/workflows/ci.yml` 后用 `gh run list -L 3` / `gh run view <id> --log-failed` 核实远端 runner 结果，勿仅凭本地通过宣称 CI 已绿。
