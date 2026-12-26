# 状态弹窗与可选补丁

状态弹窗用于查看当前会话的要求、约束、结论和证据。弹窗随 Brief 插件提供，有两种打开方式：

| 方式 | 操作 | 修改 iCode 源码 | 请求模型 |
| --- | --- | --- | --- |
| 快捷指令 | 输入 `/brief status`，按 Enter 展开，再按 Enter 发送 | 不需要 | 作为一条消息发送给智能体 |
| 可选补丁 | 输入 `/brief-status` 或 `/brief status`，按一次 Enter | 需要 | 不请求 |

![Brief 状态弹窗的要求页](images/status-dialog.png)

## 弹窗内容

- 各标签页分别列出目标、要求、约束、结论、冲突、依据不足的条目和证据状态。
- 选中条目后按 Enter 查看详情，按 Esc 返回。
- **Brief & History** 用于查看当前会话保存的历次简报。
- 弹窗显示打开时的快照。需要查看最新状态时，请关闭后重新打开。

弹窗为只读。打开弹窗不会触发维护或复核，**Update Brief** 按钮不可用。需要更新时，使用 `/brief update brief`，或要求智能体调用 `review_brief()`。首次复核之前，要求显示为未评估（`unassessed`）。

## 快捷指令

受管安装自带快捷指令，手动安装需要复制模板，步骤见 [README](../README.md#快捷指令)。

1. 等待智能体空闲。
2. 输入 `/brief status`，按 Enter 展开模板，确认末尾的参数为 `status`。
3. 再按一次 Enter 发送。

## 可选补丁

补丁在 iCode 中增加本地命令 `/brief-status`，并使 `/brief status` 直接打开弹窗。智能体运行期间也可以打开。

**适用条件：**

- 从源码运行 iCode。已打包的 iCode 无法应用补丁。
- iCode 版本为 0.41.0。
- 使用手动安装并为智能体启用 `brief`。补丁只查找手动扩展及其数据目录，受管安装请使用未打补丁的快捷指令。

### 应用

在 iCode 源码根目录执行。建议使用没有未提交改动的工作副本。

检查补丁能否应用，没有输出表示可以应用：

```bash
git apply --check plugins/brief/patches/icode-0.41.0-brief-status.patch
```

应用补丁：

```bash
git apply plugins/brief/patches/icode-0.41.0-brief-status.patch
```

启动修改后的 iCode：

```bash
uv run icode
```

如果源码中没有 `plugins/brief/`，请将路径替换为 `~/.chrys/extensions/brief/patches/icode-0.41.0-brief-status.patch`。检查失败时，请勿强制应用，先核对 iCode 版本和本地改动。

### 验证

1. 打开一个已有 Brief 记录的会话，输入 `/brief-status` 并按一次 Enter，应打开弹窗，且对话中没有新增消息。
2. 输入 `/brief status` 并按一次 Enter，结果应相同。
3. 输入 `/brief check R1`，应仍按快捷指令展开。

### 撤销

```bash
git apply -R plugins/brief/patches/icode-0.41.0-brief-status.patch
```

撤销后重启 iCode。

### 修改范围

| 文件 | 修改内容 |
| --- | --- |
| `src/chrys/app/tui/screens/main/commands.py` | 注册 `/brief-status`，允许在智能体运行期间使用 |
| `src/chrys/app/tui/screens/main/suggestions.py` | 将 `/brief status` 转到 `/brief-status`，其他 `/brief` 子命令不变 |
| `src/chrys/app/tui/screens/main/screen.py` | 检查当前智能体和会话，读取 Brief 记录并打开弹窗 |
| `locales/` | 界面文字及中文翻译 |
| `docs/` | iCode 命令手册（中文和英文） |
| `tests/` | 对应的测试 |

### 适配其他版本

补丁依赖 iCode 的内部接口。移植到其他版本时，请依次核对：

1. `commands.py` 的命令注册，以及 `suggestions.py` 中 `resolve_typed_name` 和 `dispatch_slash_command` 的分发顺序。`/brief status` 必须在解析快捷指令之前处理。
2. `screen.py` 的 `action_brief_status`。会话正在使用 Brief 时，读取其运行实例；恢复的历史会话没有运行实例时，从该会话的 `extension-data/brief/session.json` 读取，且不使用模型。
3. iCode 加载扩展时使用的模块名 `_chrys_extension_brief`。

弹窗界面由插件实现，见 `scripts/brief/adapters/ui/status.py` 和 `details.py`。入口为插件根目录 `__init__.py` 中的 `_show_status()`。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 命令列表中没有 `/brief-status` | 该命令由可选补丁提供。未应用补丁时，请使用快捷指令 |
| 按 Enter 后只显示一段提示词 | 快捷指令已展开但尚未发送，再按一次 Enter |
| 应用补丁后仍展开提示词 | 确认在修改后的源码根目录使用 `uv run icode` 启动，而不是系统中安装的 `icode` |
| 只返回文本，没有弹窗 | 弹窗仅在 iCode 终端界面中可用。在终端界面中仍未打开时，在日志中查找 `Brief dialog unavailable` |
| 提示当前会话没有 Brief | 确认当前智能体已启用 Brief，且会话中已发送过任务 |
| 提示 Brief 未接入 | 确认已启用 Brief，且快捷指令模板与插件自带的 `shortcuts/brief.md` 一致 |
