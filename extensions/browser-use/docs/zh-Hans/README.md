# 在 iCode 中使用浏览器

主会话中的操作共用一个隔离的浏览器。子代理调用和工作流节点各有自己的浏览器。侧边提问不占用浏览器。只有打开网址才会启动浏览器，关闭后再次打开会使用新的临时配置。

## 根据返回结果继续

1. 用 `browser_goto` 打开页面。从 `[STATE]` 确认标签页，从 `[VIEW]` 选择当前控件的引用，例如 `e12`。
2. 用 `browser_act` 执行 1 到 8 步。同一标签页、同一文档再次返回视图时，`*` 表示相对上次展示的完整行，该行新出现或内容改变。滚动和裁剪也可能让行首次出现。判断提交是否成功要看回执。
3. 检查 `[STEPS]`。若出现 `stale_ref`，从随附视图找新引用，只继续未完成的步骤。若出现 `uncertain`，先查目标页面、记录或回执，避免重复提交。出现弹窗时用 `browser_tabs` 切换，遇到网页对话框时按用户意图使用 `browser_dialog`。
4. 用 `browser_read(mode="text")` 读取正文，按 `next_offset` 续读。需要新引用时用 `mode="snapshot"`。读取列表用 `browser_query` 指定字段和分页。遇到 `scan_capped` 时缩小查询范围，再核对总数。
5. 完成后用 `browser_close` 关闭浏览器。若提示 `unavailable` 且名额仍被占用，说明尚未确认进程树完全退出。稍后重试关闭，避免反复新开页面。

## 本地验证

在仓库根目录运行 `uv run python extensions/browser-use/scripts/gate.py --tier0` 检查插件套件，再运行 `uv run python extensions/browser-use/scripts/gate.py --tier1` 验证本地四项浏览器任务。可加 `--report <文件路径>` 保存报告。检查跳过项，确认本机实际具备 Chrome 和 Node。若清理失败，其余场景标为受阻。内部 8 题和 20 题报告只用于项目内回归。
