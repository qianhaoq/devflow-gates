#!/usr/bin/env bash
# Read-only runner, checked out at the caller's SHA. No OIDC or repository writes.
set -euo pipefail
mkdir -p out probe/packages
cd plugin
case "$GITHUB_REPOSITORY" in
  qianhaoq/qh-dsh-dota-coach)
    pnpm install --frozen-lockfile
    pnpm check
    (cd packages/coach/go && go test ./...)
    node ../gates/scripts/dsh-release/stage.mjs
    pnpm pack:release --npm
    pnpm exec tsx scripts/installed-smoke.ts
    pnpm exec tsx scripts/npm-smoke.ts
    cp "dist/$DSH_PLATFORM.tgz" dist/qh-dsh-dota-coach-*.tgz dist/dota-extract-* dist/SHA256SUMS-* ../out/
    if [[ $DSH_PLATFORM != linux-x64 ]]; then exit 0; fi
    cp dist/plugin.tgz ../out/
    cp dist/qh-dsh-dota-coach-*.tgz ../probe/packages/
    pnpm exec playwright install --with-deps chromium
    pnpm test:ui
    ;;
  qianhaoq/qh-dsh-weixin)
    pnpm install --frozen-lockfile
    pnpm check
    node ../gates/scripts/dsh-release/stage.mjs
    cp ../out/plugin.tgz ../probe/packages/
    ;;
  qianhaoq/MangaBabel)
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
    npm run check
    npm test
    npm run build
    cp LICENSE plugin/
    node ../gates/scripts/dsh-release/stage.mjs
    cp ../out/plugin.tgz ../probe/packages/
    ;;
  *) exit 1 ;;
esac
# On Linux use the same pinned registry verification and isolated DSH contract
# as the adaptation gate. Coach tests the offline bundle AND its split npm pair.
export DSH_RUN_DIR="$GITHUB_WORKSPACE/probe" DSH_HEAD_SHA="$GITHUB_SHA"
export DSH_TARGET="$DSH_HOST" DSH_EXPECTED_INTEGRITY="$DSH_INTEGRITY"
probe="$GITHUB_WORKSPACE/gates/scripts/dsh-compat/probe.mjs"
node "$probe" prepare
bash "$(dirname "$probe")/offline.sh" "$probe"
node "$probe" summary
