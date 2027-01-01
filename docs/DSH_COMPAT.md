# DSH 插件兼容性检查

[调用示例](../examples/dsh-compat.yml) 适用于公开仓库的 `pull_request` 和手动检查。引用时把示例的 `@main` 换成已审核合入的 40 位提交 SHA。工作流用同一提交中的检测脚本，调用方只给 `contents: read`，不要传递 secrets。这个检查只输出证据，不更新分支、标签、PR、合并规则或发布渠道。

## 接入

1. 在插件仓库提交 `.github/dsh-compat.json`，格式见[最小策略](../tests/dsh-plugin/policy.json)。`manifest` 指向插件的源码清单。`baseline` 和 `baselineIntegrity` 分别取上次验证通过的宿主版本与 `npm view @deepseek-ai/dsh@<版本> dist.integrity`。`checks` 列出全部必测项。`testDirectory` 可省略，默认从仓库根执行测试。
2. `build_command` 负责冻结安装、构建、预下载浏览器等依赖，再把一个匹配当前平台的归档放到 `$DSH_PACK_DIR`。不要发布。需要 Go 时传 `go_version`。构建在 GitHub 临时 Linux runner 上运行，可访问依赖源。
3. 在测试目录实现 `npm run test:dsh-compat`。只使用传入的绝对路径 `DSH_BIN` 和 `DSH_PACKAGE`，核实 `--version` 与 `DSH_VERSION` 相等。在临时 `DSH_HOME` 中真实安装、运行和移除。此阶段只开放回环网络，npm 和 pnpm 均离线。不要调用个人配置、真实模型或外部账号。
4. 所有场景的断言通过后，向 `DSH_COMPAT_RECEIPT` 写入 `{"host":"0.4.0-rc.2","checks":["install","remove"]}` 这样的实测结果。见[样例](../tests/dsh-plugin/smoke.mjs)。脚本应随任何失败退出非零，缺少测试条件也应失败。检测器校验清单是否齐全，场景本身仍须由插件仓的测试与评审保证。

## 读报告

默认解析一次 npm `latest`（正式版或 RC）。手动可选 `baseline`、`alpha` 或具体版本以回放旧结果。浮动标签不允许倒退，同版本的基线摘要必须匹配。只检查明确声明的 DSH 依赖、覆盖项、构建许可和交付清单，锁文件一致性由构建的冻结安装负责。插件声明由目标宿主的 `evaluatePluginCompatibility` 判定，额外检查包内 peers 和运行依赖。

任务摘要和保留 14 天的 `report.json` 记录提交、插件版本、归档 SHA-256、目标宿主、实际 CLI、SDK 清单与场景。失败阶段可区分构建、依赖清单、npm、宿主、声明、冒烟与 PR 提交过期。详细错误看对应步骤日志。报告不包含凭据、原始日志或用户目录。重复运行只产生本次证据。通过仅覆盖当前提交与归档，不代替发布验收。

本仓修改探测器时，从 `scripts/dsh-compat` 运行 `npm ci --ignore-scripts && npm test`。相关 PR 还会用固定宿主实测工作流自身的安装、卸载和回环隔离。
