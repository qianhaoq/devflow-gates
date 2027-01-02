// Read-only Linux runner. Never call this module from the branch writer.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { parse } from 'yaml'
import { requireCheck } from './policy.mjs'
import { hash, registry } from './watch-policy.mjs'

const directory = dirname(fileURLToPath(import.meta.url))
const probe = join(directory, 'probe.mjs')
const json = (path) => JSON.parse(readFileSync(path))
const cleanEnv = () =>
  Object.fromEntries(
    ['PATH', 'HOME', 'TMPDIR', 'LANG', 'CI', 'GOROOT', 'GOPATH', 'JAVA_HOME']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  )

async function publicFile(url, redirects = 'error') {
  const headers =
    url.startsWith('https://api.github.com/repos/') && process.env.GH_TOKEN
      ? { authorization: 'Bearer ' + process.env.GH_TOKEN }
      : {}
  const response = await fetch(url, { headers, redirect: redirects, signal: AbortSignal.timeout(60000) })
  requireCheck(response.ok, 'Published artifact HTTP ' + response.status)
  return Buffer.from(await response.arrayBuffer())
}

function built(folder) {
  const names = readdirSync(folder).filter((f) => f.endsWith('.tgz'))
  requireCheck(names.length === 1, 'Expected exactly one built archive')
  return { path: join(folder, names[0]) }
}

export async function shipped(project, folder) {
  const { profile, repo } = project
  let data, version
  // MangaBabel switches once the independent plugin is bootstrapped. Do
  // not turn a registry outage into a fallback to an older desktop bundle.
  if (profile.published === 'npm' ||
      (profile.published === 'release' && process.env.DSH_NPM_ENABLED === 'true')) {
    const p = await registry.version(profile.plugin, 'latest')
    requireCheck(
      p.name === profile.plugin &&
        semver.valid(p.version) &&
        p.dist.tarball.startsWith('https://registry.npmjs.org/'),
      'Unexpected npm release',
    )
    data = await publicFile(p.dist.tarball)
    requireCheck(
      'sha512-' + createHash('sha512').update(data).digest('base64') === p.dist.integrity,
      'Published npm integrity mismatch',
    )
    version = p.version
  } else if (profile.published === 'release') {
    const release = JSON.parse(await publicFile(`https://api.github.com/repos/${repo}/releases/latest`))
    const matches = release.assets.filter((a) => /^dsh-mangababel-\d+\.\d+\.\d+\.tgz$/.test(a.name))
    requireCheck(matches.length === 1, 'Missing or ambiguous published plugin')
    const [asset] = matches
    requireCheck(
      asset.browser_download_url.startsWith(`https://github.com/${repo}/releases/download/`),
      'Unexpected release URL',
    )
    data = await publicFile(asset.browser_download_url, 'follow')
    requireCheck('sha256:' + hash(data) === asset.digest, 'Published GitHub artifact digest mismatch')
    version = asset.name.slice('dsh-mangababel-'.length, -4)
  } else {
    return built(folder)
  }
  const path = join(folder, 'released.tgz')
  writeFileSync(path, data)
  return { path, version, digest: hash(data) }
}

export async function compare(action, test) {
  if (action === 'replay') {
    requireCheck((await test('replay')) === 'complete', 'Manual replay failed')
    return 'compatible'
  }
  if (action === 'probe') {
    const result = await test('target')
    if (result === 'complete') return 'compatible'
    requireCheck(['smoke', 'declaration'].includes(result), 'Target preflight failed')
  } else requireCheck(action === 'upgrade', 'Unexpected comparison mode')
  requireCheck(
    (await test('baseline')) === 'complete',
    'The unchanged baseline failed. Do not file a speculative patch.',
  )
  if (action === 'probe') {
    const repeated = await test('repeat')
    if (repeated === 'complete') return 'compatible'
    requireCheck(['smoke', 'declaration'].includes(repeated), 'Inconclusive target replay')
  }
  return 'adapt'
}

function execute(cwd, command, args, extra = {}, timeout = 900000) {
  const result = spawnSync(command, args, {
    cwd,
    timeout,
    stdio: 'inherit',
    env: { ...cleanEnv(), ...extra },
  })
  requireCheck(!result.error && !result.signal, 'Tool failed to start or timed out')
  return result.status === 0
}

export async function exercise(project, selected, { mode, action, base, root, summary }) {
  const { repo, read, policy, root: cwd } = project
  const candidate = mode === 'candidate'
  const build = parse(read('.github/workflows/dsh-compat.yml')).jobs.dsh.with.build_command
  requireCheck(
    typeof build === 'string' && build.trim() && !build.includes('${{'),
    'Expected a literal read-only build command',
  )
  const pack = join(root, 'build')
  mkdirSync(pack, { recursive: true })
  const published = !candidate && project.profile.published ? await shipped(project, root) : null
  delete process.env.GH_TOKEN
  if (!execute(cwd, 'bash', ['-euo', 'pipefail', '-c', build], { DSH_PACK_DIR: pack })) {
    requireCheck(candidate, 'Could not build the unchanged source')
    return 'build'
  }
  // Exact-pin plugins use the checkout's production packer. Products with
  // ranges replay the public artifact first, with its independent digest.
  const archive = published ?? built(pack)
  const test = (label) => {
    const control = label === 'baseline'
    const run = join(root, label)
    mkdirSync(join(run, 'packages'), { recursive: true })
    copyFileSync(archive.path, join(run, 'packages', 'plugin.tgz'))
    const env = {
      DSH_RUN_DIR: run,
      DSH_HEAD_SHA: base,
      GITHUB_REPOSITORY: repo,
      DSH_TARGET: control ? policy.baseline : selected.version,
      DSH_EXPECTED_INTEGRITY: control ? policy.baselineIntegrity : selected.integrity,
      ...(archive.version ? { DSH_RELEASE_VERSION: archive.version, DSH_RELEASE_SHA256: archive.digest } : {}),
    }
    const prepared = execute(cwd, process.execPath, [probe, 'prepare'], env)
    const smoked = prepared && execute(cwd, 'bash', [join(directory, 'offline.sh'), probe], env)
    const file = join(run, 'report.json')
    requireCheck(existsSync(file), 'Missing probe report')
    const report = json(file)
    const ok = execute(cwd, process.execPath, [probe, 'summary'], { ...env, GITHUB_STEP_SUMMARY: summary })
    if (
      smoked &&
      ok &&
      report.status === 'passed' &&
      report.stage === 'complete' &&
      report.sha === base &&
      report.actualHost === env.DSH_TARGET &&
      report.archiveSha256 === hash(readFileSync(archive.path))
    )
      return 'complete'
    if (report.status === 'failed' && report.stage === 'web-host' && repo === 'qianhaoq/dota2.ai') {
      throw Object.assign(new Error('An empty DSH web profile failed before installing the plugin'), {
        code: 'DSH_WEB_HOST',
      })
    }
    // A failed namespace setup, timeout or missing receipt with no final
    // report is infrastructure, never evidence that the plugin needs changes.
    requireCheck(
      report.status === 'failed' && ['declaration', 'smoke'].includes(report.stage),
      'Unable to evaluate the host or the plugin in isolation',
    )
    return report.stage
  }
  if (!candidate) return compare(action, test)
  const stage = test('candidate')
  if (stage !== 'complete') return stage
  if (project.profile.exact && !execute(cwd, 'pnpm', ['check'])) return 'tests'
  if (repo === 'qianhaoq/qh-dsh-dota-coach' && !execute(join(cwd, 'packages/coach/go'), 'go', ['test', './...']))
    return 'tests'
  if (
    repo === 'qianhaoq/dota2.ai' &&
    !execute(cwd, 'npx', [
      '--no-install',
      'vitest',
      'run',
      'packages/dsh/test',
      'src/utils/dshReleaseMeta.test.ts',
      'src/utils/readmeFacts.test.ts',
    ])
  )
    return 'tests'
  return 'passed'
}
