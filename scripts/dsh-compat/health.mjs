// One ring of public callers. A stopped repository can't report its own
// inactivity. The first running predecessor reports the outage in its OWN
// issue tracker. No cross-repository writes or extra credentials.
import { repositories } from './watch-policy.mjs'

const members = Object.keys(repositories)
const marker = '<!-- dsh-watch-health:v1 -->'
const maximumGap = 18 * 60 * 60 * 1000

export async function heartbeat(repo, token, request = fetch, now = Date.now()) {
  if (!members.includes(repo)) throw new Error('Unknown DSH watcher')
  const url = 'https://api.github.com/repos/' + repo + '/actions/workflows/dsh-update.yml'
  async function read(suffix) {
    const options = { redirect: 'error', signal: AbortSignal.timeout(15000) }
    let res = await request(url + suffix, { ...options, headers: { authorization: 'Bearer ' + token } })
    // A repository token may not see another installation's public data.
    if ([403, 404].includes(res.status)) res = await request(url + suffix, options)
    if (res.status === 404) return null
    if (!res.ok) throw new Error('GitHub heartbeat HTTP ' + res.status)
    return res.json()
  }
  const workflow = await read('')
  if (!workflow || workflow.state === 'disabled_manually') return 'inactive'
  if (workflow.state !== 'active') return 'stopped'
  const runs = await read('/runs?branch=main&event=schedule&per_page=1')
  const last = Date.parse(runs?.workflow_runs?.[0]?.created_at ?? workflow.created_at)
  if (!Number.isFinite(last)) throw new Error('Missing scheduled timestamp')
  return now - last > maximumGap ? 'stopped' : 'running'
}

export async function monitor(git, repo, read) {
  const findings = []
  // Skip callers not yet merged or deliberately disabled. A run proves that
  // this caller is alive. Traverse consecutive outages, not healthy peers.
  try {
    for (let offset = 1; offset < members.length; offset++) {
      const other = members[(members.indexOf(repo) + offset) % members.length]
      const status = await read(other)
      if (status === 'running') break
      if (status === 'stopped') findings.push(other)
    }
  } catch {
    console.log('::warning::Public workflow heartbeat unavailable. Leave existing alerts unchanged.')
    return
  }
  const active = await git.incidents(marker)
  for (const other of findings) {
    if (active.some((item) => item.body.includes('<!-- peer:' + other + ' -->'))) continue
    const link = 'https://github.com/' + other + '/actions/workflows/dsh-update.yml'
    await git.openIncident(
      '[DSH] ' + other + ' 定时检查中断',
      [
        marker,
        '<!-- peer:' + other + ' -->',
        '',
        '@qianhaoq [' +
          other +
          '](' +
          link +
          ') 的工作流被停用，或已超过 18 小时没有定时运行记录。请检查 Actions 状态。',
      ].join('\n'),
    )
  }
  for (const issue of active) {
    const other = members.find((id) => issue.body.includes('<!-- peer:' + id + ' -->'))
    if (other && !findings.includes(other) && (await read(other)) === 'running')
      await git.updateIncident(issue.number, { state: 'closed', state_reason: 'completed' })
  }
}
