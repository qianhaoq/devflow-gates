// Offline uploads may fail after the npm release is immutable. A fresh run
// must resume the same bot release and must never clobber an uploaded file.
import assert from 'node:assert/strict'
import { createReadStream, statSync } from 'node:fs'
import { basename } from 'node:path'
import { createHash } from 'node:crypto'
import { coach, targets } from './policy.mjs'

const isBot = (user) => user?.id === 41898282 && user.login === 'github-actions[bot]'
const id = (value) => {
  assert(Number.isSafeInteger(value) && value > 0)
  return value
}
function expectedNames(version) {
  return [
    ...Object.keys(targets).flatMap((key) => [
      `qh-dsh-dota-coach-${version}-${key}.tgz`,
      'dota-extract-' + key + (key.startsWith('windows-') ? '.exe' : ''),
    ]),
    'SHA256SUMS',
  ]
}
function emptyStarter(asset) {
  return asset.state === 'starter' && asset.size === 0 && isBot(asset.uploader)
}

// This is also used from the read-only planning job. A 404 there can mean
// that the tag is backed only by a draft, invisible without push access.
export function inspectRelease(record, version, sha, files) {
  const missing = new Set(expectedNames(version))
  id(record.id)
  assert.equal(record.tag_name, 'v' + version)
  assert.equal(record.target_commitish, sha)
  assert.equal(record.prerelease, false)
  assert.equal(typeof record.draft, 'boolean')
  assert(isBot(record.author), 'Unexpected release owner')
  const starters = []
  for (const asset of record.assets) {
    assert(missing.delete(asset.name), 'Duplicate or unexpected release asset')
    if (emptyStarter(asset)) {
      id(asset.id)
      starters.push(asset)
      continue
    }
    assert.equal(asset.state, 'uploaded')
    assert(asset.size > 0)
    assert.match(asset.digest, /^sha256:[0-9a-f]{64}$/)
    if (files) {
      const expected = files.get(asset.name)
      assert.equal(asset.size, expected.size, 'Asset size mismatch')
      assert.equal(asset.digest, expected.digest, 'Asset digest mismatch')
    }
  }
  const incomplete = record.draft || missing.size > 0 || starters.length > 0
  if (incomplete) assert(!record.immutable, 'Cannot repair an immutable release')
  return { incomplete, missing, starters }
}

export async function describeFiles(paths) {
  const files = new Map()
  for (const path of paths) {
    const name = basename(path)
    assert(!files.has(name))
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    files.set(name, { path, size: statSync(path).size, digest: 'sha256:' + hash.digest('hex') })
  }
  return files
}

export async function checkTag(version, sha, api, required = true) {
  const ref = await api('GET', 'git/ref/tags/v' + version)
  if (!ref && !required) return
  assert.equal(ref?.object?.type, 'commit', 'Missing or non-commit Coach tag')
  assert.equal(ref.object.sha, sha, 'Tag does not point at the original build')
}

export async function reconcileRelease({ version, sha, notes, files }, api, upload) {
  assert.deepEqual(new Set(files.keys()), new Set(expectedNames(version)))
  const tag = 'v' + version
  await checkTag(version, sha, api, false)
  // The tag endpoint only returns published releases. With contents:write
  // the list also includes drafts created before an interrupted upload.
  const matches = []
  for (let page = 1; ; page++) {
    const list = await api('GET', 'releases?per_page=100&page=' + page)
    matches.push(...list.filter((r) => r.tag_name === tag))
    if (list.length < 100) break
  }
  assert(matches.length <= 1, 'Ambiguous Coach release')
  const record =
    matches[0] ??
    (await api('POST', 'releases', {
      tag_name: tag,
      target_commitish: sha,
      draft: true,
      prerelease: false,
      name: 'DSH Dota Coach ' + tag,
      body: notes,
    }))
  const route = 'releases/' + id(record.id)
  const { missing, starters } = inspectRelease(record, version, sha, files)
  const uploadUrl = 'https://uploads.github.com/repos/' + coach + '/' + route + '/assets'
  assert.equal(record.upload_url, uploadUrl + '{?name,label}')
  // GitHub documents an empty starter after an upstream 502. Recheck the
  // individual placeholder immediately before removing it. Never replace
  // completed bytes, even when a filename matches.
  for (const asset of starters) {
    const resource = 'releases/assets/' + id(asset.id)
    const fresh = await api('GET', resource)
    assert(fresh?.id === asset.id && fresh.name === asset.name && emptyStarter(fresh), 'Starter changed')
    await api('DELETE', resource)
    missing.add(asset.name)
  }
  for (const [name, file] of files)
    if (missing.has(name)) {
      const saved = await upload(uploadUrl + '?name=' + encodeURIComponent(name), file)
      assert.equal(saved.name, name)
      assert.equal(saved.state, 'uploaded')
      assert.equal(saved.size, file.size)
      assert.equal(saved.digest, file.digest)
    }
  let complete = await api('GET', route)
  assert.equal(complete.id, record.id)
  const final = inspectRelease(complete, version, sha, files)
  assert(!final.missing.size && !final.starters.length, 'Incomplete release after upload')
  if (complete.draft) {
    await checkTag(version, sha, api, false)
    complete = await api('PATCH', route, { draft: false })
    assert.equal(complete.id, record.id)
    assert(!inspectRelease(complete, version, sha, files).incomplete)
  }
  await checkTag(version, sha, api)
  return 'https://github.com/' + coach + '/releases/tag/' + tag
}

async function send(url, options) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(240_000),
    headers: {
      authorization: 'Bearer ' + process.env.GH_TOKEN,
      accept: 'application/vnd.github+json',
      ...options.headers,
    },
  })
  if (response.status === 404 && options.method === 'GET' && url.includes('/git/ref/tags/')) return null
  assert(response.ok, 'GitHub release ' + options.method + ' HTTP ' + response.status)
  return response.status === 204 ? null : response.json()
}
export function github(method, route, data) {
  return send('https://api.github.com/repos/' + coach + '/' + route, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  })
}
export function uploadAsset(url, file) {
  return send(url, {
    method: 'POST',
    duplex: 'half',
    body: createReadStream(file.path),
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(file.size) },
  })
}
