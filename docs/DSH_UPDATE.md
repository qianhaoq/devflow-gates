# DSH 新版检查、自动适配与合入

[调用示例](../examples/dsh-update.yml) 每六小时在默认分支检查一次 `@deepseek-ai/dsh` 的 npm `latest`。四个调用者分别固定引用已合入的共享工作流提交。PR 继续使用[只读安装验收](DSH_COMPAT.md)。本工作流仅在默认分支定时或手动运行。调用者显式开启 `auto_merge: true` 后，才会自动批准并合入通过全部验证的适配 PR。默认只建草稿。合入后的分发见[插件发布和恢复](DSH_PUBLISH.md)。

## 各仓的行为

| 仓库 | 先验收的产物 | 允许的自动改动 |
| --- | --- | --- |
| qh-dsh-dota-coach | 默认分支生成的 Linux 平台包 | 同步根和插件清单、精确 SDK、Cordis、Schemastery、overrides、原有 subprocess-local 精确构建许可、锁文件、学习入口和当前文档 |
| qh-dsh-weixin | 默认分支生成的插件包和目录 | 同步精确宿主、SDK、配套库、锁文件和当前文档，使用模拟消息验证 |
| dota2.ai | npm 上已发布的最新插件，按完整性摘要核验 | 更新兼容验证目标。声明拒绝时，仅给交付清单及相应 peers 追加该精确版本。推荐安装版本及发布策略仍由维护者另行决定 |
| MangaBabel | 启用独立发布后校验 npm 插件及其 SHA-512，切换前校验桌面版 GitHub Release 附件 | 同步开发 SDK、验证目标及指引。必要时在原有范围上追加该精确版本 |

- 同版本核对基线完整性。`latest` 可为正式版或 RC。自动路径拒绝 alpha、stage、标签倒退和基线摘要变化。核对 npm 包名、版本、Node 要求、Cordis 和 Schemastery 实际安装版本。缺包或约束不相容时停止并通知。
- 有明确范围的产品先用新 CLI 验收已交付包。通过后只保留报告。失败时用同一归档对照已知宿主并重试新宿主。仅新宿主持续失败或已有声明明确排除新宿主时才准备补丁。安装失败、下载故障、缺失的基线或隔离条件不算成功。
- dota2.ai 每次启动插件前，先用同一 CLI 和全新临时目录启动未安装插件的 DSH Web。若空白宿主无法启动或服务未激活，验收报告标记为 `web-host`，停止生成适配 PR并按异常规则提醒。启动链接和会话信息不会写入报告。原有插件安装、RPC 和浏览器验收全部保留。
- 精确锁定的插件先验收原基线，再生成补丁。解析锁文件只读取清单和原锁，不运行安装脚本及 pnpmfile。pnpm 要求新增等待期豁免时丢弃临时修改，下一轮再检测。Coach 只允许已核对摘要的原安装脚本，脚本变化请单独评审。
- 只读作业对候选执行冻结安装、打包、隔离验收和仓库测试。写入任务从固定提交读取清单，独立重算改动并验证方案摘要、锁文件、目标及默认分支。拒绝来自构建任务的任意路径、命令和补丁。只允许创建 `automation/dsh-<版本>` 和一条 PR。候选构建、声明、冒烟或测试出现回归时，保留带失败阶段的草稿并告警。无有效候选时只告警。
- dota2.ai 发版后，维护者账号从本仓 `automation/dsh-command-version` 分支提交安装命令同步。该 PR 单独处理，检测宿主升级和创建 PR 时均按仓库、分支和作者身份精准排除。其他同前缀的异常分支仍按冲突处理。
- 同一仓库的检查串行执行。已有升级 PR 时不强推、不覆盖人工修改，不并行开第二条。更新版本等待下一轮。已关闭的同版本 PR 不会反复创建。需继续时可重新打开原 PR。重复运行只会在提交和目标树都相同的情况下接续上次中断的建 PR 操作。
- 报告保留 14 天。产品通过后写入含版本、宿主摘要指纹和提交的成功记录，最多保留 90 天。仅信任默认分支同一工作流成功运行的记录。最近 100 个产物找不到记录时，按仓库中的基线重新核对、必要时重测。

## 谁会批准和合入

1. 四仓的 `dsh-publisher` 环境只允许 `main` 分支，仓库默认令牌保持只读，允许 Actions 创建和批准 PR。Coach、微信和 MangaBabel 的环境保存私有 App `qh-dsh-pr-publisher` 的 `DSH_APP_PRIVATE_KEY`。App 仅安装到这三仓，只申请当前仓库的 PR 读写和必要的元数据读取。dota2.ai 仅通过 `secrets.DSH_PIPELINE_TOKEN` 显式传入已有的 `PIPELINE_TOKEN`。禁止传递整组密钥。
   - 三仓调用者在 `jobs.watch.secrets` 显式写 `DSH_APP_PRIVATE_KEY: ${{ secrets.DSH_APP_PRIVATE_KEY }}`。即使只有环境级别的密钥也必须传入名字，否则收到空值。不要再建同名仓库密钥。[GitHub 可复用工作流的环境密钥说明](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-inputs-and-secrets-in-a-reusable-workflow)
   - 网站用 `DSH_PIPELINE_TOKEN: ${{ secrets.PIPELINE_TOKEN }}` 替换上述映射，仅传这一项。
2. `publish` 以 Actions 创建分支。仅在候选通过后，由对应 App 或网站已有账号打开可评审 PR。测试、打包和兼容验收作业均不持有发布凭据。`integrate` 使用独立的 `GITHUB_TOKEN`，只运行固定共享版本的代码，绝不检出 PR 或使用开单凭据。Coach、dota2.ai 的通用 Auto Merge 需同时设置 `dedicated_dsh_merge: true`，避免两条路径竞争。
3. 每次批准与 squash 前核对 npm `latest` 和完整性、仓库及发布者数字 ID、唯一版本 PR、主分支、父提交、机器人提交及 PR 内容。原始主分支运行的作业名保留覆盖 PR 编号、标题、正文、提交和包摘要的指纹。重试还需校验同一运行尝试及其候选和发布结果，已批准时不重复投票。主分支移动、人工改动、撤回批准或证据缺失均停止，须人工复核。不会自动更新分支。
4. 最多等待约 40 分钟。四仓都要求该提交对应的 PR 工作流通过 `dsh / DSH compatibility`。Coach 还要求四平台和浏览器检查，微信要求两系统与两版本 Node 组合。dota2.ai 保留构建、Secret Scan、E2E、External PR Guard、两项补充评审以及当前提交的独立 Codex 评审和门禁。网站本人 PR 专用的 402 例外不适用于自动适配。
5. 检查所有返回的检查、传统状态和 PR 工作流，只有不适用的 Codex 辅助任务可跳过。遇到失败、取消、截断、请求修改或阻塞讨论就停止。仅网站既有规则中的纯 Codex P2 可保留，仍须满足 GitHub 分支保护。Actions 对核实的提交正式投票，确认 GitHub 已记录批准、网站已计入一票且合入状态正常，再次检查后锁定同一 SHA 合入。绝不绕过保护。

## 通知与操作

- 正常无变更、已兼容、自动合入成功及等待 pnpm 发布年龄时，不主动发消息。检查失败、版本冲突、批准或合入受阻和待处理异常在所属仓库创建 Issue 并提及 `@qianhaoq`。相同版本、原因和 PR 已有未关闭通知时不重复提醒。下一次正常结果自动关闭机器人自己的故障 Issue。通知不包含原始日志或令牌。GitHub 本身的订阅设置独立生效。
- 在 Actions → **DSH update** 手动运行时默认 `dry_run=true`，可以指定 `latest`、`baseline`、`alpha` 或精确版本，无分支、PR 或 Issue 写入。只有选择 `latest` 并取消 dry run，才和定时运行使用相同的写入路径。`DSH_UPDATES_PAUSED=true` 仓库变量可暂停，删除或设为 `false` 后恢复。单独的 PR 只读检查始终保留。
- 需要 GitHub Issues 和 Actions。手动试跑时可勾选 `verify_publisher`，核对开单身份及对本仓的访问，不创建 PR。单条 PR 加 `no-auto-merge` 或转为草稿可暂停。移除阻塞后，下一轮重新核对原始凭证。通知作业仅授予 issues 写权限。[GitHub 事件规则](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
- GitHub 的定时运行可能延迟，公开仓库长期无活动时会停用。四仓按固定次序互查公开的定时运行记录，未接入或手动禁用的仓库跳过。出现非手动停用或超过 18 小时未执行时，由仍在运行的前一个仓库向本仓开 Issue 提醒。如四仓都已停用，则无法主动提醒。可在仓库 Actions 页重新启用并手动检查。[定时事件说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
