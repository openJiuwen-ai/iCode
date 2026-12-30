# 源码安全检查

在仓库根目录使用 Node 24.14.1 并完成 `npm ci`。结果写入仓库外，避免把发现项、路径和依赖详情放在公开 PR 中。以下命令按顺序执行，失败时停止。

```sh
(
  set -eu
  out="$(mktemp -d)"
  echo "$out"
  node --import tsx engineering/security/secret-scan.ts --output "$out/secrets.json"
  node --import tsx engineering/security/sast-scan.ts --output "$out/sast.json"
  node --import tsx engineering/security/sbom.ts --all-locks "$out/sbom"
  node --import tsx engineering/security/dependency-audit.ts --run-npm-audit --all-locks --audit-output "$out/audit.json"
)
```

- 密钥检查包含第三方目录。传入 `--base <基准提交> --head <候选提交>` 可扫描两者间各次提交产生的文件版本，须有完整提交历史。单文件超过 16 MiB、二进制和符号链接需要另行复核，检查不会视其为通过。文件名、作者、提交信息和归档内容须另外检查。
- 静态检查按现有基线识别新增问题。任何基线或豁免变动都须独立审查。
- SBOM 分别生成主仓和 Registry 的 CycloneDX 1.5 文件和 `index.json`。按实际制品核对安装期下载、平台包和镜像层。复合许可表达式保留原文。
- 依赖审计会向配置的 npm registry 提交依赖名与版本。合并两份锁的匹配数包含开发依赖，跨锁不去重。发现严重或高危、审计基础设施失败时均返回非零状态。另需执行社区禁用词和许可证合规扫描。
