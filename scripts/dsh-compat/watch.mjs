import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { authorize, decide, hash, project, receiptName } from './watch-policy.mjs'
import { github, notify, outcome, publish } from './watch-github.mjs'
import { makePlan, applyPlan, validatePlan, verifyHelper } from './upgrade.mjs'
import { requireCheck } from './policy.mjs'
import { heartbeat, monitor } from './health.mjs'

const env = process.env
const mode = process.argv[2]
const repo = env.GITHUB_REPOSITORY
const base = env.GITHUB_SHA
const run = `https://github.com/${repo}/actions/runs/${env.GITHUB_RUN_ID}`
const root = resolve('plugin')
const artifact = join(env.RUNNER_TEMP, 'dsh-plan', 'plan.json')
const output = (key, val) => {
  const value = String(val)
  requireCheck(!/[\r\n]/.test(value), 'Invalid workflow output')
  appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
}
function note(text) {
  console.log(text)
  appendFileSync(env.GITHUB_STEP_SUMMARY, text + '\n\n')
}
const context = {
  repo,
  base,
  ref: env.GITHUB_REF,
  event: env.GITHUB_EVENT_NAME,
  target: env.DSH_CHANNEL,
  dryRun: env.DSH_DRY_RUN === 'true',
  paused: env.DSH_PAUSED === 'true',
}
requireCheck(['true', 'false'].includes(env.DSH_DRY_RUN), 'Missing run mode')
authorize(context)
const api = () => github(repo, env.GH_TOKEN)
function checkout() {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  requireCheck(head === base, 'Wrong source revision')
  return project(repo, root)
}
const selection = () => JSON.parse(env.DSH_SELECTION)
const approved = (p) => validatePlan(p, selection(), base, readFileSync(artifact, 'utf8'), env.DSH_DIGEST)

async function scan() {
  const decision = await decide(checkout(), context, api())
  const { version, integrity, companions = {}, action, baseline } = decision
  output('selection', JSON.stringify({ version, integrity, companions }))
  for (const field of ['version', 'action', 'pr', 'reason']) output(field, decision[field] ?? '')
  note(`DSH ${baseline} → ${version} · ${action}${context.dryRun ? ' · dry run' : ''}`)
}
async function plan() {
  const selected = selection()
  let data
  try {
    data = makePlan(checkout(), selected, base)
  } catch (error) {
    if (error?.code !== 'DSH_RELEASE_AGE') throw error
    output('status', 'cooldown')
    note(
      'pnpm requires more time after publication. No new installation exceptions. Retry at the next scheduled check.',
    )
    return
  }
  const files = validatePlan(checkout(), selected, base, data, hash(data))
  await verifyHelper(checkout(), selected, files)
  mkdirSync(join(env.RUNNER_TEMP, 'dsh-plan'), { recursive: true })
  writeFileSync(artifact, data, { flag: 'wx' })
  output('digest', hash(data))
  output('key', `dsh-plan-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`)
  output('status', 'ready')
  note(
    'Proposed files on ' +
      base +
      '\n\n' +
      Object.keys(JSON.parse(data).files)
        .map((k) => '- ' + k)
        .join('\n'),
  )
}
async function verify() {
  const { exercise } = await import('./exercise.mjs')
  if (mode === 'candidate') applyPlan(root, approved(checkout()))
  const verdict = await exercise(checkout(), selection(), {
    mode,
    base,
    action: env.DSH_ACTION,
    root: join(env.RUNNER_TEMP, 'dsh-evidence'),
    summary: env.GITHUB_STEP_SUMMARY,
  }).catch((error) => {
    if (error?.code === 'DSH_WEB_HOST') output('verdict', 'web-host')
    throw error
  })
  output('verdict', verdict)
  note('DSH ' + mode + ' · ' + verdict)
  if (mode === 'candidate' && context.dryRun && verdict !== 'passed')
    throw new Error('Dry run found a candidate regression')
}
async function submit() {
  requireCheck(!context.dryRun, 'Dry runs never write a branch')
  const p = checkout()
  const result = await publish({
    project: p,
    git: api(),
    selected: selection(),
    base,
    run,
    candidate: env.DSH_VERDICT,
    files: approved(p),
  })
  output('number', result.number)
  output('review', result.review)
  note('Draft PR #' + result.number)
}
async function finish() {
  requireCheck(!context.dryRun, 'Dry runs never send notifications')
  const jobs = JSON.parse(env.DSH_JOBS)
  const result = outcome(jobs)
  const version = jobs.scan.outputs?.version || ''
  if (!result.hold) {
    const state = await notify(api(), { repo, version, run, ...result })
    note('DSH notifications · ' + state)
  }
  if (context.event === 'schedule') await monitor(api(), repo, (other) => heartbeat(other, env.GH_TOKEN))
  if (result.compatible) {
    const selected = JSON.parse(jobs.scan.outputs.selection)
    const file = join(env.RUNNER_TEMP, 'dsh-verified.json')
    writeFileSync(file, JSON.stringify({ repo, base, version, integrity: selected.integrity }))
    output('receipt', receiptName(selected, base))
  }
}

const commands = { scan, plan, current: verify, candidate: verify, publish: submit, notify: finish }
requireCheck(Object.hasOwn(commands, mode), 'Unknown operation')
await commands[mode]()
