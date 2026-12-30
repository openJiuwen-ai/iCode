# 项目任务配置

项目模板是唯一可修改目录。先用 `business workflow list --project <id> --json` 读取本项目模板和默认项，按用户要求用 `publish`、`delete`、`set-default` 修改同一目录。UI 全局入口按项目列出同一目录，项目设置与任务创建使用同一目录；不创建独立任务类型或保存共享模板应用映射。

`business collaboration configuration read --kind task.configuration.effective --input '{"projectId":"<id>"}' --json` 返回 `model=project-templates`、`templates`、`defaultTemplateId`；`entries` 仅是模板分类的只读投影。新任务传 `templateId`，省略时使用项目默认模板。固定项目引用必须指明整数修订和摘要；共享定义须显式导入本项目后使用。

已保存旧应用的项目返回 `migrationRequired=true`，新任务创建明确拒绝。先核对当前目录和旧应用（`task.configuration.application.get` 只读），必要时显式发布/导入所需定义；经用户明确采用后调用 `configuration write --kind task.configuration.project.adopt`，携带原 `scope`、`expectedRevision=legacyRevision`、`catalogDigest` 和稳定操作号。目录或旧修订变化会拒绝；未知结果重试完全相同请求。采用只保存审计回执，不改旧应用，不重建任务或替换流程。

任务的 `typeName`、创建模板引用及流程是历史事实。成员读取中的 `displayTypeName` 使用同项目当前模板标题；已删除模板明确标记。旧内置分类按既有 seed 身份映射到本项目模板，其他历史定义保留原名称。模板更新与删除不改变已有任务、节点、状态、材料、内容或会话。
