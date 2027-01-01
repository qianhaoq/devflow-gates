// Branch creation, PR publication and incident delivery. The separate
// integration job never receives the opener credential.
import semver from 'semver'
import { requireCheck } from './policy.mjs'
import {
  bot,
  branch,
  marker,
  sha,
  pending,
  release,
  repositories,
  hash,
  publisher,
  publicationDigest,
} from './watch-policy.mjs'

export function github(repo, token, request = fetch) {
  requireCheck(Object.hasOwn(repositories, repo) && token, 'Missing repository or scoped token')
  const owner = repo.split('/')[0]
  async function api(path, { method = 'GET', body, missing = false } = {}) {
    const url =
      path === 'graphql'
        ? 'https://api.github.com/graphql'
        : 'https://api.github.com/repos/' + repo + '/' + path
    const response = await request(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (missing && response.status === 404) return null
    requireCheck(response.ok, `GitHub ${method} ${path.split('?')[0]} HTTP ${response.status}`)
    return response.json()
  }
  const post = (path, body) => api(path, { method: 'POST', body })
  const patchIssue = (number, body) => api('issues/' + number, { method: 'PATCH', body })
  async function list(path) {
    const rows = []
    for (let page = 1; page <= 20; page++) {
      const batch = await api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page)
      rows.push(...batch)
      if (batch.length < 100) return rows
    }
    throw new Error('Excessive pagination. Stop before creating a duplicate.')
  }
  return {
    api,
    list,
    async graphql(query, variables) {
      const result = await post('graphql', { query, variables })
      requireCheck(result.data && !result.errors?.length, 'Unable to verify review state')
      return result.data
    },
    main: async () => (await api('git/ref/heads/main')).object.sha,
    openPulls: () => list('pulls?base=main&state=open'),
    previousPull: async (ref) =>
      (await api('pulls?base=main&state=closed&head=' + encodeURIComponent(owner + ':' + ref)))[0],
    async redChecks(head) {
      requireCheck(sha(head), 'Invalid PR revision')
      const data = await api('commits/' + head + '/check-runs?filter=latest&per_page=100')
      requireCheck(data.total_count <= 100, 'Check count exceeded')
      return data.check_runs.some((c) =>
        ['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled', 'stale'].includes(
          c.conclusion,
        ),
      )
    },
    async lastVerified() {
      // Marker names alone are untrusted: fork and feature branches can
      // upload artifacts. Only a completed default-branch watcher counts.
      const hits = await api('actions/artifacts?per_page=100')
      for (const item of hits.artifacts) {
        const match = /^dsh-verified-(\d+\.\d+\.\d+(?:-rc\.\d+)?)-([a-f0-9]{64})-([a-f0-9]{40})$/.exec(
          item.name,
        )
        if (
          !match ||
          item.expired ||
          item.workflow_run?.head_sha !== match[3] ||
          item.workflow_run.head_branch !== 'main'
        )
          continue
        const run = await api('actions/runs/' + item.workflow_run.id)
        if (
          run.conclusion === 'success' &&
          run.head_sha === match[3] &&
          run.head_branch === 'main' &&
          run.path === '.github/workflows/dsh-update.yml' &&
          ['schedule', 'workflow_dispatch'].includes(run.event) &&
          run.head_repository?.full_name === repo
        )
          return { version: match[1], hash: match[2], base: match[3] }
      }
      return null
    },
    async createBranch(ref, base, files, message) {
      const parent = await api('git/commits/' + base)
      const tree = Object.entries(files).map(([path, content]) => ({
        path,
        content,
        mode: '100644',
        type: 'blob',
      }))
      const next = await post('git/trees', { base_tree: parent.tree.sha, tree })
      requireCheck(sha(next.sha) && next.sha !== parent.tree.sha, 'Empty upgrade tree')
      const existing = await api('git/ref/heads/' + ref, { missing: true })
      // Resume only our own exact tree after a partial createRef -> createPR failure.
      if (existing) {
        const actual = await api('commits/' + existing.object.sha)
        requireCheck(
          actual.author?.login === bot &&
            actual.parents.length === 1 &&
            actual.parents[0].sha === base &&
            actual.commit.tree.sha === next.sha &&
            actual.commit.message === message,
          'Protected an existing upgrade branch',
        )
        return existing.object.sha
      }
      const commit = await post('git/commits', { message, parents: [base], tree: next.sha })
      requireCheck(sha(commit.sha), 'Bad commit id')
      await post('git/refs', { ref: 'refs/heads/' + ref, sha: commit.sha })
      return commit.sha
    },
    head: async (ref) => (await api('git/ref/heads/' + ref)).object.sha,
    openReady: (title, head, body) => post('pulls', { title, head, base: 'main', body, draft: false }),
    openDraft: (title, head, body) => post('pulls', { title, head, base: 'main', body, draft: true }),
    incidents: async (prefix = marker) =>
      (await list('issues?state=open&creator=' + encodeURIComponent(bot))).filter(
        (issue) => !issue.pull_request && issue.user.login === bot && issue.body?.startsWith(prefix + '\n'),
      ),
    openIncident: (title, body) => post('issues', { title, body }),
    updateIncident: patchIssue,
  }
}

export function manualReview(baseline, version, candidate) {
  return (
    candidate !== 'passed' ||
    semver.major(version) !== semver.major(baseline) ||
    semver.minor(version) !== semver.minor(baseline)
  )
}

export function description({
  repo,
  version,
  baseline,
  base,
  run,
  candidate,
  review,
  files,
  integrity,
  stamp,
}) {
  const bullets = Object.keys(files)
    .map((path) => '- `' + path + '`')
    .join('\n')
  const tips = {
    'qianhaoq/qh-dsh-dota-coach': '检查 allowBuilds 中原有 subprocess-local 精确版本、嵌套调用和四平台附件。',
    'qianhaoq/qh-dsh-weixin': '检查会话恢复、子任务结束、权限及图片重试。未登录微信。',
    'qianhaoq/dota2.ai':
      '复核插件声明和旧宿主回归。网站的安装推荐与发布工作流仍须独立评审。关注插件发布触发路径及四语说明。',
    'qianhaoq/MangaBabel': '复核预发布版本边界、桌面桥接和长期偏好。未运行桌面安装版。',
  }
  return [
    marker,
    ...(stamp ? [stamp] : []),
    ...(review ? ['<!-- dsh-review-required -->'] : []),
    '## 变更说明 | What Changed',
    'DSH `' + baseline + '` → `' + version + '`',
    bullets,
    '## 为什么 | Why',
    '当前插件需要适配 npm latest。已有的版本范围、测试断言和审核流程须保留。',
    '## 风险评估 | Risk Assessment',
    tips[repo],
    stamp
      ? '仅本次生成的提交可自动处理。检查通过且没有阻塞评审后由 GitHub Actions 批准并合入。添加 `no-auto-merge` 可暂停。请关注流式响应、API 和部署影响。'
      : '草稿不自动批准或合入。需检查流式响应、API 兼容性与部署影响。',
    '## 测试情况 | How Tested',
    '[基线与候选运行](' + run + ')，基线提交 `' + base + '`。基线验证通过。',
    candidate === 'passed'
      ? '候选构建和 `npm run test:dsh-compat` 通过。合入前仍须等待此提交的仓库 CI。'
      : '候选未通过，阶段为 `' + candidate + '`。请根据运行日志完成迁移，禁止跳过失败断言。',
    '宿主 npm 完整性 `' + integrity + '`。',
    '## AI 辅助 | Agent Note',
    '由固定脚本创建。仅更新明确列出的依赖和配置，未调用模型生成代码。',
  ].join('\n\n')
}

export async function publish({
  project,
  git,
  selected,
  base,
  run,
  candidate,
  files,
  provider,
  opener,
  attempt,
}) {
  const { repo, policy } = project
  const { version, integrity } = selected
  requireCheck(
    ['passed', 'build', 'declaration', 'smoke', 'tests'].includes(candidate),
    'No candidate verdict',
  )
  const latest = await release(project, 'latest', provider)
  requireCheck(
    latest.version === version && latest.integrity === integrity,
    'Registry changed during verification',
  )
  requireCheck((await git.main()) === base, 'Default branch moved during verification')
  const ref = branch(version)
  const open = pending(await git.openPulls(), repo, version)
  if (open) {
    requireCheck(!opener, 'Another upgrade was published during validation')
    requireCheck(
      open.action === 'pending' || open.reason === 'review-required',
      'An upgrade is already in progress',
    )
    return { number: open.pr, review: open.reason === 'review-required' }
  }
  requireCheck(!(await git.previousPull(ref)), 'Respect the previously closed PR')
  const title = 'chore(dsh): adapt plugin to ' + version
  const ready = !!opener && candidate === 'passed'
  const review = !ready && manualReview(policy.baseline, version, candidate)
  const commit = await git.createBranch(ref, base, files, title)
  const runId = run.split('/').at(-1)
  if (ready) requireCheck(sha(commit) && /^\d+$/.test(runId) && /^\d+$/.test(attempt), 'Invalid publication')
  const stamp = ready ? `<!-- dsh-auto:v1:${runId}:${attempt}:${commit} -->` : null
  const body = description({
    repo,
    version,
    baseline: policy.baseline,
    base,
    run,
    candidate,
    review,
    files,
    integrity,
    stamp,
  })
  requireCheck(
    (await git.main()) === base && (await git.head(ref)) === commit,
    'Revision changed before PR creation',
  )
  if (ready) {
    const pr = await opener.openReady(title, ref, body)
    requireCheck(
      publisher(repo, pr.user) &&
        pr.draft === false &&
        pr.head.sha === commit &&
        pr.base.ref === 'main' &&
        pr.title === title &&
        pr.body?.replaceAll('\r\n', '\n') === body &&
        pr.head.ref === ref &&
        pr.head.repo?.full_name === repo,
      'Unexpected DSH PR identity',
    )
    return {
      number: pr.number,
      review: false,
      head: commit,
      proof: publicationDigest(repo, base, pr, selected),
    }
  }
  const pr = await git.openDraft(title, ref, body)
  requireCheck(
    pr.draft === true && pr.head.sha === commit && pr.base.ref === 'main',
    'Unexpected draft PR identity',
  )
  return { number: pr.number, review }
}

const reasons = {
  scan: '检查 npm 版本、SDK 完整性或仓库状态失败',
  'web-host': '未装插件的 DSH Web 启动失败，已暂停生成适配草稿',
  current: '旧版对照或已交付插件的验证未完成',
  plan: '无法安全生成版本和锁文件补丁',
  candidate: '候选构建环境或实包验证失败',
  publish: '提交被保护、版本发生变化或创建 PR 失败',
  'branch-conflict': '发现人工改动或多个升级分支，已停止写入',
  'upgrade-queued': '上一条升级 PR 尚未处理，已保留新版本等待下一轮',
  'previously-closed': '该版本已有关闭的升级 PR，未重复创建',
  'pr-checks': '升级 PR 的 CI 异常，需要处理',
  'review-required': '升级候选需人工复核',
  'pr-identity': '升级 PR 与原始提交、发布记录或当前主分支不一致',
  'pr-review': '升级 PR 被暂停或有阻塞评审',
  'pr-timeout': '升级 PR 的检查或独立评审未在时限内完成',
  'pr-approval': 'GitHub 未确认升级提交的正式批准',
  'pr-merge': '升级 PR 未能安全合入',
  integrate: '自动核验中断或 GitHub 状态不可用',
}

export function outcome(jobs, autoMerge = false) {
  const value = (name) => jobs[name]?.outputs ?? {}
  const scan = value('scan')
  const pr = value('publish').number || scan.pr
  const failure = ['scan', 'current', 'plan', 'candidate', 'publish'].find((name) =>
    ['failure', 'cancelled'].includes(jobs[name]?.result),
  )
  if (['current', 'candidate'].includes(failure) && value(failure).verdict === 'web-host')
    return { reason: 'web-host', pr }
  if (failure) return { reason: failure, pr }
  if (scan.action === 'blocked') return { reason: scan.reason, pr }
  if (
    scan.action === 'integrate' ||
    value('publish').proof ||
    (autoMerge && value('candidate').verdict === 'passed')
  ) {
    if (jobs.integrate?.result === 'success' && value('integrate').state === 'merged') return { pr }
    const reason = value('integrate').reason
    return { reason: Object.hasOwn(reasons, reason) ? reason : 'integrate', pr }
  }
  if (scan.action === 'pending') return { pr }
  if (value('plan').status === 'cooldown') return { hold: true }
  if (['current', 'verified'].includes(scan.action)) return {}
  if (value('current').verdict === 'compatible') return { compatible: true }
  if (jobs.publish?.result === 'success' && pr)
    return { reason: value('publish').review === 'true' ? 'review-required' : undefined, pr }
  return { reason: 'candidate' }
}

// Alert once per outstanding incident. The creator and marker must both
// match. User-authored issues, arbitrary logs and plugin output are never used.
export async function notify(git, { repo, version, reason, pr, run }) {
  const issues = await git.incidents()
  if (!reason) {
    for (const issue of issues)
      await git.updateIncident(issue.number, { state: 'closed', state_reason: 'completed' })
    return 'quiet'
  }
  requireCheck(Object.hasOwn(reasons, reason), 'Unknown incident code')
  const link = pr && /^\d+$/.test(String(pr)) ? `https://github.com/${repo}/pull/${pr}` : ''
  const key = hash([version, reason, link].join('/'))
  const stamp = '<!-- dsh-incident:' + key + ' -->'
  if (issues.some((issue) => issue.body.includes(stamp))) return 'duplicate'
  const title = '[DSH] ' + (version || 'latest') + ' · ' + reasons[reason]
  const body = [
    marker,
    stamp,
    '',
    '@qianhaoq ' + reasons[reason] + '。',
    '',
    '[检查运行](' + run + ')',
    ...(link ? ['[适配 PR](' + link + ')'] : []),
    '',
    '请检查运行记录和当前 PR。仅原始提交恢复正常且通过全部检查后才可自动合入。',
  ].join('\n')
  await git.openIncident(title, body)
  return 'notified'
}
