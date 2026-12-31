# npm 三方 Plugin 市场

本页面向可选第三方插件的发布者和安装者。可选 Plugin 是标准 npm 包；仓内与仓外使用相同合同。平台必需组件和仍按 Control 部署的 Teams 插件走[受管组件发布流程](../../../docs/architecture/overview.md#运行与发布)，不要把那套受管发布步骤用于 npm 市场插件。

## 发布前准备

1. 安装并打开 Teams 客户端，登录业务账号并完成设备绑定。页面与客户端 CLI 共用该账号；发布可选插件不要求 Control 管理员账号。测试安装的命令为 `icode-teams-test`，正式安装为 `icode-teams`。
2. 运行 `icode-teams-test plugin-list` 查看当前可见插件和已配置的 Registry URL。下面命令里的 `<REGISTRY_URL>` 必须填该地址；CLI 会拒绝与已验证市场 Registry 不同的发布目标。Registry 不可用或尚未配置时应先修复服务配置，不能换用任意 npm 源。
3. 把包命名为 `@teams-user-<本人业务 UUID>/<name>`，或在自己管理的团队下用 `@teams-group-<团队 UUID>/<name>`。`package.json` 声明 `"icodeTeams": { "manifest": "dist/manifest.json" }`；该文件是 Host API 6 的 Native manifest，须包含 `"sourceKind": "third-party"`，且版本与 npm 包版本一致。Manifest 引用的业务脚本、合同、UI 和资源文件放在同一目录。统一三方插件契约、UI Token 与本地合规测试工具见 [`@icode-teams/plugin-sdk`](../../../framework/sdk/README.md)。

原生依赖必须在构建产物里完整交付，并声明目标 `runtimePlatform`。客户端只从已验证的市场读取指定版本，校验 SHA-512 完整性和清单，再将清单列出的文件归档激活。请将运行时用到的第三方代码打入构建产物。包中可保留 dependencies 声明，客户端不会解析或安装依赖，也不会执行安装脚本。不要依赖安装时执行 `postinstall` 来补齐资源。

## 发布包并登记市场

在插件项目中先运行构建命令，然后执行 `npm pack`，得到标准 `.tgz`。发布有三种等价入口，选择其一；发布后都还要单独登记市场：

- 页面：客户端“Teams 扩展 → 扩展发布”选择 `.tgz` 上传。
- Teams CLI：`icode-teams-test plugin-publish <打包得到的.tgz> --registry <REGISTRY_URL>`。
- 标准 npm CLI：先用 `icode-teams-test plugin-auth-file <尚不存在的绝对路径>` 生成权限为 0600 的临时 npm userconfig，再执行 `npm publish --access public --registry <REGISTRY_URL> --userconfig <该文件绝对路径>`。发布后立即删除凭据文件；不要提交到仓库，也不要把 token 写在命令参数里。

上传成功只代表包进入 Registry，并不代表别人已经能在市场看到。到“Teams 扩展 → 扩展发布”填写介绍，选择“全员”或自己管理的一个群组，登记确切版本；也可使用下列 CLI 命令（团队受众将 `all` 改为 `group`，再加 `--group-id <群组 UUID>`）：

```sh
icode-teams-test plugin-register <包名> <确切版本> --audience all
```

Registry 会检查业务 token、包 scope 所有者和压缩包大小；群组范围须由该群组所有者登记。未登记的包不默认全员可见。发布失败和登记失败是两步不同故障，应分别检查。已发布的 npm 版本不可覆盖；更新时提高版本号、重新打包和发布，再登记新版本。下架只移除市场条目，不删除已经安装的程序或插件数据，也不能收回已经下载的文件。

## 查找、安装和更新

在客户端“Teams 扩展 → 扩展市场”查看可见版本、更新说明、订阅和安装。CLI 可先运行 `icode-teams-test plugin-list` 查市场和 Registry，再安装确切版本：

```sh
icode-teams-test plugin-install <包名> <确切版本> --registry <REGISTRY_URL>
```

该命令经 Core 安装并激活 Native 插件。任意项目目录里的 `npm install` 只安装普通项目依赖，不会激活 Teams 插件。订阅与安装独立，新版本不自动更新，用户手动选择新版本。停用、启用、回滚和卸载在“Teams 扩展 → 我的扩展”处理；程序版本回滚不承诺业务数据回滚，卸载不自动删除业务数据。插件启动健康与其连接的外部业务系统状态也须分别判断。

## 本地开发安装（不经过服务端发布）

在正式发布到 Registry 之前，开发者可直接通过本机客户端 CLI 将本地 Host API 6 第三方插件（`sourceKind: "third-party"`）安装到已安装的正式版（`icode-teams`）或测试版（`icode-teams-test`）客户端，无需 Teams 源码、Control 权限或配置 Registry：

```sh
# 从构建目录（含 manifest.json）、插件项目根目录（package.json 声明 icodeTeams.manifest）或 npm pack 产物安装
icode-teams plugin-install-local ./dist
icode-teams plugin-install-local ./my-plugin-1.0.0.tgz

# 监听目录变更并在同版本号下自动热重载
icode-teams plugin-install-local ./dist --watch

# 查看、手动重载与卸载本地插件
icode-teams plugin-local-list
icode-teams plugin-local-reload <plugin-id>
icode-teams plugin-local-uninstall <plugin-id>
```

本地安装与市场/受管插件隔离：不能覆盖同名受管插件或市场插件，同版本可原地重载；安装入口仅限本机 CLI，客户端“Teams 扩展 → 我的扩展”会以「本地安装」标识展示，支持启停、重载、回滚与卸载。

本地与市场安装共用流式归档校验。插件文件必须位于 `package/` 内，只支持普通文件和目录。符号链接、硬链接、目录穿越、重复路径、大小写或 Unicode 规范化后冲突的路径都会导致整包被拒绝。市场安装还会复核包身份、清单指针及运行依赖，安装目录只对当前用户开放。

## 额度与运维边界

页面上传上限为 200 MiB 压缩包；Control 配置 `ICODE_PLUGIN_ORDINARY_PACKAGE_BYTES`（默认 50 MiB）及 `ICODE_PLUGIN_GROUP_ADMIN_PACKAGE_BYTES`（默认 200 MiB），真正额度由 Registry 按业务身份校验，不能只靠页面限制。Verdaccio 部署配置需设置 `plugin_market_control_url` 指向 Control，`max_body_size_mb` 至少 512；Control 通过 `ICODE_PLUGIN_MARKET_REGISTRY` 指向该市场源（必须为 https 地址，仅回环例外），未配置时市场回退使用受管仓 `ICODE_NPM_REGISTRY`（此时市场插件与受管插件同仓，该地址同样必须为 https），两者均未配置时依赖 Registry 的市场操作返回 503。客户端市场解包最多接受 20,000 个条目，计入隐式父目录后路径总数也不得超过 20,000。单文件上限 256 MiB，全部文件合计上限 512 MiB，含归档头和填充的解压流上限 544 MiB；它不把 npm 包中未引用的文件当作运行文件。服务端配置、权限和兼容条件须分别满足，不能把下载到磁盘误报为业务已就绪。
