#!/usr/bin/env bash
set -euo pipefail
artifacts="$(cd "$1" && pwd)"
test_file=src/auto-reply/zz-binding-upgrade.e2e.test.ts
work="$(mktemp -d)"
account="$work/matrix/accounts/default/matrix-qa.test__bot_matrix-qa.test/$(node -p 'require("node:crypto").createHash("sha256").update("proof-token").digest("hex").slice(0,16)')/state"
mkdir -p "$work/state" "$work/ws" "$account"
chmod -R 700 "$work"
cp "$artifacts/state-candidate-load-1-main.sqlite" "$work/state/openclaw.sqlite"
cp "$artifacts/state-candidate-load-1-matrix.sqlite" "$account/openclaw.sqlite"
chmod 600 "$work/state/openclaw.sqlite" "$account/openclaw.sqlite"
cp scripts/e2e/private-proof/binding-load.fixture.ts "$test_file"
trap 'rm -f "$test_file"' EXIT
for stage in 1 2; do
  PROOF_STATE_DIR="$work" PROOF_STAGE="$stage" PROOF_OUT="$artifacts/load$stage.json" \
    node scripts/run-vitest.mjs run --config test/vitest/vitest.e2e.config.ts "$test_file"
done
node scripts/e2e/private-proof/show-bindings.mjs "$artifacts"
