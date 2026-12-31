# iCode Teams

A team workspace for AI agents with a local client, a management console and an extensible service host.

[简体中文](README.zh.md)

## Features

- Work with projects, teams and agents from the client or the CLI.
- Track devices, component versions and upgrades in Control.
- Extend the client and service with the TypeScript SDK. The host manages business data in PostgreSQL.

## Documentation

[Documentation index](docs/README.md) · [First run](docs/en/tutorial/01-quick-start.md) · [Quality onboarding](docs/en/how-to/quality-onboarding.md) · [Plugin template](examples/third-party-plugin-template/README.md)
[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## Requirements

Node.js 22 or later, preferably the CI version 24.14.1, and PostgreSQL 17. The example uses Bash, OpenSSL and Docker on Linux or macOS. Tests require a separate database instance.

## Installation

From the repository root on the `teams` branch, run

```sh
npm ci --no-audit
```

## Quick start

The temporary database listens on loopback. Ctrl+C removes the container and its database. Local client and Control state remain in the workspace. For persistent development, [configure a dedicated database](operations/applications/deployment/docs/postgres.md).

```sh
(
  set -eu
  export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
  docker run -d --rm --name icode-dev -p 127.0.0.1:55431:5432 \
    -e POSTGRES_USER=bootstrap_admin -e POSTGRES_PASSWORD -e POSTGRES_DB=icode_teams \
    postgres:17.12-alpine
  trap 'docker stop icode-dev >/dev/null' EXIT
  unset POSTGRES_PASSWORD
  for i in $(seq 1 60); do
    if docker exec icode-dev pg_isready -h 127.0.0.1 -U bootstrap_admin -d icode_teams >/dev/null; then break; fi
    sleep 1
  done
  pass="$(openssl rand -hex 32)"
  docker exec -i icode-dev psql -X -v ON_ERROR_STOP=1 -U bootstrap_admin -d icode_teams <<SQL
CREATE ROLE icode_app LOGIN PASSWORD '$pass';
GRANT CONNECT, CREATE ON DATABASE icode_teams TO icode_app;
SQL
  export ICODE_PG_URL="postgresql://icode_app:${pass}@127.0.0.1:55431/icode_teams"
  npm run dev
)
```

Open the [client](http://127.0.0.1:45833) and [Control](http://127.0.0.1:45830). On first start, sign in to Control as `admin` with the password stored locally in `.demo-data/local-admin-password`. Keep this file private.

## License

iCode Teams is licensed under [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and the license files supplied with other third-party components.
