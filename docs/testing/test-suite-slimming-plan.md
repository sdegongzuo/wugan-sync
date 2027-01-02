# 测试用例升级与验证提速方案（Gemini 两轮评审定稿）

> 状态：**方案，未实施代码改动**。目标：升级测试用例、删除无效/重复内容、缩短默认验证时间，同时补齐真实 OSS 黑盒发现的回归覆盖。
> 来源：Gemini（Neon / 任务模式，2027-01-02，两轮：初稿 + 针对核对意见的修订），基线 `main@cb2305c`；本地已独立核对关键事实。配套通用黑盒测试方案见 [blackbox-testing-plan.md](blackbox-testing-plan.md)。

## 1. 基线事实（已在 `cb2305c` 核对）

- `tests/*.test.ts`：94 个文件；行首 `^(test|it)` 声明 683 个；`skip/todo` 为 0。
- `dot-review-*.test.ts`：19 个文件，约 14,051 非空行；另 `settings-review-fixes.test.ts`、`audit-fixes.test.ts`、`audit-gaps.test.ts` 3 个审阅/审计补丁文件。
- `vi.mock("obsidian"` 出现在 23 个测试文件；其中 12 个文件含重复的 `FakeEl` / `waitIdle(modal` 假 DOM 脚手架。
- 600,000 次 PBKDF2 硬编码：`src/crypto/keys.ts:6`、`src/crypto/two-secret.ts:13-14`、`src/core/schema-v2.ts:29`、`src/sync/epoch-box.ts:14,19`、`src/ui/config-transfer.ts:8`、`src/ui/qr-pairing.ts:17`。
- 18 个测试文件出现 60s–300s 超时字面量（round14=14 处、round4-softlimit-ui=10、pull-plan-cross-epoch=10、round4-ui=7、round13=6、epoch-join=6、epoch-cutover=5、epoch-sweep=4、round3-ui=3、round8-ui=3、sync-terminal-invariants=3，其余 1–2 处）。
- `vitest.config.ts` 的 `include: ["tests/**/*.test.ts"]` 把 `tests/e2e-http.test.ts`、`tests/webdav.test.ts` 也纳入默认 `pnpm test`；`.github/workflows/ci.yml` 当前只运行 `pnpm typecheck / check / test / build / build:export / audit`，不运行 `pnpm test:e2e:http`。
- 本地干净 HEAD 直接跑默认 `pnpm test` 超过 10 分钟仍未结束（已中止）；说明慢主要来自真实 600k PBKDF2 与大超时用例，而不是用例数量本身。

## 2. 提速核心：PBKDF2 测试策略（拒绝全局 monkeypatch）

初稿建议“在 `tests/setup.ts` 全局替换 `crypto.subtle.deriveBits/deriveKey`”或“在 `src/` 读取环境变量降迭代”已被否决，原因：会污染所有密码学/兼容性测试、可能成为生产后门，并与 `schema-v2.ts:29` 的 `>=600_000` 校验冲突。

采用两层安全方案：

1. **零 `src/` 改动：`beforeAll` 真实 600k 夹具克隆**（新增 `tests/helpers/v2-fixture.ts`）。
   - 适用于只需已解锁 E1 会话的状态机测试（`epoch-auth`、`epoch-sweep`、`pull-plan-cross-epoch`、`sync-terminal-invariants`、`dot-review-round10..14` 等）：每个文件只做 1 次真实 600k 建库与解锁，保存 `FakeRemoteStore` 对象快照、已派生 `CryptoKey` 与初始 `StateStore` 记录，各 `it()` 克隆快照独立运行。
2. **严格依赖注入 seam（仅用于多纪元 E1→E5 连续切钥流程测试）**：
   - 仅在 `src/crypto/keys.ts`、`src/crypto/two-secret.ts`、`src/sync/epoch-box.ts` 的密钥派生函数增加可选只读参数 `kdf?`（默认严格保持现有 Web Crypto PBKDF2-SHA256 实现）；`src/main.ts` 与生产调用链永不传入；包裹元数据 `iterations` 仍写 `600_000`，schema 最小值校验保持原样。
   - 仅在测试专用 harness（如 `tests/helpers/epoch-harness.ts`）中注入快速替代原语。
3. **强制保留真实 600k（禁用注入）的测试**：`crypto.test.ts`、`two-secret.test.ts`、`vault-v2.test.ts`、`vault-v2-s3-adapter.test.ts`、`v1-to-v2-upgrade.test.ts`、`change-password.test.ts`、`qr-pairing.test.ts`、`config.test.ts`、`e2e-http.test.ts`、`webdav.test.ts`。
4. 落地后把 18 个文件中的 60s–300s 超时回收到正常水平，并把 `pnpm test` 目标压到 30 秒级；实施前先记录各文件耗时，改后对比验收。

## 3. 无效/重复测试处置原则与逐文件清单

**原则**：不按文件名“轮次/审计”直接删有效断言。逐一核对后，当前 **0 个整文件可无条件直接删除**；有效不变量全部保留并归并到领域文件，减重来自删除重复脚手架和重复前置样板。

| 动作                 | 文件                                                                                                                                                                                                | 依据与去向                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 合并后删除           | 19 个 `dot-review-*.test.ts`                                                                                                                                                                        | 抽查确认其守护 C7、C8-1/2、C-BOUND-1/2/3、held 终态、lockGeneration 防复活、软限保全等硬不变量，断言不可删；按主题归并到 `vault-v2.test.ts`、`controller-v2.test.ts`、`epoch-cutover.test.ts`、`epoch-join.test.ts`、`epoch-sweep.test.ts`，新建 `epoch-recovery-invariants.test.ts` / `epoch-held-invariants.test.ts` / `epoch-wizard-guards.test.ts`；共用 `tests/helpers/epoch-harness.ts` 与 `tests/helpers/obsidian-dom.ts` 后删原文件 |
| 合并后删除           | `settings-review-fixes.test.ts`（13T）                                                                                                                                                              | 有效用例并入 `tests/settings.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                       |
| 合并后删除           | `audit-fixes.test.ts`（7T）                                                                                                                                                                         | `L316`（task 中调 now + stop 清理）与 `audit-gaps:L59`（now 中重入 now）**不等价，均保留**；业务用例迁入 `history/conflict/export/scheduler/snapshot/webdav/bytes` 等对应领域测试                                                                                                                                                                                                                                                           |
| 合并后删除           | `audit-gaps.test.ts`（3T）                                                                                                                                                                          | 同上；`L126` 的 `dist/export.mjs` 子进程 E2E 迁入 `tests/e2e-http.test.ts`                                                                                                                                                                                                                                                                                                                                                                  |
| 收敛脚手架           | 12 个含 `FakeEl` / `waitIdle(modal` 的假 DOM 文件（含 `dot-review-*` UI 文件、`status-view`、`progress`、`diagnostic-report-modal`）                                                                | 抽出唯一 `tests/helpers/obsidian-dom.ts`，删除各文件复制的约 3,000+ 行脚手架；纯文案/状态测试保留为轻量测试，真实弹窗交互交给 `scripts/e2e/obsidian-e2e.mjs`                                                                                                                                                                                                                                                                                |
| 迁出默认 `pnpm test` | `tests/e2e-http.test.ts`、`tests/webdav.test.ts`                                                                                                                                                    | `vitest.config.ts` 增加 `exclude`，由既有 `pnpm test:e2e:http` 专职运行，并补进 CI（见下节）                                                                                                                                                                                                                                                                                                                                                |
| 直接删除             | 当前无整文件                                                                                                                                                                                        | 合并时仅删跨文件完全重复的前置建库/断言，严禁删唯一不变量                                                                                                                                                                                                                                                                                                                                                                                   |
| 新建补测             | `tests/fold.test.ts`、`tests/convergence.test.ts`、`tests/cycle.test.ts`、`tests/scope.test.ts`                                                                                                     | 针对黑盒发现 01–05 各补 1–2 条毫秒级单测：大小写不敏感 FS 并发重命名不阻塞无关文件、异源同目标双端“当前版”一致、冷启动等长同 mtime 编辑检出、`.custom` 绕过接收端 `syncObsidianConfig: false` 拦截                                                                                                                                                                                                                                          |
| 保留骨干             | 其余领域测试（crypto、two-secret、core、fold、apply、conflict、convergence、cycle、outbox、state、scope、hidden、snapshot、rollback、gc、s3、oss-_、vault_、epoch-*、bundle、release、settings 等） | 守护 `AGENTS.md` 与 `docs/design.md` 不变量，保留在 `pnpm test`                                                                                                                                                                                                                                                                                                                                                                             |

## 4. 门禁与 CI 配套（不能漏跑）

1. `vitest.config.ts`：`exclude: ["tests/e2e-http.test.ts", "tests/webdav.test.ts"]`。
2. `package.json`：新增聚合入口 `test:all`（`pnpm test && pnpm test:e2e:http`），保留 `test`、`test:e2e:http`、`test:e2e:obsidian`、`test:e2e`。
3. `.github/workflows/ci.yml`：在 `Build read-only export CLI` 之后增加 `Local HTTP & Export CLI E2E` 步骤执行 `pnpm test:e2e:http`。
4. `AGENTS.md` 第 10–11 条：更新交付门禁说明——默认 `pnpm typecheck && pnpm check && pnpm test && pnpm build`；改网络层/WebDAV/v1→v2/导出 CLI 追加 `pnpm test:e2e:http`；改建库/核心弹窗追加 `pnpm test:e2e:obsidian`；发版前或修真实 OSS 高优缺陷后按黑盒测试指引手动验收。
5. 黑盒测试指引（L4）永不进入默认 `pnpm test` 或 CI。

## 5. 分阶段实施步骤与验收

| 优先级 | 动作                                                                                                                                                                                                 | 验收标准                                                                                                   | 预计耗时 |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------- |
| P0     | 落地安全/文档基线：`.gitignore` 加 `.wugan-oss-test.local.env` 与 `*.local.env`；落盘黑盒指引；修正 `docs/oss-blackbox/` 基线 pin 与 `prior/` 断链映射；OSS 测试桶对 `wg-qa-` 前缀配 7/14 天生命周期 | `git check-ignore .wugan-oss-test.local.env` 命中；指引与 `AGENTS.md`/`docs/design.md` 无冲突              | 1 小时   |
| P0     | 修复黑盒 01–06 缺陷并补毫秒级单测（顺序 01/02/05 → 03/04/06），按黑盒指引复测 BB-01~BB-06 并首次实测 BB-14                                                                                           | 新增单测全绿；BB-01~BB-06 转 PASS 并归档脱敏证据                                                           | 2–4 天   |
| P1     | PBKDF2 提速：`tests/helpers/v2-fixture.ts` + 仅多纪元测试的 `kdf` 注入 seam；收敛 18 个文件大超时；拆分 `e2e-http`/`webdav` 并同步改 CI、package、AGENTS                                             | `pnpm test` 相对当前显著下降（目标 `<= 30s`）；真实 600k 清单全部走 Web Crypto；`pnpm test:all` 与 CI 全绿 | 1 天     |
| P1     | 抽出 `tests/helpers/obsidian-dom.ts`、`epoch-harness.ts`，归并 19 个 `dot-review-*` 与 3 个审阅/审计文件                                                                                             | 文件数从 94 收敛至约 72；删去约 3,000+ 行重复脚手架；683 项核心不变量零丢失                                | 1.5–2 天 |
| P2     | 统一桌面 E2E 与真实 OSS 黑盒驱动：`scripts/e2e/obsidian-e2e.mjs` 增加 `--only` 分步参数、统一 `0/2/3/4` 退出码与可选真实 OSS 护栏注入                                                                | 不再复制多份 35KB 桌面脚本；`HARNESS_ERROR` 与 `PRODUCT_FAIL` 自动分离                                     | 1 天     |

## 6. 评审记录与未决项

- 有效轮数：2 轮（首轮方案 + 第二轮针对本地核对事实/异议的修订）；Gemini 对话页：https://gemini.google.com/app/3990291ef1cd461f 。
- 首轮问题：统计数字偏差、误判 `audit-gaps` 与 `audit-fixes` 重复、建议全局 monkeypatch PBKDF2、默认门禁迁移未同步 CI、部分冲突命名未给出处；第二轮均已修正或补充证据。
- 第二轮在 15 分钟时限到期后从原页面取回完整答复（未换会话重发），两轮原文存于 `D:/Temp/gemini-137e4b896daf4706b2574ba3d98025e0/`。
- 尚未实施：本文件为方案；代码与测试改动须按上表另行执行并通过门禁。
