import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { coach, names, targets } from './policy.mjs'

function digest(path, algorithm = 'sha256', encoding = 'hex') {
  assert(lstatSync(path).isFile())
  return createHash(algorithm).update(readFileSync(path)).digest(encoding)
}
function manifest(file) {
  return JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' }))
}
export function verifyPackage(p, { repo, name, version, stamp, target }) {
  assert.equal(p.name, name)
  assert.equal(p.version, version)
  assert.equal(p.repository?.url, 'git+https://github.com/' + repo + '.git')
  assert.deepEqual(p.dshRelease, stamp)
  assert(!p.private && !p.scripts && !p.publishConfig, 'Unexpected publish or install hooks')
  if (target) {
    const [os, cpu] = target.split('-')
    assert.deepEqual(p.os, [os === 'windows' ? 'win32' : os])
    assert.deepEqual(p.cpu, [cpu])
    assert(p.bundleDependencies.includes('@memtensor/memos-local-plugin'))
  } else {
    assert.equal(p.dsh?.bundle?.patch, './cordis.patch.yml')
    assert(p.engines.dsh)
    if (repo === coach) {
      assert.equal(p.engines.dsh, stamp.host)
      assert.deepEqual(p.optionalDependencies, Object.fromEntries(names(name).map((n) => [n, version])))
    }
  }
}

// Inspect metadata without installing, extracting or executing product code.
// Do the entire preflight before the first write. The bundle goes last.
export function archives(folder, { repo, plugin, version, stamp }) {
  const packages = []
  const add = (label, name, target) => {
    const path = join(folder, label + '.tgz')
    const integrity = 'sha512-' + digest(path, 'sha512', 'base64')
    verifyPackage(manifest(path), { repo, name, version, stamp, target })
    packages.push({ path, integrity, name, version })
  }
  if (repo === coach) for (const target of Object.keys(targets)) add(target, plugin + '-' + target, target)
  add('plugin', plugin)
  return packages
}
export function offlineFiles(folder, { plugin, version, stamp }) {
  const paths = []
  const sums = []
  for (const key of Object.keys(targets)) {
    const archive = `qh-dsh-dota-coach-${version}-${key}.tgz`
    const bin = 'dota-extract-' + key + (key.startsWith('windows-') ? '.exe' : '')
    const p = manifest(join(folder, archive))
    assert.equal(p.name, plugin)
    assert.equal(p.version, version)
    assert.deepEqual(p.dshRelease, stamp)
    const lines = [archive, bin]
      .map((file) => {
        const path = join(folder, file)
        paths.push(path)
        return digest(path) + '  ' + file + '\n'
      })
      .join('')
    assert.equal(readFileSync(join(folder, 'SHA256SUMS-' + key), 'utf8'), lines)
    sums.push(lines)
  }
  const path = join(folder, 'SHA256SUMS')
  writeFileSync(path, sums.join(''), { flag: 'wx' })
  return [...paths, path]
}
