# DSH 插件发布

[适配工作流](DSH_UPDATE.md) 合入后，三仓的 `.github/workflows/dsh-publish.yml` 用同一个已合入的 devflow-gates 提交调用本工作流。dota2.ai 保留自己的多版本验证和 npm 发布流程，共用发布故障通知。

| 仓库 | DSH 里安装的包 | 额外交付 |
| --- | --- | --- |
| qh-dsh-dota-coach | `@qianhaoq/dsh-dota-coach` | 同版本的 Linux x64、Windows x64、macOS x64 和 arm64 原生包，GitHub Release 保留离线归档和校验和 |
| qh-dsh-weixin | `@qianhaoq/qh-dsh-weixin` | 保留默认禁用的补丁和许可证 |
| MangaBabel | `dsh-mangababel` | 插件独立发布，不改变桌面应用 latest |
| dota2.ai | `@qianhaoq/dsh-dota2ai` | 现有 GitHub Release、npm、镜像同步和安装命令 PR |

## 触发和权限

- 只允许默认分支 main。适配基线变更触发 push。Actions 自身合入可能不触发 push，因此定时检查和手动正式检查完成后再发送 `dsh-plugin-release-check`。只接受 github-actions[bot] 发送的该事件，始终取 main 上的受信任代码，不采用负载中的版本、脚本或分支。
- 预演使用 `workflow_dispatch` 的默认值 `dry_run=true`，完整构建后测试 npm 发布输入，没有发布权，也不提交或关闭告警。设置 `DSH_UPDATES_PAUSED=true` 可暂停适配和三仓自动发布。移除 `DSH_NPM_ENABLED` 可以单独停用三仓中的某仓发布。
- 版本取自已通过适配检查的 `.github/dsh-compat.json`，核对 DSH 的 npm SHA-512 和清单。只在 DSH 基线前进时发布稳定插件版本。取源码版本和所有已发布包下一补丁版本的较大者。不会写回工作树，日常提交和重复检查不会消耗版本。
- 编译、安装及真实宿主测试都在只读的 GitHub 托管 runner 上。Linux 还会调用兼容性检查的断网验收。发布任务只读固定提交的共享工具和本次构建产物，使用 `id-token: write`，不安装插件、不运行生命周期脚本。每批上传后最多等待 15 分钟，核对 npm latest 和精确版本，再下载归档重算 SHA-512。遇到同步延迟只重试读取，摘要不同则立即停止。四个平台包全部通过后才上传 Coach 主包。离线发布单独持有仓库内容写权限。
- 在 DSH「插件」里用 npm 包名安装。已从 npm 安装的用户刷新后，在兼容版本出现时点「升级到…」并确认「更新」。首次从源码或本地归档迁移需要先切换安装来源。不要把平台包单独添加到 DSH。

## 首发和恢复

1. 在调用方创建只允许 main 分支的 `dsh-npm` 环境。将发布、通知和检查调用固定到合入的 SHA，保持 `DSH_NPM_ENABLED` 关闭。调用方传递 `contents: write`、`actions: read`、`id-token: write` 和 `issues: write` 作为权限上限。各任务单独声明最小权限。
2. 在 main 预演，核对本次运行、提交、全部平台、主包和 SHA-512。首次由 npm 所有者直接发布已验收的 tarball，使用 `npm publish ./file.tgz --access public --ignore-scripts`，先平台包后主包。禁止把用户 token 复制到仓库。
3. 每个包用 [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) 绑定调用方。执行 `npm trust github <package> --repo qianhaoq/<repository> --file dsh-publish.yml --environment dsh-npm --allow-publish --yes`，使用 `npm trust list <package>` 复核。确认 npm latest 与预演包一致后设置 `DSH_NPM_ENABLED=true`，正式运行一次。MangaBabel 从此用独立 npm 包做已发布兼容性基准。
4. 异常在对应仓库创建带运行链接的 Issue，提及 @qianhaoq。同一未恢复故障不重复开单，正式检查恢复后仅关闭机器人创建的专用 Issue。先看失败步骤，再从 main **新开**正式运行。不要复用旧运行中某一部分的产物，也不要重新打已存在的版本。
5. 若平台包只发布了一部分，新计划会跳过已占用的版本。若 npm 已发布但离线包缺失，使用 npm `dshRelease` 对应工作流的原始产物，重新核对四个平台和主包的 npm 摘要后补发。上传中断时，核对标签、构建提交、机器人身份和已有文件摘要，只补缺失项，九个文件核对通过后再发布草稿。仅清理 GitHub 上由机器人留下且复查仍为空的 [starter 占位项](https://docs.github.com/en/rest/releases/assets#upload-a-release-asset)。已上传内容不覆盖，提交、文件或身份不匹配时停止并告警。构建产物保留 30 天，身份、摘要或来源不明时停止并告警。
