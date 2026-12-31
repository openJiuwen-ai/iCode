# 在独立实例上跑测试

在仓库根目录安装依赖后执行 `npx playwright install chromium`。使用空闲端口 55432 和新的 PostgreSQL 17 容器。测试角色必须拥有该临时实例的维护库，禁止指向开发或生产实例。以下命令在 Bash 中执行。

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

单文件验证时，将上面最后两个 npm 命令替换为 `npm run test:focus -- engineering/tests/unit/security/security-dfx.test.ts`。项目 runner 创建并清理随机测试库和角色。若预检拒绝连接，请核对实例、账号与端口，保留原有开发库。
