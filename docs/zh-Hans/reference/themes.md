# 主题文件参考

iCode 支持通过主题文件自定义 TUI 外观。本页说明主题文件的格式、配色字段和加载规则。通过界面可视化编辑主题，见[自定义主题](../guides/configuration/themes.md)。

## 文件位置与命名

将主题文件直接放在以下目录中（不存在时先创建；不读取子目录）：

| 平台 | 目录 |
| --- | --- |
| macOS / Linux | `~/.chrys/themes/` |
| Windows | `%APPDATA%\chrys\themes\` |

主题文件扩展名须为 `.yaml` 或 `.yml`，建议使用 UTF-8 编码。

去掉扩展名后的文件名即为主题名称，须满足：

* 以英文字母或数字开头，仅包含英文字母、数字、点、下划线和连字符。
* 不能与内置主题重名（不区分大小写），包括 `chrys`、`chrys-legacy`、`chrys-ansi`、主题列表中的 Textual 主题（如 `nord`、`textual-dark`）以及已停用的 `chrys-dark`。

同名 `.yaml` 优先于 `.yml`。

新增或修改主题文件后，可在 TUI 空闲且主题编辑器关闭时运行 `/reload`，或重启 iCode，再按 **F9** 切换，或在[设置](settings.md)的 `ui.theme` 中指定主题名。若修改的是当前主题，界面会立即刷新；若删除了当前主题文件，界面将回退为 `chrys`，但已保存的选择不变，恢复文件后重新生效。

## 文件格式

自定义深色主题 `icode-ocean.yaml` 示例：

```yaml
# 整体配色
primary: "#5c9ded"
secondary: "#7aa2c7"
accent: "#70c1b3"
warning: "#e5b567"
error: "#e57373"
success: "#81c784"
dark: true
background: "#18212b"
foreground: "#e6edf3"
surface: "#202c38"
panel: "#263442"

# 指定区域的配色
variables:
  footer-background: "#18212b"
  footer-foreground: "#e6edf3"
  input-selection-background: "#5c9ded 35%"
  markdown-block-background: "#202c38"
```

`primary` 是唯一必填字段，其余字段按需填写，未指定的颜色按[默认配色规则](#默认配色规则)补齐。

## 配置字段

主题文件包含两部分：

* **顶层字段**：整体配色。
* **`variables`**：特定界面区域的颜色与样式（须为字符串到字符串的映射）。

顶层出现未知字段会导致该主题被跳过。

### 整体配色

| 配置目标 | 字段 | 说明 |
| --- | --- | --- |
| 主色 | `primary` | 主题主标识色，用于标题与强调背景 |
| 次要强调色 | `secondary` | 用于与主色区分的元素 |
| 点缀色 | `accent` | 用于少量强调元素，通常与 `primary`、`secondary` 形成对比 |
| 状态色 | `warning`、`error`、`success` | 警告、错误、成功状态的背景、边框和文字 |
| 整体背景 | `background` | 未被控件覆盖区域的默认背景色 |
| 默认文字颜色 | `foreground` | 应在 `background`、`surface` 和 `panel` 上均清晰可读 |
| 控件背景 | `surface` | 控件的默认背景色 |
| 区域区分色 | `panel` | 用于区分界面次要区域与主内容 |
| 深色或浅色模式 | `dark` | `true` 为深色，`false` 为浅色；影响省略的背景色与自动配色 |
| ANSI 配色模式 | `ansi` | 默认 `false`。设为 `true` 时使用终端 ANSI 配色（如 `ansi_red`、`ansi_default`），实际颜色由终端决定；此模式忽略 `surface` 和 `panel`，两者保持透明 |

颜色字段须为字符串：十六进制值须加引号（如 `"#5c9ded"`），也支持 `"rgb(92, 157, 237)"`、`"red"` 等格式。顶层颜色支持 `"rgba(92, 157, 237, 0.35)"`，不支持 `"#5c9ded 35%"` 百分比后缀。字段不能留空或设为 `null`，不需要时直接省略。

### 按钮、底栏、选区和光标

以下字段配置在 `variables` 下，仅影响对应元素。`variables` 中的 RGB 颜色支持百分比不透明度后缀（如 `"#5c9ded 35%"`）；`ansi_*` 颜色忽略不透明度。

| 配置目标 | 字段 |
| --- | --- |
| 按钮文字 | `button-flat-foreground` |
| 按钮悬停文字、背景 | `button-hover-foreground`、`button-hover-background` |
| 按钮禁用文字、背景 | `button-disabled-foreground`、`button-disabled-background` |
| 底栏背景、文字 | `footer-background`、`footer-foreground` |
| 底栏快捷键背景、文字 | `footer-key-background`、`footer-key-foreground` |
| 输入选区背景 | `input-selection-background` |
| 块状光标背景、文字 | `block-cursor-background`、`block-cursor-foreground` |
| 块状光标文字样式 | `block-cursor-text-style` |

未设置的按钮颜色使用主题默认配色。`block-cursor-text-style` 接受 Textual 文字样式，如 `"bold"`（默认）、`"italic"`、`"underline"`、`"reverse"` 或 `"none"`。

### 边框、控件和内容区域

以下字段同样位于 `variables` 下：

| 字段 | 默认颜色 | 影响的界面元素 |
| --- | --- | --- |
| `border-color` | 各区域原有配色 | 统一普通界面边框（消息、警告、错误边框保留原色，按钮边框跟随按钮背景） |
| `tool-group-title-color` | `warning` | 工具调用组标题 |
| `user-message-background` | `foreground` 6% 不透明度混合色（`chrys` 与 `chrys-legacy` 为 `#262626`） | 用户消息背景；ANSI 主题沿用终端背景 |
| `control-background`、`control-background-muted` | `surface` | 控件背景及弱化背景 |
| `control-disabled-background` | `background` | 禁用控件背景 |
| `control-foreground-muted` | `text-disabled` | 控件弱化文字 |
| `overlay-background` | `panel` | 悬停提示与界面通知背景 |
| `markdown-block-background` | `surface` | Markdown 引用块和代码块背景 |
| `hatch-color` | `foreground` 15% 不透明度混合色 | 空状态区域斜线纹理 |

滚动条颜色通过 `scrollbar`、`scrollbar-hover`、`scrollbar-active` 分别设置普通、悬停和拖动状态；轨道背景通过 `scrollbar-background` 统一设置，也可用 `scrollbar-background-hover` 和 `scrollbar-background-active` 单独覆盖。

## 默认配色规则

非 ANSI 主题中，未填写的字段按以下规则补齐（ANSI 主题使用终端自身配色，不适用下表）：

| 未填写的字段 | 默认值 |
| --- | --- |
| `dark` | `true`（深色模式） |
| `secondary`、`accent`、`warning` | 同 `primary` |
| `error`、`success` | 同 `secondary` |
| `background` | 深色 `#121212`；浅色 `#efefef` |
| `foreground` | 背景反色 |
| `surface` | 深色 `#1e1e1e`；浅色 `#f5f5f5` |
| `panel` | 基于 `surface`、`primary` 与深浅模式混合生成 |

以下可选顶层字段用于微调自动生成的配色：

| 字段 | 说明 |
| --- | --- |
| `luminosity_spread` | 控制由基础色衍生明暗色阶的幅度，默认 `0.15` |
| `boost` | 深色模式且未填写 `panel` 时，提供颜色字符串以调整自动生成的面板亮度及悬停高亮；浅色模式或已填写 `panel` 时不生效 |

## 加载失败

若主题文件存在 YAML 语法错误、缺少 `primary`、包含未知顶层字段或无效样式值，iCode 会显示警告并跳过（或回退到当前界面主题 / 默认主题 `chrys`），不会影响其他主题或覆盖已保存的选择。修正文件后运行 `/reload` 或重启即可重新加载。
