# Run tests on an isolated instance

Install dependencies and run `npx playwright install chromium` in the repository root. Use Bash, a free port 55432 and a fresh PostgreSQL 17 container. The test account must own the maintenance database. Keep development and production instances separate.

```sh
(
  set -eu
  export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
  docker run -d --rm --name icode-tests -p 127.0.0.1:55432:5432 \
    -e POSTGRES_USER=icode_test -e POSTGRES_PASSWORD -e POSTGRES_DB=postgres \
    postgres:17.12-alpine
  trap 'docker stop icode-tests >/dev/null' EXIT
  for i in $(seq 1 60); do
    if docker exec icode-tests pg_isready -h 127.0.0.1 -U icode_test -d postgres >/dev/null; then break; fi
    sleep 1
  done
  export ICODE_TEST_PG_URL="postgresql://icode_test:${POSTGRES_PASSWORD}@127.0.0.1:55432/postgres"
  unset POSTGRES_PASSWORD
  node engineering/testing/check-test-postgres.mjs
  npm test
  npm run test:system
)
```

To run a single registered test, replace the two final npm commands with `npm run test:focus -- engineering/tests/unit/security/security-dfx.test.ts`. The project runner creates and drops a dedicated database and role. If preflight fails, check the instance, port and account before retrying.
