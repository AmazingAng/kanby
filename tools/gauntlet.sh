#!/usr/bin/env bash
set -euo pipefail

EXPECTED_LAYERS=27
COMPLETED_LAYERS=0

check_cli_contract() {
  local config_dir exit_code
  config_dir="$(mktemp -d)"
  set +e
  XDG_CONFIG_HOME="$config_dir" env -u KANBY_TOKEN \
    node packages/cli/bin/kanby.js auth status >/dev/null 2>&1
  exit_code=$?
  set -e
  rmdir "$config_dir"
  [[ "$exit_code" -eq 2 ]]
}

run_layer() {
  local name="$1"
  shift
  echo "[gauntlet] ${name}"
  "$@"
  COMPLETED_LAYERS=$((COMPLETED_LAYERS + 1))
}

rm -rf coverage
run_layer "unit, integration, property, concurrency" npm test
run_layer "changed-code coverage" npm run test:coverage
run_layer "delivery metrics coverage" npm run test:metrics
run_layer "xAPI deployment boundary coverage" npm run test:xapi
run_layer "interaction sessions coverage" npm run test:sessions
run_layer "read-only recovery boundary coverage" npm run test:recovery
run_layer "task login deep-link coverage" npx vitest run tests/task-deep-link.test.ts --coverage --coverage.include=lib/task-deep-link.ts --coverage.thresholds.lines=100 --coverage.thresholds.statements=100 --coverage.thresholds.functions=100 --coverage.thresholds.branches=100
run_layer "mini identity and member API coverage" npm run test:mini
run_layer "GitHub delivery handoff coverage" npm run test:github-delivery
run_layer "GitHub Issue publication coverage" npm run test:github-publication
run_layer "Meow credential and sender coverage" npm run test:meow
run_layer "subtask allocation coverage" npm run test:split
run_layer "stage acceptance coverage" npm run test:stages
run_layer "Agent approval identity coverage" npm run test:agent-approval
run_layer "stage acceptance negative controls" node tools/check-stage-mutants.mjs
run_layer "TypeScript" npx tsc --noEmit
run_layer "lint" npm run lint
run_layer "format" npm run format:check
run_layer "mutation testing" npm run test:mutations
run_layer "production dependency audit" npm audit --omit=dev --audit-level=high
run_layer "secret scan with negative control" node tools/check-secrets.mjs
run_layer "CLI unauthenticated exit contract" check_cli_contract
run_layer "CLI task command contract" npx vitest run tests/cli-turns.test.ts tests/task-commands.test.ts
run_layer "CLI package contents" npm run cli:pack:check
run_layer "randomized suite order" npx vitest run --sequence.shuffle --sequence.seed=9082026
run_layer "Worker production build" npm run build
run_layer "Worker recovery schedule" node tools/check-worker-schedule.mjs

if [[ "$COMPLETED_LAYERS" -ne "$EXPECTED_LAYERS" ]]; then
  echo "Gauntlet manifest mismatch: ${COMPLETED_LAYERS}/${EXPECTED_LAYERS}" >&2
  exit 1
fi

echo "GAUNTLET PASS: ${COMPLETED_LAYERS}/${EXPECTED_LAYERS} layers"
