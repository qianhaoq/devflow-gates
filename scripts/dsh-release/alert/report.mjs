import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { repositories } from '../../dsh-compat/repositories.mjs'

const marker = '<!-- dsh-release:v1 -->'
const bot = 'github-actions[bot]'
export async function report(env, api) {
  const repo = env.GITHUB_REPOSITORY
  assert(Object.hasOwn(repositories, repo) && String(repositories[repo].id) === env.GITHUB_REPOSITORY_ID)
  assert.match(env.GITHUB_RUN_ID, /^[1-9]\d{0,17}$/)
  const status = env.RELEASE_RESULT
  assert(['success', 'failure', 'cancelled'].includes(status))
  const issues = []
  for (let page = 1; ; page++) {
    const batch = await api(
      'issues?state=open&creator=' + encodeURIComponent(bot) + '&per_page=100&page=' + page,
    )
    issues.push(
      ...batch.filter((i) => !i.pull_request && i.user.login === bot && i.body?.startsWith(marker + '\n')),
    )
    if (batch.length < 100) break
  }
  if (status === 'success') {
    for (const issue of issues)
      await api('issues/' + issue.number, 'PATCH', { state: 'closed', state_reason: 'completed' })
    return
  }
  if (issues.length) return
  await api('issues', 'POST', {
    title: '[DSH] 插件自动发布未完成',
    body: [
      marker,
      '',
      '@qianhaoq 插件发布检查、构建、上传或发布后的验证未完成。请核对运行记录和 npm latest。',
      '',
      `[查看这次运行](https://github.com/${repo}/actions/runs/${env.GITHUB_RUN_ID})`,
      '',
      '同一故障不会重复提醒，发布恢复后自动关闭。',
    ].join('\n'),
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await report(process.env, async (path, method = 'GET', body) => {
    const { GH_TOKEN, GITHUB_REPOSITORY } = process.env
    const res = await fetch('https://api.github.com/repos/' + GITHUB_REPOSITORY + '/' + path, {
      method,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + GH_TOKEN, 'content-type': 'application/json' },
    })
    assert(res.ok, 'Incident delivery failed: HTTP ' + res.status)
    return res.json()
  })
}
