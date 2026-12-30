# 首次启动并检查设备

1. 在 `teams` 分支按[安装与快速开始](../../../README.zh.md#快速开始)启动，等待出现“本地开发服务已启动”。
2. 用浏览器打开 [Control](http://127.0.0.1:45830)，以 `admin` 和本机 `.demo-data/local-admin-password` 中的随机密码登录。自定义 `ICODE_DEMO_DATA` 时从对应目录读取。
3. 在设备列表核对本机节点与终端启动信息一致，再打开[客户端](http://127.0.0.1:45833)。客户端应能加载项目工作区。
4. 在启动终端按 Ctrl+C 退出。快速开始使用临时数据库，需保留业务数据时先按 [PostgreSQL 指南](../../../operations/applications/deployment/docs/postgres.md)准备常驻实例。

原本已有管理数据的工作区请设置 `ICODE_DEMO_USER` 和 `ICODE_DEMO_PASSWORD` 使用现有账号。系统不会覆盖旧密码。若服务未启动，检查 45830、45831、45833、45840 端口和数据库连接。请勿把密码或完整连接串贴进 Issue。
