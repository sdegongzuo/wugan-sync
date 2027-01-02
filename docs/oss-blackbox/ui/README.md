# 桌面端证据说明

Windows、Obsidian 安装程序 1.16.2.0、插件 0.4.4。每组用全新的用户数据目录和两个空 Vault，A 为 1，B 为 2。两端同属一台电脑和一个 Obsidian 用户配置。每组只访问自己的 OSS 测试前缀。配置和解锁通过真实弹窗完成，文件操作调用 Obsidian API，手动同步触发插件命令。桌面重启组设置 background=false。

## 读日志

- 第一行是独立 OSS 前缀。时间戳使用 UTC，截图显示本机时间 UTC+8。第 4 行给出后续内容数组的路径顺序。ENOENT 表示按此路径读取未找到文件。大小写不敏感的磁盘可通过两个拼写读到同一个文件，**以末尾的目录枚举和 [磁盘快照](files.txt) 为准**。
- credentials 只记录插件对应的 SecretStorage 项是否有值，不说明内容正确，也不表示打印了密钥。status 包含状态栏和当时仍可见的提示。提示可能来自前一次操作，判断同步结果还要看双方磁盘和独立导出。
- restart+4s 和 restart+10s 是两个插件实例重新加载后等待的时间，包含少量采样开销。sync1 是只触发了 A，sync2 是再触发 B。OSS 或 CLI 行来自独立子进程只读导出，0 是首次导出。测量不同步，不能用相邻行推断精确延迟。
- 文件名以场景命名，PNG 末尾的 1、2 分别对应 A、B 的状态栏，A、B 字母对应冲突弹窗。截图与文字各自采样。files.txt 枚举进程退出后各库及导出目录顶层的测试 Markdown 文件，保留文件名、正文、字节数和 SHA-256。未收集 Obsidian 配置、用户数据目录或凭据。

## 脚本与观察点

[桌面测试脚本存档](runners.zip) 保存运行时的脚本和 CDP 辅助文件。脚本基于仓库 scripts/e2e/obsidian-e2e.mjs 临时适配，未修改产品或仓库的测试入口。保留旧代码分支以便对照。测试口令仅用于合成样本，未归档恢复卡、导出配置或账号。独立进程使用随机调试端口，强退仅针对该组启动的子进程树。

| 日志                                                             | 脚本                           | 变量                                                                                         |
| ---------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------- |
| [rename](rename.txt)                                             | deep.mjs                       | 并发同名，两端各打开对比弹窗，B 上下拼接                                                     |
| [rename-case](rename-case.txt)                                   | case.mjs                       | 不同源文件改成仅大小写不同的目标。第 14 行起为脚本继续寻找冲突按钮失败，产品报错见第 8–12 行 |
| [rename-retry](rename-retry.txt)                                 | retry.mjs                      | 碰撞后追加无关文件，各再触发两轮                                                             |
| [rename-control](rename-control.txt)                             | control.mjs                    | A 单端更改同一文件的大小写，追加相同的无关文件                                               |
| [rename-export](rename-export.txt)、[第二组](rename-export2.txt) | export-check.mjs               | 复现碰撞后，每库连续导出到三个空目录，打印 CLI 摘要与实际全部顶层文件                        |
| [错开请求](rename-stagger.txt)                                   | [stagger.mjs](stagger.mjs.txt) | B 先启动改名，A 等 240 ms                                                                    |
| [close-A](close-A.txt)、[close-B](close-B.txt)                   | deep.mjs                       | 分别先关闭 A、先关闭 B，进程退出码为 0。还原两个库的启动列表后再启动                         |
| [force](force.txt)、[force-wait](force-wait.txt)                 | deep.mjs                       | 建立基线后强制结束，第二组额外等待 20 秒                                                     |
| [force-reverse](force-reverse.txt)                               | reverse.mjs                    | 先在 B 创建，再由 A 导入。重启前仍对 A 的文件做离线修改                                      |
| [force-plain](force-plain.txt)                                   | plain.mjs                      | 两端均从合成的明文配置导入，不经加密导出内容配对                                             |
| [full](full.txt)                                                 | full.mjs                       | 10 步常规回归。仅检查清理预览及危险操作入口，不执行云端清扫                                  |

## 复跑条件

使用独立的 D 盘临时目录，解压脚本到其 scripts/e2e 目录，创建 raw、dist 目录。将对应源码构建的 main.js、manifest.json、styles.css 放到临时根目录，导出工具放到 dist/export.mjs。使用已安装项目依赖的仓库根目录作为工作目录，配置专用测试账号的 .wugan-oss-test.local.env，设置 TEMP、TMP 指向临时根目录。按表选择脚本和日志名，如 `node <临时目录>/scripts/e2e/deep.mjs --skip-build close-A`。stagger.mjs.txt 复跑前去掉 .txt 后缀。

复跑会新建真实 OSS 对象并产生请求和下行用量。须为每次复跑单独保留标准输出、随测截图和导出清单。脚本不会自动清理临时 Profile，切勿对外分享 Profile。files.txt 和存储清单是运行后另行采集的快照。
