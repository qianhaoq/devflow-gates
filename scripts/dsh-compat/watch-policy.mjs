import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import semver from 'semver'
import { parse } from 'yaml'
import { host, inventory, inspectRegistry, requireCheck, resolveTarget } from './policy.mjs'

export const repositories = {
  'qianhaoq/dota2.ai': {
    id: 1146738854,
    plugin: '@qianhaoq/dsh-dota2ai',
    manifest: 'packages/dsh/package.json',
    published: 'npm',
  },
  'qianhaoq/qh-dsh-dota-coach': {
    id: 1438776781,
    plugin: '@qianhaoq/dsh-dota-coach',
    manifest: 'packages/coach/package.json',
    exact: true,
  },
  'qianhaoq/qh-dsh-weixin': {
    id: 1435981972,
    plugin: '@qianhaoq/qh-dsh-weixin',
    manifest: 'package.json',
    exact: true,
  },
  'qianhaoq/MangaBabel': {
    id: 1519378838,
    plugin: 'dsh-mangababel',
    manifest: 'plugin/package.json',
    published: 'release',
  },
}

export const policyPath = '.github/dsh-compat.json'
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const sha = (value) => /^[0-9a-f]{40}$/.test(value)
export const branch = (version) => `automation/dsh-${version}`
export const marker = '<!-- dsh-watch:v1 -->'
export const bot = 'github-actions[bot]'
export const website = 'qianhaoq/dota2.ai'

// The app can only open PRs. The website has an owner-scoped publisher.
// Neither credential is passed to the approval job.
export function publisher(repo, user) {
  return repo === website
    ? user?.type === 'User' && user.id === 12046046 && user.login === 'qianhaoq'
    : user?.type === 'Bot' && user.id === 376362911 && user.login === 'qh-dsh-pr-publisher[bot]'
}

export function publication(pr) {
  const body = pr.body?.replaceAll('\r\n', '\n')
  if (!body?.startsWith(marker + '\n\n')) return null
  const match = /^<!-- dsh-auto:v1:(\d{1,18}):(\d{1,6}):([a-f0-9]{40}) -->\n\n/.exec(
    body.slice(marker.length + 2),
  )
  if (!match || match[3] !== pr.head.sha) return null
  return { id: match[1], attempt: match[2] }
}

// Actions records this digest in a job name on the original main run.
// Bind the exact published PR, including its initial description.
export function publicationDigest(repo, base, pr, selected) {
  return hash(
    JSON.stringify([
      repo,
      base,
      pr.number,
      pr.head.sha,
      pr.title,
      pr.body.replaceAll('\r\n', '\n'),
      selected.version,
      selected.integrity,
    ]),
  )
}

export function project(repo, root) {
  const profile = repositories[repo]
  requireCheck(Object.hasOwn(repositories, repo), 'Unsupported repository')
  const read = (file) => readFileSync(join(root, file), 'utf8')
  const policy = JSON.parse(read(policyPath))
  requireCheck(policy.manifest === profile.manifest, 'Unexpected manifest path')
  const manifest = JSON.parse(read(profile.manifest))
  requireCheck(manifest.name === profile.plugin, 'Unexpected plugin identity')
  if (profile.exact) requireCheck(manifest.engines.dsh === policy.baseline, 'Expected an exact host pin')
  const peers = manifest['dota2ai:release']?.peerDependencies ?? manifest.peerDependencies
  const workspace = profile.exact ? parse(read('pnpm-workspace.yaml')) : {}
  const sdk = inventory(policy, [JSON.parse(read('package.json')), manifest], workspace, {
    ...manifest,
    peerDependencies: peers,
  })
  return { repo, root, profile, policy, manifest, peers, sdk, read }
}

// A manual experiment can never turn into a write by passing a target or branch.
export function authorize({ repo, ref, event, base, target, dryRun, paused }) {
  requireCheck(
    Object.hasOwn(repositories, repo) && ref === 'refs/heads/main' && sha(base),
    'Only a pinned main checkout may run the watcher',
  )
  requireCheck(['schedule', 'workflow_dispatch'].includes(event), 'Unsupported event')
  requireCheck(typeof dryRun === 'boolean' && (dryRun || target === 'latest'), 'Only latest can be published')
  requireCheck(!paused, 'DSH updates are paused')
}

async function npm(resource) {
  const request = () =>
    fetch('https://registry.npmjs.org/' + resource, {
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    })
  const first = await request().catch(() => null)
  const response = first?.ok ? first : await request()
  requireCheck(response.ok, `npm HTTP ${response.status} for ${resource}`)
  return response.json()
}
export const registry = {
  tags: () => npm('-/package/@deepseek-ai%2fdsh/dist-tags'),
  version: (name, version) => npm(encodeURIComponent(name) + '/' + version),
  hostLock(selected) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-npm-'))
    try {
      writeFileSync(join(dir, 'package.json'), '{"private":true}')
      execFileSync(
        'npm',
        [
          'install',
          '--package-lock-only',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--save-exact',
          host + '@' + selected.version,
        ],
        {
          cwd: dir,
          timeout: 300000,
          env: { PATH: process.env.PATH, HOME: dir, npm_config_registry: 'https://registry.npmjs.org/' },
        },
      )
      const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'))).packages
      requireCheck(
        lock['node_modules/' + host]?.integrity === selected.integrity,
        'Registry changed resolving host',
      )
      return lock
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
}

export async function release(project, spec, provider = registry) {
  const { policy } = project
  const version = resolveTarget(spec, await provider.tags(), policy)
  const meta = await inspectRegistry([host], version, policy, provider.version, process.versions.node)
  return { version, integrity: meta.integrity }
}

// Resolve only companion pins that already exist. Never opt a release into
// alpha transitively or select an arbitrary major to make installation pass.
export async function dependencies(project, selected, provider = registry) {
  const { sdk, policy } = project
  const packages = new Map()
  const meta = await inspectRegistry(
    sdk.packages,
    selected.version,
    policy,
    async (name, version) => {
      const item = await provider.version(name, version)
      packages.set(name, item)
      return item
    },
    process.versions.node,
  )
  requireCheck(meta.integrity === selected.integrity, 'Host changed during discovery')
  const companions = {}
  if (!Object.keys(sdk.companionPins).length) return companions
  const lock = await provider.hostLock(selected)
  for (const [name, pin] of Object.entries(sdk.companionPins)) {
    // npm can resolve a different patch than the lowest version allowed by
    // a peer range. Follow the host's actual installation, including on rc.
    const actual = lock['node_modules/' + name]
    const version = actual?.version
    requireCheck(semver.valid(version), 'Missing companion in the npm host')
    const ranges = [...packages.values()]
      .flatMap((p) => [p.dependencies?.[name], p.peerDependencies?.[name]])
      .filter(Boolean)
    requireCheck(
      ranges.every((range) => semver.satisfies(version, range)),
      'No common host companion for ' + name,
    )
    if (pin === version) continue
    requireCheck(
      semver.major(version) === semver.major(pin) &&
        semver.gt(version, pin) &&
        (!semver.prerelease(version) ||
          semver.prerelease(version)[0] === semver.prerelease(selected.version)?.[0]),
      'Unsupported companion channel or major version',
    )
    const item = await provider.version(name, version)
    requireCheck(
      item?.name === name &&
        item.version === version &&
        /^sha512-[\w+/]{86}==$/.test(item.dist?.integrity) &&
        item.dist.integrity === actual.integrity,
      'Invalid companion release',
    )
    companions[name] = version
  }
  return companions
}

export function accepts({ manifest, peers }, version) {
  const supports = (range) => semver.satisfies(version, range, { includePrerelease: true })
  return (
    supports(manifest.engines.dsh) &&
    Object.entries(peers ?? {}).every(
      ([name, range]) => (!name.startsWith(host + '-') && name !== host) || supports(range),
    )
  )
}

// The owner's plugin release PR updates install commands on one reserved
// branch. It never owns an automation/dsh-<host-version> upgrade.
function isCommandSync(pr, repo) {
  return (
    repo === 'qianhaoq/dota2.ai' &&
    pr.head.ref === 'automation/dsh-command-version' &&
    pr.user?.type === 'User' &&
    pr.user.login === 'qianhaoq' &&
    pr.user.id === 12046046
  )
}

export function pending(pulls, repo, target) {
  const owned = pulls.filter(
    (pr) =>
      pr.base.ref === 'main' &&
      pr.head.repo?.full_name === repo &&
      pr.head.ref.startsWith('automation/dsh-') &&
      pr.state === 'open' &&
      !isCommandSync(pr, repo),
  )
  if (!owned.length) return null
  const [pr] = owned
  const version = pr.head.ref.slice('automation/dsh-'.length)
  const ready = publisher(repo, pr.user) && publication(pr)
  if (
    owned.length !== 1 ||
    (!ready && pr.user?.login !== bot) ||
    !pr.body?.includes(marker) ||
    !semver.valid(version)
  )
    return { action: 'blocked', reason: 'branch-conflict', pr: pr.number }
  if (pr.head.ref !== branch(target)) return { action: 'blocked', reason: 'upgrade-queued', pr: pr.number }
  if (pr.body.includes('<!-- dsh-review-required -->'))
    return { action: 'blocked', reason: 'review-required', pr: pr.number }
  return { action: ready ? 'integrate' : 'pending', pr: pr.number, head: pr.head.sha }
}

// Only a registry change can open an upgrade. Re-runs of successful range tests
// use a receipt tied to both the exact release bytes and the default branch SHA.
export const receiptName = ({ version, integrity }, base) =>
  `dsh-verified-${version}-${hash(integrity)}-${base}`

export async function decide(project, context, git, provider = registry) {
  authorize(context)
  const { repo, target, dryRun, base } = context
  const selected = await release(project, target, provider)
  const { version, integrity } = selected
  const { baseline } = project.policy
  const common = { version, integrity, baseline }
  if (!dryRun) {
    const active = pending(await git.openPulls(), repo, version)
    if (active) {
      if (active.action === 'integrate' && !context.autoMerge)
        return { ...common, action: 'blocked', reason: 'review-required', pr: active.pr }
      if (active.action === 'pending' && (await git.redChecks(active.head)))
        return { ...common, action: 'blocked', reason: 'pr-checks', pr: active.pr }
      if (active.action === 'pending' && context.autoMerge)
        return { ...common, action: 'blocked', reason: 'review-required', pr: active.pr }
      return { ...common, ...active }
    }
    const last = await git.lastVerified()
    if (last) {
      requireCheck(semver.gte(version, last.version), 'npm rolled back a verified release')
      if (last.version === version)
        requireCheck(last.hash === hash(integrity), 'Previously verified bytes changed')
      if (last.version === version && last.base === base) return { ...common, action: 'verified' }
    }
    if (version === baseline) return { ...common, action: 'current' }
    const previous = await git.previousPull(branch(version))
    if (previous) return { ...common, action: 'blocked', reason: 'previously-closed', pr: previous.number }
  }
  if (semver.lte(version, baseline)) return { ...common, action: 'replay' }
  const companions = await dependencies(project, selected, provider)
  const action = accepts(project, version) ? 'probe' : 'upgrade'
  return { ...common, action, companions }
}
