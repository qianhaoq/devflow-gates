import semver from 'semver'

export const host = '@deepseek-ai/dsh'
const dshPackage = /^@deepseek-ai\/dsh(?:-[a-z0-9-]+)?$/
const companions = ['@deepseek-ai/cordis', '@deepseek-ai/schemastery']
const integrity = /^sha512-[\w+/]{86}==$/
const exact = /^\d+\.\d+\.\d+(?:-(?:rc|alpha)\.\d+)?$/

export function requireCheck(ok, message) {
  if (!ok) throw new Error(message)
}

export function resolveTarget(spec, tags, policy) {
  const { baseline, baselineIntegrity, checks } = policy
  requireCheck(semver.valid(baseline) && exact.test(baseline) && integrity.test(baselineIntegrity), 'Invalid baseline or npm integrity pin')
  requireCheck(Array.isArray(checks) && checks.length && checks.every(c => typeof c === 'string' && /^[a-z][a-z0-9-]*$/.test(c)) &&
    new Set(checks).size === checks.length, 'Expected a non-empty list of distinct smoke checks')
  const version = spec === 'baseline' ? baseline : ['latest', 'alpha'].includes(spec) ? tags[spec] : spec
  requireCheck(typeof version === 'string' && exact.test(version) && semver.valid(version), 'Expected an exact DSH release, RC or alpha')
  // Manual exact versions can replay historical failures. A moving tag must never roll back a pin.
  if (['latest', 'alpha'].includes(spec)) {
    requireCheck(semver.gte(version, baseline), 'Registry tag moved behind the baseline')
    requireCheck((spec === 'alpha') === version.includes('-alpha.'), 'Unexpected release channel')
  }
  return version
}

// Source SDK pins describe how this artifact was built. Only its shipped requirements
// decide whether a different runtime can load it.
export function inventory(policy, manifests, workspace, packed) {
  const packages = new Set([host, '@deepseek-ai/dsh-app-boot'])
  const pins = {}
  const companionPins = {}
  const addPins = entries => {
    for (const [name, version] of Object.entries(entries ?? {})) {
      if (companions.includes(name)) {
        requireCheck(semver.valid(version) && (!companionPins[name] || companionPins[name] === version), `Check exact companion pin for ${name}`)
        companionPins[name] = version
      }
      if (!dshPackage.test(name)) continue
      requireCheck(version === policy.baseline, `Mixed SDK pin for ${name}`)
      packages.add(name)
      pins[name] = version
    }
  }
  for (const manifest of manifests) {
    addPins(manifest.devDependencies)
    addPins(manifest.dependencies)
    addPins(manifest.optionalDependencies)
  }
  addPins(workspace.overrides)
  const buildApprovals = Object.entries(workspace.allowBuilds ?? {}).filter(([key, enabled]) =>
    enabled === true && key.startsWith('@deepseek-ai/dsh-')).map(([key]) => key)
  for (const key of buildApprovals) {
    const name = key.slice(0, key.lastIndexOf('@'))
    requireCheck(dshPackage.test(name) && key === `${name}@${policy.baseline}`, 'Review stale or unpinned DSH build approval')
    packages.add(name)
  }
  for (const name of [...Object.keys(packed.peerDependencies ?? {}), ...Object.keys(packed.dependencies ?? {}),
    ...(packed.dsh?.client?.inject ?? [])]) {
    if (dshPackage.test(name)) packages.add(name)
  }
  return { packages: [...packages].sort(), pins, companionPins, buildApprovals }
}

export async function inspectRegistry(names, version, policy, read, nodeVersion = process.versions.node, companionPins = {}) {
  const releases = {}
  for (let i = 0; i < names.length; i += 6) {
    await Promise.all(names.slice(i, i + 6).map(async name => {
      const item = await read(name, version)
      requireCheck(item?.name === name && item.version === version && integrity.test(item.dist?.integrity),
        `Missing or incomplete registry version for ${name}@${version}`)
      if (item.engines?.node) requireCheck(semver.satisfies(nodeVersion, item.engines.node), `Node ${nodeVersion} does not satisfy ${name} ${item.engines.node}`)
      for (const [peer, pin] of Object.entries(companionPins)) {
        const range = item.peerDependencies?.[peer] ?? item.dependencies?.[peer]
        if (range) requireCheck(semver.satisfies(pin, range), `${name} requires ${peer}@${range}, found ${pin}`)
      }
      releases[name] = item
    }))
  }
  const digest = releases[host].dist.integrity
  if (version === policy.baseline) requireCheck(digest === policy.baselineIntegrity, 'Host integrity changed at the pinned version')
  return {
    integrity: digest,
    versions: Object.fromEntries(names.map(name => [name, releases[name].version])),
    installScripts: names.filter(name => ['preinstall', 'install', 'postinstall'].some(k => releases[name].scripts?.[k])),
  }
}

export function checkDelivery(manifest, target, installed, evaluate) {
  const { engines = {}, peerDependencies = {} } = manifest
  requireCheck(engines.dsh && !evaluate(manifest, {}, target), 'DSH rejected the delivered engines.dsh declaration')
  if (engines.node) requireCheck(semver.satisfies(process.versions.node, engines.node), 'Plugin requires a different Node runtime')
  // DSH prioritizes engines.dsh. Check the peers separately so a stale peer cannot hide behind it.
  for (const [name, range] of Object.entries(peerDependencies)) {
    if (!dshPackage.test(name) && !companions.includes(name)) continue
    const supplied = installed(name)
    requireCheck(supplied && semver.satisfies(supplied, range, { includePrerelease: true }), `Unsatisfied host peer ${name}@${range}`)
  }
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    if (dshPackage.test(name)) requireCheck(version === target, `Bundled SDK differs from runtime: ${name}`)
  }
}

export function verifyHead(report, current) {
  requireCheck(/^[0-9a-f]{40}$/.test(current) && report.sha === current, 'PR head changed or was unavailable')
}

export function validateEvidence(report, receipt, actual) {
  requireCheck(report.status === 'prepared' && report.sha === actual.sha && report.sha === actual.expectedSha, 'Stale or unprepared source revision')
  requireCheck(report.archiveSha256 === actual.archiveSha256, 'Archive changed during the probe')
  requireCheck(actual.host === report.target && receipt?.host === report.target, 'Smoke used a different DSH binary')
  requireCheck(Array.isArray(receipt.checks) && receipt.checks.length === report.requiredChecks.length &&
    report.requiredChecks.every(name => receipt.checks.includes(name)),
    'Mandatory smoke case missing or skipped')
}
