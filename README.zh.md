# iCode Teams

面向团队的智能体工作台，提供本地客户端、管理控制台和可扩展的服务端。

[English](README.md)

## 核心特性

- 在客户端和命令行使用同一套项目、团队与智能体能力。
- 通过 Control 管理设备、组件版本和升级状态。
- 使用 TypeScript SDK 扩展客户端和服务端，业务数据由宿主通过 PostgreSQL 管理。

## 相关文档

[文档索引](docs/README.md) · [首次启动](docs/zh/tutorial/01-quick-start.md) · [通用质量接入](docs/zh/how-to/quality-onboarding.md) · [插件模板](examples/third-party-plugin-template/README.md)
[贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [版本记录](CHANGELOG.md)

## 环境要求

Node.js 22 及以上，建议使用 CI 固定的 24.14.1，PostgreSQL 17。以下命令适用于装有 Docker、OpenSSL 和 Bash 的 Linux 或 macOS。测试需要独立数据库。

## 安装

在 `teams` 分支仓库根目录执行。

```sh
npm ci --no-audit
```

## 快速开始

下例启动仅监听回环地址的临时数据库。按 Ctrl+C 后数据库随容器删除，工作区中的客户端和管理状态仍保留。长期开发请使用[独立开发库](operations/applications/deployment/docs/postgres.md)。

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

打开[客户端](http://127.0.0.1:45833)和[控制台](http://127.0.0.1:45830)。首次启动使用 `admin`，密码保存在本机 `.demo-data/local-admin-password`，请勿上传或分享。

## 许可证

iCode Teams 采用 [Apache License 2.0](LICENSE)。其他第三方材料请参阅 [NOTICE](NOTICE) 和对应目录的许可文件。
