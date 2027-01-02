import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { checkTag, inspectRelease, reconcileRelease } from './coach-release.mjs'
import { coach, targets } from './policy.mjs'

const version = '0.6.5',
  sha = 'a'.repeat(40),
  tag = 'v' + version
const bot = { login: 'github-actions[bot]', id: 41898282 }
const uploadBase = 'https://uploads.github.com/repos/' + coach + '/releases/42/assets'
const files = new Map(
  [
    ...Object.keys(targets).flatMap((key) => [
      `qh-dsh-dota-coach-${version}-${key}.tgz`,
      'dota-extract-' + key + (key === 'windows-x64' ? '.exe' : ''),
    ]),
    'SHA256SUMS',
  ].map((name) => [
    name,
    {
      path: 'incoming/' + name,
      size: 512,
      digest: 'sha256:' + createHash('sha256').update(name).digest('hex'),
    },
  ]),
)
const assets = [...files].map(([name, { size, digest }], i) => ({
  name,
  id: i + 1,
  size,
  digest,
  state: 'uploaded',
  uploader: bot,
}))
const record = (patch = {}) =>
  structuredClone({
    id: 42,
    tag_name: tag,
    target_commitish: sha,
    author: bot,
    prerelease: false,
    draft: true,
    assets: [],
    upload_url: uploadBase + '{?name,label}',
    ...patch,
  })

function fixture(initial = null) {
  const db = { release: initial, tag: initial && !initial.draft ? sha : null, changes: [], failAfter: -1 }
  const api = async (method, path, data) => {
    if (method === 'GET') {
      if (path === 'git/ref/tags/' + tag) return db.tag ? { object: { type: 'commit', sha: db.tag } } : null
      if (path === 'releases?per_page=100&page=1')
        return Array.from({ length: 100 }, (_, i) => ({ tag_name: 'v1.0.' + i }))
      if (path === 'releases?per_page=100&page=2') return db.release ? [structuredClone(db.release)] : []
      if (path === 'releases/42') return structuredClone(db.release)
      if (path === 'releases/assets/1') return structuredClone(db.recheck ?? db.release.assets[0])
      assert.fail('unexpected read ' + path)
    }
    db.changes.push([method, path])
    if (method === 'POST' && path === 'releases') {
      assert.equal(db.release, null)
      assert.deepEqual(data, {
        tag_name: tag,
        target_commitish: sha,
        draft: true,
        prerelease: false,
        name: 'DSH Dota Coach ' + tag,
        body: 'notes',
      })
      db.release = record()
    } else if (method === 'PATCH' && path === 'releases/42') {
      assert.deepEqual(data, { draft: false })
      assert(db.release.draft)
      assert.equal(db.release.assets.length, 9)
      db.release.draft = false
      db.tag = sha
    } else if (method === 'DELETE' && path === 'releases/assets/1') {
      assert.equal(db.release.assets[0].state, 'starter')
      db.release.assets.shift()
      return null
    } else assert.fail('unexpected mutation ' + path)
    return structuredClone(db.release)
  }
  const upload = async (url, file) => {
    if (db.release.assets.length === db.failAfter) throw new Error('network interrupted')
    const name = file.path.split('/').at(-1)
    assert.equal(url, uploadBase + '?name=' + name)
    assert(!db.release.assets.some((a) => a.name === name))
    db.changes.push(['upload', name])
    const saved = structuredClone(assets.find((a) => a.name === name))
    db.release.assets.push(saved)
    return saved
  }
  db.run = () => reconcileRelease({ version, sha, notes: 'notes', files }, api, upload)
  return db
}

test('recover an interrupted draft without re-uploading completed assets or creating another tag', async () => {
  const db = fixture()
  db.failAfter = 4
  await assert.rejects(db.run(), /network interrupted/)
  assert.equal(db.tag, null)
  assert.equal(db.release.assets.length, 4)
  assert(inspectRelease(db.release, version, sha).incomplete)
  db.failAfter = -1
  const result = await db.run()
  assert.equal(result, 'https://github.com/' + coach + '/releases/tag/' + tag)
  assert(!inspectRelease(db.release, version, sha).incomplete)
  assert.equal(db.tag, sha)
  assert.deepEqual(db.changes, [
    ['POST', 'releases'],
    ...[...files.keys()].map((n) => ['upload', n]),
    ['PATCH', 'releases/42'],
  ])
  db.changes = []
  await db.run()
  assert.deepEqual(db.changes, [])
})

test('complete an already uploaded draft, or add only a missing public asset', async () => {
  const draft = fixture(record({ assets }))
  await draft.run()
  assert.deepEqual(draft.changes, [['PATCH', 'releases/42']])
  const partial = fixture(record({ assets: assets.slice(0, -1), draft: false }))
  assert(inspectRelease(partial.release, version, sha).incomplete)
  await partial.run()
  assert.deepEqual(partial.changes, [['upload', 'SHA256SUMS']])
})

test('remove only rechecked zero-byte bot starter placeholders', async () => {
  const pending = () =>
    record({ assets: [{ ...assets[0], state: 'starter', size: 0, digest: null }, ...assets.slice(1)] })
  const db = fixture(pending())
  await db.run()
  assert.deepEqual(db.changes, [
    ['DELETE', 'releases/assets/1'],
    ['upload', assets[0].name],
    ['PATCH', 'releases/42'],
  ])
  for (const recheck of [
    assets[0],
    { ...pending().assets[0], size: 1 },
    { ...pending().assets[0], uploader: { login: 'owner' } },
  ]) {
    const other = fixture(pending())
    other.recheck = recheck
    await assert.rejects(other.run(), /Starter changed/)
    assert.deepEqual(other.changes, [])
  }
})

test('stop without mutations on an unexpected release, tag, upload host or existing bytes', async () => {
  for (const patch of [
    { author: { ...bot, id: 1 } },
    { target_commitish: 'b'.repeat(40) },
    { prerelease: true },
    { immutable: true },
    { upload_url: 'https://example.org/upload' },
    { assets: [assets[0], assets[0]] },
    { assets: [{ ...assets[0], name: 'other' }] },
    { assets: [{ ...assets[0], size: 0 }] },
    { assets: [{ ...assets[0], digest: assets[1].digest }] },
  ]) {
    const db = fixture(record(patch))
    await assert.rejects(db.run())
    assert.deepEqual(db.changes, [])
  }
  const other = fixture(record())
  other.tag = 'f'.repeat(40)
  await assert.rejects(other.run(), /Tag does not point/)
  assert.deepEqual(other.changes, [])
})

test('a current public release needs a matching tag even when the asset list is complete', async () => {
  const ok = async (method, route) => {
    assert.equal(method, 'GET')
    assert.equal(route, 'git/ref/tags/' + tag)
    return { object: { type: 'commit', sha } }
  }
  await checkTag(version, sha, ok)
  await assert.rejects(
    checkTag(version, sha, () => null),
    /Missing/,
  )
  await assert.rejects(
    checkTag(version, sha, () => ({ object: { type: 'tag', sha } })),
    /non-commit/,
  )
})
