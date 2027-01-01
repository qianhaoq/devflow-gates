# DSH 新版检查和适配草稿

[调用示例](../examples/dsh-update.yml) 每六小时在默认分支检查一次 `@deepseek-ai/dsh` 的 npm `latest`。四个调用者分别固定引用已合入的共享工作流提交。PR 继续使用[只读安装验收](DSH_COMPAT.md)。本工作流不在 PR 事件上运行，不执行模型修复，不批准、合并或发布。

## 各仓的行为

| 仓库 | 先验收的产物 | 需要改动时的草稿 |
| --- | --- | --- |
| qh-dsh-dota-coach | 默认分支生成的 Linux 平台包 | 同步根和插件清单、精确 SDK、Cordis、Schemastery、overrides、原有 subprocess-local 精确构建许可、锁文件、学习入口和当前文档 |
| qh-dsh-weixin | 默认分支生成的插件包和目录 | 同步精确宿主、SDK、配套库、锁文件和当前文档，使用模拟消息验证 |
| dota2.ai | npm 上已发布的最新插件，按完整性摘要核验 | 更新兼容验证目标。声明拒绝时，仅给交付清单及相应 peers 追加该精确版本。推荐安装版本及发布策略仍由维护者另行决定 |
| MangaBabel | 最新 GitHub Release 的插件 tgz，核验资产摘要 | 同步开发 SDK、验证目标及指引。必要时在原有范围上追加该精确版本 |

- 同版本核对基线完整性。`latest` 可为正式版或 RC。自动路径拒绝 alpha、stage、标签倒退和基线摘要变化。核对 npm 包名、版本、Node 要求、Cordis 和 Schemastery 实际安装版本。缺包或约束不相容时停止并通知。
- 有明确范围的产品先用新 CLI 验收已交付包。通过后只保留报告。失败时用同一归档对照已知宿主并重试新宿主。仅新宿主持续失败或已有声明明确排除新宿主时才准备补丁。安装失败、下载故障、缺失的基线或隔离条件不算成功。
- 精确锁定的插件先验收原基线，再生成补丁。解析锁文件只读取清单和原锁，不运行安装脚本及 pnpmfile。pnpm 要求新增等待期豁免时丢弃临时修改，下一轮再检测。Coach 只允许已核对摘要的原安装脚本，脚本变化请单独评审。
- 只读作业对候选执行冻结安装、打包、隔离验收和仓库测试。写入任务从固定提交读取清单，独立重算改动并验证方案摘要、锁文件、目标及默认分支。拒绝来自构建任务的任意路径、命令和补丁。写入仅创建 `automation/dsh-<版本>` 和一条草稿 PR。保留原有测试和发布工作流。若候选仍需改业务代码，PR 会标明失败阶段，不会声称已经修复。
- 同一仓库的检查串行执行。已有升级 PR 时不强推、不覆盖人工修改，不并行开第二条。更新版本等待下一轮。已关闭的同版本 PR 不会反复创建。需继续时可重新打开原 PR。重复运行只会在提交和目标树都相同的情况下接续上次中断的建 PR 操作。
- 报告保留 14 天。产品通过后写入含版本、宿主摘要指纹和提交的成功记录，最多保留 90 天。仅信任默认分支同一工作流成功运行的记录。最近 100 个产物找不到记录时，按仓库中的基线重新核对、必要时重测。

## 通知与操作

- 正常无变更、已兼容、同线候选通过及等待 pnpm 发布年龄时，不主动发消息。跨次版本、检查失败、版本冲突和待处理异常在所属仓库创建 Issue 并提及 `@qianhaoq`。相同版本、原因和 PR 已有未关闭通知时不重复提醒。下一次正常结果自动关闭机器人自己的故障 Issue。通知不包含原始日志或令牌。GitHub 本身的订阅设置独立生效。
- 在 Actions → **DSH update** 手动运行时默认 `dry_run=true`，可以指定 `latest`、`baseline`、`alpha` 或精确版本，无分支、PR 或 Issue 写入。只有选择 `latest` 并取消 dry run，才和定时运行使用相同的写入路径。`DSH_UPDATES_PAUSED=true` 仓库变量可暂停，删除或设为 `false` 后恢复。单独的 PR 只读检查始终保留。
- 需要 GitHub Issues 和 Actions。保持默认令牌只读，允许 Actions 创建 PR。仓库不需保存个人令牌。创建分支的作业只给 contents 和 pull-requests 写权限。通知作业仅授予 issues 写权限。若 GitHub 对机器人创建的草稿显示审批提示，请在评审时批准运行 CI。[GitHub 事件规则](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
- GitHub 的定时运行可能延迟，公开仓库长期无活动时会停用。四仓按固定次序互查公开的定时运行记录，未接入或手动禁用的仓库跳过。出现非手动停用或超过 18 小时未执行时，由仍在运行的前一个仓库向本仓开 Issue 提醒。如四仓都已停用，则无法主动提醒。可在仓库 Actions 页重新启用并手动检查。[定时事件说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
