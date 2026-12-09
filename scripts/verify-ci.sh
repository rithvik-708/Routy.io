#!/usr/bin/env sh
# Runs exactly what CI runs (.github/workflows/ci.yml): typecheck, the full test suite INCLUDING the
# Postgres persistence tests, and the build. Used by the husky pre-push hook; run it by hand with
# `pnpm verify`.
#
# The Postgres tests are skipped when TEST_DATABASE_URL is unset, which is how a Postgres-only failure
# passes locally and fails in CI. So: if TEST_DATABASE_URL is set, it is used; otherwise a throwaway
# postgres:16-alpine container (the CI image) is started on a free port and removed afterwards.
# Without Docker and without TEST_DATABASE_URL the check fails: set ROUTY_VERIFY_SKIP_PG=1 to run
# without the Postgres tests (not what CI runs), or `git push --no-verify` to skip the hook.
set -eu

container=""
cleanup() { [ -n "$container" ] && docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

if [ -z "${TEST_DATABASE_URL:-}" ] && [ "${ROUTY_VERIFY_SKIP_PG:-}" != "1" ]; then
  if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    echo "verify: Docker is not running and TEST_DATABASE_URL is unset, so the Postgres tests CI runs cannot run." >&2
    echo "verify: start Docker, set TEST_DATABASE_URL, or set ROUTY_VERIFY_SKIP_PG=1 (or push with --no-verify)." >&2
    exit 1
  fi
  container="routy-verify-pg-$$"
  docker run -d --rm --name "$container" -e POSTGRES_USER=routy -e POSTGRES_PASSWORD=routy -e POSTGRES_DB=routy_test \
    -p 127.0.0.1::5432 postgres:16-alpine >/dev/null
  port=$(docker port "$container" 5432/tcp | head -n1 | sed 's/.*://')
  i=0
  until docker exec "$container" pg_isready -U routy -d routy_test -h 127.0.0.1 -q >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -gt 60 ] && { echo "verify: Postgres did not start" >&2; exit 1; }
    sleep 1
  done
  export TEST_DATABASE_URL="postgresql://routy:routy@127.0.0.1:${port}/routy_test"
  echo "verify: throwaway Postgres on port ${port}"
fi

echo "verify: pnpm typecheck"; pnpm --silent typecheck
echo "verify: pnpm test";      pnpm --silent test
echo "verify: pnpm build";     pnpm --silent build
echo "verify: all CI checks passed"
