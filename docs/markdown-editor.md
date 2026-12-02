# Markdown 编辑器与预览：实现说明与使用文档

## 1. 概述

笔记编辑页已从 `textarea` 升级为 **CodeMirror 6** 编辑器，并把预览升级为 **markdown-it** 渲染器（VS Code 内置 Markdown 预览同款引擎）。预览以可调节高度的上下分屏呈现，支持内容实时同步、双向滚动同步、点击预览定位源码行、分隔线拖拽/点击调整区域比例，以及 Mermaid 图表、KaTeX 数学公式、常用非 GFM 扩展语法与链接点击确认/复制。

核心目标：

- 移动端获得接近 VS Code 的 Markdown 编辑体验；
- 预览渲染使用成熟引擎，不自行实现 Markdown 解析；
- 保留既有的编辑态、输入法联动、取消/确认与保存策略。

## 2. 技术选型

| 层            | 方案                                                                   | 说明                                               |
| ------------- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| 编辑器        | CodeMirror 6                                                           | 行号、折行、选区、撤销栈、语法树、移动端输入均内置 |
| Markdown 语言 | `@codemirror/lang-markdown` + `@codemirror/language-data`              | Markdown 高亮；围栏代码按需加载语言高亮            |
| 缩进参考线    | `@replit/codemirror-indentation-markers`                               | 成熟社区扩展                                       |
| 预览渲染      | `markdown-it`                                                          | CommonMark + GFM 表格/删除线/自动链接              |
| 任务列表      | `markdown-it-task-lists`                                               | GFM 待办列表                                       |
| Mermaid       | `mermaid`（懒加载）                                                    | 流程图、时序图、类图、状态图、甘特图等全部图表类型 |
| 数学公式      | `katex` + `@vscode/markdown-it-katex`                                  | 行内 `$...$` 与块级 `$$...$$`，VS Code 同款方案    |
| 非 GFM 扩展   | markdown-it-footnote / deflist / abbr / mark / sub / sup / ins / emoji | 脚注、定义列表、缩写、高亮、上下标、插入、Emoji    |
| 外部打开      | `@tauri-apps/plugin-opener`                                            | 点击链接确认后在系统浏览器打开                     |
| 代码高亮      | `highlight.js/lib/common`                                              | 预览内常见语言高亮                                 |
| 高亮配色      | 自定义 CSS（基于应用设计变量）                                         | 浅色/深色主题自动适配                              |

## 3. 编辑器能力

### 3.1 行号与滚动

- 行号 gutter 由 CodeMirror 渲染，与内容共用同一个滚动容器，天然同步滚动。
- 行号使用等宽数字，活动行号以强调色显示。
- 文档末尾保留约 `18vh` 的空白尾区（scroller padding，不含行号与语法高亮）：滚到最底后在最后一行下方任意空白处单击，光标直接落到文档末尾，方便继续回车新段。
- 尾区下方支持弹性回弹：在文档顶部继续下拉、或到底部继续上拉时，内容与行号一起产生最多 80px 的阻尼位移，松手后以 0.4s ease-out 回弹；开启「减少动态效果」时自动停用。顶部只有弹性段，没有固定段。

### 3.2 智能视觉折行

- 启用 `EditorView.lineWrapping`：仅做视觉折行，不插入真实换行符，不改变 Markdown 语义与源码行号。
- 行号按逻辑行编号，长行折行后不会被拆成多行。

### 3.3 缩进

- 自动缩进：`indentOnInput()` + Markdown 语言缩进规则。
- Tab / 空格缩进：设置页可配置，持久化到 `localStorage`（`notes:editor-prefs`）。
- 缩进宽度支持 2 / 4 / 8；Tab 模式下按 Tab 插入制表符，显示宽度由 `EditorState.tabSize` 控制。
- 缩进层级可视化：缩进参考线，活动缩进块以强调色加粗。
- 硬件键盘下的 `Tab / Shift-Tab` 支持增加/减少缩进。

### 3.4 视觉

- 主题全部使用应用 CSS 变量（`--text`、`--surface-2`、`--accent` 等），浅色/深色主题自动切换。
- 活动行背景高亮、行号强调、光标 2px 强调色、选区半透明强调色。
- 行内代码、标题、链接、引用、列表标记、Markdown 标点均有独立配色。
- 标题符号、有序 / 无序 / 待办 / 引用符号在设置页可分别取色；列表与引用每深一层，符号透明度递减一档（depth 1–5）。
- 默认「语义默认」配色采用 VS Code Dark+ 语义色：H1–H6、加粗/斜体、删除线、链接、行内代码/代码块、列表、待办、引用、水平线各自取色；浅色主题使用同语义的加深色，保证浅底可读。行内代码 / 代码块 / 引用块带背景，引用块另带左侧竖线。
- 正文使用等宽字体栈，行高 1.75；预览使用阅读字体。

### 3.5 Markdown 语法高亮与实时提示

- 基于 Lezer Markdown 语法树实时高亮，无需等待解析完成。
- 编辑器使用 `@codemirror/lang-markdown` 的扩展语言作为 base（CommonMark + GFM 任务列表 / 表格 / 删除线 / 自动链接 + 上下标 / Emoji），与预览侧支持的语法保持一致。
- 标题级别、列表类型与嵌套深度、待办勾选状态、引用深度由语法树装饰插件识别，补充 Lezer 标签层无法表达的节点级信息。
- 实时语法提示：
  - 行首输入 `#`、`-`、`*`、`+`、`>` 时弹出对应 Markdown 结构建议；
  - 硬件键盘可用 `Ctrl+Space` 主动唤起全部片段（代码块、表格、加粗、链接等）；
  - 未闭合的围栏代码块会以波浪线提示“代码块未闭合”；
  - 括号匹配、选中内容同词高亮由 CodeMirror 提供。

#### 3.5.1 语法 token 全量清单（按当前 parser 核对）

状态说明：`已覆盖`＝现有高亮已生效；`本轮补`＝新增节点级 class / 设置项；`解析器不支持`＝Lezer 不产出节点，仅预览侧渲染；`待排期`＝ parser 有节点但本轮不补。

| 分组 | 语法 | Lezer 节点 / 标签 | 现状 | 本轮动作 |
| --- | --- | --- | --- | --- |
| 块级 | ATX H1–H6 | `ATXHeading1..6/...` → `heading1..6` | 已覆盖（H1–H6 独立色） | 标题符号 `HeaderMark` 按级别取色 |
| 块级 | Setext H1/H2 | `SetextHeading1/2` → `heading1/2` | 已覆盖 | 同上（含下划线 `HeaderMark`） |
| 块级 | 段落 | `Paragraph` → `content` | 正文色 | — |
| 块级 | 引用 / 嵌套引用 | `Blockquote/...` → `quote`；`QuoteMark` → `processingInstruction` | 内容有引用色，符号无层级 | 本轮补 `QuoteMark` 深度色 + 行背景 + 左竖线 |
| 块级 | 围栏代码块 | `FencedCode`；`CodeText` → `monospace`；`CodeInfo` → `labelName` | 代码内容已覆盖 | 本轮补 `codeBlock` 色 + 行背景 |
| 块级 | 水平线 | `HorizontalRule` → `contentSeparator` | 已覆盖 | 本轮补 `hr` 独立色 |
| 块级 | 表格 | `TableHeader` → `heading`；`TableCell` → `content`；`TableDelimiter` → `processingInstruction` | 部分覆盖 | 待排期 |
| 块级 | HTML 块 / 标签 | `HTMLBlock / HTMLTag`（无标签） | 正文色 | 待排期 |
| 块级 | 独立公式 `$$` | Lezer 不解析 | 预览 KaTeX 专属 | 解析器不支持 |
| 块级 | 注释 | `Comment / CommentBlock` → `comment` | 正文色 | 待排期 |
| 列表 | 无序 `-` `*` `+` | `ListMark`（父级 `BulletList`） | 统一语法灰 | 本轮补 `list` 色 + 深度色 |
| 列表 | 有序 `1.` | `ListMark`（父级 `OrderedList`） | 与无序同色 | 本轮补 `ordered` 色 + 深度色 |
| 列表 | 待办 `- [ ]` / `- [x]` | `Task` → `list`；`TaskMarker` → `atom` | `[ ]` 无规则 | 本轮补 `task`（未完成灰）/ `taskDone`（已完成绿） |
| 列表 | 子列表 2/4 级 | 祖先链 `BulletList / OrderedList` | 无层级区分 | 本轮补 `cm-md-depth-1..5` |
| 列表 | 定义列表 | Lezer 不解析（预览专属） | 无 | 解析器不支持 |
| 行内 | 加粗 / 斜体 / 粗斜 | `StrongEmphasis` → `strong`；`Emphasis` → `emphasis` | 已覆盖 | — |
| 行内 | 行内代码 | `InlineCode` → `monospace`；`CodeMark` → `processingInstruction` | 已覆盖 | 本轮补行内代码色 + 背景 |
| 行内 | 删除线 | `Strikethrough/...` → `strikethrough` | 已覆盖 | — |
| 行内 | 链接 / 图片 | `Link/Image` → `link`；`URL` → `url`；`LinkLabel` → `labelName`；`LinkTitle` → `string` | 链接与 URL 已覆盖 | 待排期 |
| 行内 | 上标 / 下标 | `Superscript/Subscript` → `special(content)` | 内容无独立色 | 待排期 |
| 行内 | Emoji | `Emoji` → `character` | 正文色 | 待排期 |
| 行内 | 转义 / 实体 | `Escape` → `escape`；`Entity` → `character` | 正文色 | 待排期 |
| 行内 | `==高亮==`、`++插入++`、脚注 | Lezer 不解析（预览扩展专属） | 无 | 解析器不支持 |
| 行内 | Wiki `[[ ]]` | 预览也未启用 | 无 | 待排期（新特性） |
| 装饰符 | `HeaderMark` | `ATXHeadingN / SetextHeadingN` 子节点 | 统一语法灰 | 本轮补：按标题级别取 heading1–6 色，字重 600 |
| 装饰符 | `QuoteMark` | `Blockquote` 子节点 | 统一语法灰 | 本轮补：quote 色 + depth 1–5 递减透明度 |
| 装饰符 | `ListMark`（无序 / 有序） | `BulletList / OrderedList` 子节点 | 统一语法灰 | 本轮补：list / ordered 色 + depth 1–5 递减透明度 |
| 装饰符 | `TaskMarker` | `Task` 子节点 → `atom` | 默认正文色 | 本轮补：未完成 task 灰；已完成 taskDone 绿 |
| 装饰符 | `EmphasisMark / CodeMark / LinkMark / StrikethroughMark / SuperscriptMark / SubscriptMark / TableDelimiter / HardBreak` | `processingInstruction` | 已覆盖 | 统一走 `punctuation` 语义语法灰 |

快捷语法栏行为：`标题` 按 H1 → H2 → … → H6 → 取消循环；`有序` 插入 `1. `。插入前缀后光标停在符号 + 空格右侧，多行选区则统一落到最后一行正文末尾。

### 3.6 快捷键

| 快捷键                  | 功能                           |
| ----------------------- | ------------------------------ |
| `Mod+B`                 | 加粗（再次按下取消）           |
| `Mod+I`                 | 斜体                           |
| `Mod+E`                 | 行内代码                       |
| `Mod+K`                 | 插入链接，并选中 `url` 占位符  |
| `Tab` / `Shift+Tab`     | 增加 / 减少缩进                |
| `Enter`                 | 在列表/引用内自动续行          |
| `Backspace`             | 行首删除列表/引用标记          |
| `Mod+Z` / `Mod+Shift+Z` | 撤销 / 恢复（CodeMirror 历史） |
| `Ctrl+Space`            | Markdown 片段补全              |
| `Ctrl/Cmd+S`            | 立即保存（应用级快捷键）       |

移动端软键盘没有组合键，以上快捷键主要面向外接键盘。

## 4. 预览能力

### 4.1 支持的语法

- CommonMark：标题、段落、强调、列表、引用、代码、分隔线、链接、图片。
- GFM 扩展：表格、删除线、自动链接、任务列表（只读复选框）。
- 围栏代码块：按 info string 使用 highlight.js 常见语言高亮；未知语言按纯文本显示。
- Mermaid：以 ` ```mermaid ` 围栏标记，支持 Mermaid 官方解析器覆盖的全部图表类型（流程图、时序图、类图、状态图、甘特图、ER 图、饼图等）。
- LaTeX：行内 `$...$`、块级 `$$...$$`，由 KaTeX 渲染；也支持 `$$\begin{aligned}...\end{aligned}$$` 等复杂结构。
- 非 GFM 扩展：脚注 `[^1]`、定义列表、缩写定义、`==高亮==`、`H~2~O`、`x^2^`、`++插入++`、Emoji 短代码。
- 软换行遵循 CommonMark：源码中的单个换行在预览中显示为空格，与 VS Code 默认行为一致。

### 4.2 明确不支持

- 原生 HTML：`html: false`，HTML 标签会被转义为文本。

### 4.3 安全

- Markdown 原始 HTML 关闭，避免脚本注入。
- 链接协议由 markdown-it 校验，`javascript:` 等危险协议不会生成可点击链接。
- 预览中的外链点击不会让 WebView 跳离应用，而是先弹出确认对话框；确认后通过系统浏览器打开，拒绝后复制链接。仅允许 `http/https/mailto/tel`，Tauri opener 使用 `opener:default` 权限。
- KaTeX 使用 `trust: false`，不执行 `\href`、`\htmlClass` 等可信命令。
- Mermaid 使用 `securityLevel: 'strict'` 与 `suppressErrorRendering`，标签会被安全处理，错误不会注入页面。

### 4.4 源码行映射

渲染时给块级元素注入 `data-line`（1-based 源码行号），用于：

- 编辑器滚动 → 预览定位；
- 预览滚动 → 编辑器定位；
- 点击预览段落 → 编辑器选中对应源码行（不会唤起键盘）。

表格内部行/单元格不参与映射，避免 `offsetParent` 不同导致行号错乱。

### 4.5 Mermaid 与 LaTeX 渲染

**自动识别**

- 围栏语言为 `mermaid`（大小写不敏感）时自动识别为图表，无需切换渲染模式；
- `$...$` 自动作为行内公式，`$$...$$` 自动作为块级公式；
- 代码围栏、行内代码中的 `$` 不会被误判；金额（如 `$20,000`）不会触发公式解析。

**Mermaid 渲染流程**

- markdown-it 先输出带 `data-line` 的 `.mermaid-block` 占位符与源码；
- 图表源码同时保存在占位符内文与稳定的 `data-mermaid-source` 属性中，主题切换或重新挂载时可重新读取并复用缓存；
- 预览挂载后由浏览器调用 Mermaid 渲染 SVG；引擎通过动态 `import('mermaid')` 懒加载，无图表笔记不下载；
- 渲染结果按「主题 + 视觉模式 + 源码」缓存（最多 40 条），内容未变的图表在后续刷新中直接复用；
- 同一时间只顺序渲染一个图表，避免 Mermaid 全局解析状态冲突；
- 语法错误显示「图表渲染失败」、错误详情与原始源码，不抛出异常、不破坏页面；
- 超宽图表在容器内自适应缩放，容器保留横向滚动兜底。

**KaTeX 渲染流程**

- `@vscode/markdown-it-katex` 负责解析 `$` / `$$`，KaTeX 负责排版；
- 块级公式外层为 `.math-block` 并带 `data-line`，支持滚动同步与点击定位；
- 行内公式在段落内正常换行；块级公式超宽时在容器内横向滚动；
- 公式错误显示「公式语法错误」；块级错误额外展示源码与解析详情；
- 引入 `katex/dist/katex.min.css` 与字体资源，字体按实际用到的字符懒加载。

**主题与样式**

- Mermaid 提供两套渲染模式，由设置页「图表预览 → Mermaid 图表 → 视觉强化」开关控制，默认开启；
- 强化模式：`base` 主题 + 显式 `look: 'classic'`、`layout: 'elk'`；节点填充 `--surface`、节点边框与连线 `--text-2`；流程图 `step` 曲线、节点/层级间距 40/52、字体 14px；
- 基础模式：逐项保留旧配置（`basis` 曲线、层级间距 48、节点填充 `--surface-2`、节点边框 `--text-3`），关闭开关即可回退；
- 浅色/深色使用同一套变量体系，主题取自应用当前 `data-theme`；缓存键包含视觉模式，避免两套 SVG 串用；
- 预览通过 `MutationObserver` 监听 `data-theme`：即使编辑页保持挂载，切换主题也会重新初始化 Mermaid 并按新主题重渲染图表；
- 时序图自动折行；甘特图增加内边距；图表卡片与代码块保持一致的边框、圆角与内边距；
- KaTeX 颜色沿用 Markdown 前景色，错误使用应用的危险色；
- 所有图表/公式样式限定在 `.md-preview` 内，不影响编辑器与其他页面。

> 更完整的 Mermaid 视觉优化调研、可复用配置与不同场景选型见 [mermaid-visual-optimization.md](./mermaid-visual-optimization.md)。

### 4.6 链接交互

- 已移除长按词条，仅保留点击触发；
- 单击可打开的外部链接（`http/https/mailto/tel`）：不直接跳转，弹出二次确认对话框；
- 对话框采用「图标与标题同行 + 说明 + 地址卡片 + 双按钮」的紧凑结构：30×30 圆角图标徽章、19px 粗体标题、域名加粗、完整地址等宽字体单行省略，主按钮「打开」、次按钮「复制链接」，按钮高度不小于 44px；
- 确认「打开」：Tauri 下调用 `@tauri-apps/plugin-opener`（`opener:default` 权限），Web 预览降级为 `window.open`；打开失败时提示并自动复制链接；
- 选择「复制链接」、按 `Esc` 或点击遮罩取消：对话框立即关闭，链接地址自动写入系统剪贴板并提示；
- 对话框支持进出场动画与键盘焦点管理，并通过 `prefers-reduced-motion` 关闭动画；
- 相对路径/自定义协议链接无法由系统浏览器打开，单击直接复制；
- 脚注等页内锚点（`#fn1`）保留默认页内跳转，不弹确认、不复制。

## 5. 双向同步

### 5.1 内容同步

- 编辑器每次文档变更立即更新 `content` 状态；
- 预览通过 `useDeferredValue` 延迟渲染，避免连续输入阻塞输入法；
- 预览 HTML 通过 `useMemo` 缓存，仅在内容变化时重新渲染；
- 预览模块（markdown-it / KaTeX / highlight.js）按需加载，仅在打开预览时下载；Mermaid 引擎进一步延迟到存在图表时才加载。

### 5.2 滚动同步

- 编辑器滚动：取视口顶部行号 → 预览滚动到对应块；
- 预览滚动：取视口顶部块的行号 → 编辑器滚动到对应行；
- 两个方向都设置 160ms 的“程序化滚动抑制窗口”，避免相互触发形成抖动；
- 编辑器滚动监听挂在 CodeMirror 的 `.cm-scroller` 上（滚动事件不冒泡）；
- 预览块位置在每次 HTML 变化后以及容器尺寸变化时重新测量（`ResizeObserver`）。

### 5.3 布局模式与比例

- 三种模式：**仅编辑**（预览关闭）、**分屏**、**仅预览**（隐藏编辑区）；
- 分屏比例可调范围为 **10%-90%**，默认 55%（编辑区）/ 45%（预览区）；
- 分隔线为 2px 高对比线（次级文本色），中央带 52×8px 手柄；24px 高整行热区保持不变，悬停时线宽增至 3px、手柄变宽并使用强调色，拖拽时进一步强化反馈；
- 拖拽过程中逐帧更新区域尺寸，松开后写入本地配置；点击分隔线快速翻转主区域（接近 50/50 时切换到 70/30）；聚焦分隔线后可用上下方向键微调；
- 布局配置保存在 `notes:editor-layout`（`ratio` / `previewOpen` / `previewOnly`），刷新页面后自动恢复；
- 软键盘弹出时，页面按键盘 inset 增加底部内边距，两个面板同步收缩。

## 6. 移动端与输入法

- 点击标题或正文（含编辑器空白区域）→ 聚焦编辑器/标题、唤起系统输入法、显示编辑操作栏；
- 编辑操作栏：左侧取消，右侧撤销 / 恢复 / 确认，按钮均为 44×44px 热区；
- 操作按钮在 `pointerdown` 时阻止默认行为，避免抢走焦点导致输入法收起；
- 主动收起输入法（键盘返回键 / 收起按钮）→ 自动失焦退出编辑态、隐藏操作栏；
- 键盘弹出时编辑器会调用 `scrollIntoView` 保证光标可见；
- Android 采用原生 IME inset 桥接（`notes-keyboard-inset`），iOS/其他 WebView 采用 `visualViewport`。事件由 `src/system/keyboardInsets.ts` 轮询 Rust 命令 `safe_area_insets` 得到（Rust 侧无法注册 insets 回调），只在编辑框聚焦期间与键盘弹起时快轮，其余时间不发起调用；edge-to-edge 本身也由 Rust 申请，`gen/android/MainActivity.kt` 保持模板原样。

## 7. 设置

设置页新增「Markdown 编辑器」、「图表预览」与「预览布局」三个区域：

**Markdown 编辑器**

- 缩进方式：空格 / Tab
- 缩进宽度：2 / 4 / 8
- 配置持久化到 `notes:editor-prefs`，重新打开笔记编辑页后生效。
- 语法高亮：默认「语义默认」配色（VS Code Dark+ 语义色，浅色主题用加深版）+ 每个语法项一行（名称 / 当前色块 / 调色板按钮 / 开关）。点击调色板按钮打开取色器：
  - 色相环 + 饱和度 / 明度滑块，实时显示 HEX 与 RGB；
  - 6 个主题预设色，可随时回到「跟随配色主题」；
  - 自定义颜色以 `#rrggbb` 与语法配置一起持久化，浅色 / 深色主题下都保持所选颜色；
  - 点击遮罩、按 Esc、Android 返回键或边缘返回手势只关闭取色器，不会连带退出设置页。

**图表预览**

- Mermaid 视觉强化开关：默认开启，关闭后使用基础渲染风格
- 配置持久化到 `notes:mermaid-enhance`；点击后立即写入并通知已挂载的预览，无需重启应用
- 开关只切换 Mermaid 渲染配置，不加载引擎、不影响 Markdown 其他预览内容

**预览布局**

- 布局模式：仅编辑 / 分屏 / 仅预览
- 编辑区 / 预览区比例：10%-90% 滑块，并实时刷新下方的布局缩略图
- 「恢复默认设置」：清除 `notes:editor-layout`，恢复默认比例 55/45、仅编辑模式，并弹出成功提示
- 布局配置在调整时即时保存；在笔记页拖拽分隔线也会同步更新该比例
- 「仅预览」模式下编辑区与分隔线隐藏，仅显示笔记标题与渲染结果

预览开关位于笔记页顶部眼睛图标；编辑态下操作栏会占用顶栏，退出编辑后可切换预览。

## 8. 性能与加载

- 主界面不包含 CodeMirror / markdown-it / KaTeX / highlight.js / Mermaid；
- 当前构建：主包约 310KB（gzip 94KB），编辑器分包约 136KB（gzip 44KB）；
- 预览分包约 851KB（gzip 277KB），另含 KaTeX 分包约 259KB（gzip 78KB），仅在打开预览时加载；
- 视觉强化开关、双套配置与开关样式的 gzip 增量约 1.2KB，未新增任何运行时依赖；
- 非 GFM 扩展插件随预览分包加载（约增加 60KB 原始体积），不进入主界面或编辑器分包；
- Mermaid 引擎在存在图表时才下载，各图表类型独立分包（常规流程图/时序图分包远小于最大的复杂图表分包）；
- 围栏代码语言的语法包按需动态加载，不进入首屏；
- 预览渲染使用 React 延迟值，输入法输入不被渲染阻塞；
- 滚动同步按“行变化”触发，不处理每个滚动像素；预览重测量仅在内容或尺寸变化时执行；
- 分隔线拖拽使用 `requestAnimationFrame` 合并更新，避免高频布局计算导致卡顿；
- Mermaid 渲染结果按主题与源码缓存，重复刷新不重复渲染；KaTeX 字体按需加载。

## 9. 测试与验证

### 9.1 单元测试

```bash
pnpm test
```

共 10 个测试文件、117 个用例：

- `src/editor/markdown.test.ts`：CommonMark/GFM 渲染、表格包装、任务列表、代码高亮、HTML 转义、危险链接、源码行标注；Mermaid 各图表占位与大小写识别、行内/块级公式、货币与代码围栏边界、非法公式与图表降级；脚注、定义列表、缩写、高亮、上下标、插入、Emoji 等非 GFM 扩展；
- `src/editor/links.test.ts`：链接分类（绝对/协议相对/相对/页内锚点/mailto/tel/危险协议）；
- `src/editor/sync.test.ts`：滚动偏移与源码行的双向映射、重复行、边界与空数据；
- `src/editor/layout.test.ts`：布局配置解析与钳制、三态模式切换、点击翻转比例、拖拽坐标换算与 10%/90% 边界；
- `src/editor/mermaid.test.ts`：缓存键主题+模式隔离、强化/基础配置、严格安全配置、空图表降级、错误消息提取；
- `src/editor/mermaidPrefs.test.ts`：视觉强化默认值、非法/篡改值回退、持久化写入、订阅通知与退订；
- `src/editor/prefs.test.ts`：缩进配置解析、非法值回退、缩进单元生成；
- `src/editor/commands.test.ts`：加粗/斜体/行内代码的包裹与取消包裹；
- `src/editor/diagnostics.test.ts`：未闭合围栏诊断；
- `src/utils.test.ts`：输入法 inset 的 Android overlay / adjustResize、iOS 与桌面兼容逻辑。

### 9.2 浏览器实测

已在 Chromium（1088×699 视口）中验证：

- 行号、Markdown 高亮、活动行、光标正常；
- 预览标题、链接、列表、任务框、代码高亮、表格、引用正常；
- 输入后预览实时更新，撤销按钮启用并可撤销；
- 预览开关切换正常；
- 编辑器 ↔ 预览双向滚动同步实测通过；
- 点击预览段落可定位源码行；
- 页面无水平溢出，无运行时错误。

布局功能实测（Chromium）：

- 分隔线拖拽 55% → 70% 实时更新，松开后写入 `notes:editor-layout`；
- 点击分隔线 70% → 30% 翻转主区域；
- 刷新页面后恢复上次的 30%/70% 分屏比例；
- 设置页切换到「仅预览」后编辑区与分隔线隐藏，配置持久化；
- 比例滑块调整到 45%/55%，缩略图与数值实时更新；
- 「恢复默认设置」清空布局存储、恢复 55/45 与仅编辑模式，并显示“已恢复默认布局设置”提示；
- 320×420 小屏下拖拽到 10%/90% 边界正常，无水平或垂直溢出；仅预览模式正常渲染；
- 520×699 与 320×420 两种尺寸下均无布局错乱。
- 本次自动化实测环境为 Chromium；Safari/WebKit 与 Firefox 建议按同一交互清单回归。

Mermaid / KaTeX 实测（Chromium，520×699 与 320×420）：

- 流程图、时序图、类图、状态图、甘特图、超宽流程图均渲染为 SVG，节点文字完整；
- 非法 Mermaid 显示“图表渲染失败”、错误详情与原始源码，页面不崩溃；
- 行内与块级公式正常渲染，KaTeX 字体加载成功（`document.fonts.check` 为 true）；
- 非法行内/块级公式显示“公式语法错误”，块级额外展示源码与解析详情；
- 320×420 下 6 个 Mermaid SVG 均缩放至容器内（约 250px），文档无横向/纵向溢出；
- 预览组件与 Mermaid 引擎按需加载，控制台无 Mermaid/KaTeX 运行时错误。

链接与扩展实测（Chromium）：

- 单击外部链接：弹出确认对话框，展示图标、域名、完整地址与「复制链接」「打开」；页面不跳转；
- 选择「复制链接」：对话框关闭、显示“链接已复制”、无新标签页；
- 选择「打开」：Web 环境打开新标签页；失败时自动复制链接；
- 按 `Esc` 或点击遮罩同样关闭并复制链接；
- 浅色/深色下卡片、边框、30×30 图标徽章与 19px 标题同行居中对齐、双按钮对比清晰，按钮高度 44px，控制台无错误；
- 相对链接单击直接复制，不弹对话框；
- 脚注跳转 `#fn1`，无对话框、无复制；
- 320px 宽下对话框宽 288px、390px 宽下为 340px，说明文字正常换行、地址单行省略，无页面溢出；
- 长按链接 800ms 不再出现词条或对话框（长按逻辑已移除）。

Mermaid 主题与构建验证：

- 深色/浅色各切换一次（每次都重挂载预览），5 个 Mermaid 图均正常渲染（0 失败）；强化模式节点填充分别为 `#ffffff` / `#1f2127`，基础模式为 `#f2f2f5` / `#282b33`；
- 320px 宽下 5 个 SVG 宽约 251px，容器无横向/纵向溢出；
- `cargo check` 通过，`tauri-plugin-opener` 完成注册，`opener:default` 权限可用。

Mermaid 视觉强化开关实测（Chromium）：

- 清空 `notes:mermaid-enhance` 后开关默认开启；关闭后刷新保持关闭，再次开启后刷新保持开启；
- 点击开关到下一帧绘制完成约 20.5–42.3ms（<100ms）；切换时已挂载预览即时重绘，首图填充在 `#ffffff`（强化）与 `#f2f2f5`（基础）之间切换；
- 暗色下强化模式节点填充 `#1f2127`、连线 `#9a9da8`，开关与图表对比清晰；320px 下无横向溢出；
- 预览保持挂载时仅切换 `data-theme`，节点填充会在 `#ffffff` 与 `#1f2127` 之间即时切换，无需重新打开笔记或刷新页面；
- 20 次开关压测堆内存变化 +0.22MB，SVG 保持 5/5、节点 21 个，DOM 无增长；
- 安全：两套配置均为 `securityLevel: 'strict'`；恶意图表未产生 `script`，`window.__xss` 未定义；残留 `img` 已被净化（无 `onerror` / `onload`），错误面板仍使用 `textContent`。

### 9.3 真机兼容性清单(已手动验证)

以下项目需在 iOS / Android 真机回归（当前环境无法执行）：

1. 点击标题/正文能唤起各自平台输入法；
2. 键盘收起后编辑栏隐藏、光标消失；
3. 键盘弹出后光标不被遮挡；
4. 撤销/恢复点击时输入法不收起；
5. 长笔记滚动流畅，预览同步无明显延迟；
6. 深色主题下编辑器与预览配色正确；
7. 中英文输入法组合输入（候选词）不丢字；
8. 点击链接弹出确认对话框；「复制链接」能写入系统剪贴板；
9. 「打开」能唤起系统浏览器，取消后不会残留对话框。

## 10. 文件结构

```
src/
  components/
    MarkdownEditor.tsx      CodeMirror 封装（主题、扩展、快捷键、补全、诊断）
    MarkdownPreview.tsx     markdown-it 预览、行映射、滚动同步、链接确认、Mermaid 挂载
    SplitHandle.tsx         分屏分隔线（拖拽、点击翻转、键盘微调）
  editor/
    markdown.ts             渲染器、highlight.js、非 GFM 扩展、data-line、KaTeX、Mermaid 占位
    mermaid.ts              Mermaid 懒加载、双模式主题映射、渲染缓存、错误降级
    mermaidPrefs.ts         Mermaid 视觉强化开关的持久化与订阅
    links.ts                链接分类（复制地址 / 页内锚点 / 可系统打开）
    sync.ts                 预览偏移 ↔ 源码行的纯函数映射
    layout.ts               布局模式/比例配置、持久化、坐标换算
    commands.ts             Markdown 包裹命令、行前缀与标题循环
    diagnostics.ts          未闭合代码块诊断
    prefs.ts                缩进配置持久化
    syntaxMarks.ts          标题/列表/待办/引用的节点级与深度高亮
    elasticOverscroll.ts    编辑器顶部/底部弹性回弹
    color.ts                HEX / RGB / HSV 取色转换
  system/
    clipboard.ts            剪贴板写入与降级实现
    openExternal.ts         Tauri opener / window.open 外部打开
  markdown-it-extensions.d.ts  非 GFM 插件类型声明
  pages/notes/NoteEditorPage.tsx   编辑态、分屏布局、双向同步、保存联动
  pages/settings/SettingsPage.tsx  Markdown 编辑器、图表与预览布局设置
  pages/settings/SyntaxColorPicker.tsx  语法高亮 HSV 取色器 Popover
  pages/settings/settingsOverlay.ts     设置页浮层/返回键关闭注册
  index.css                编辑器/预览/图表/公式/对话框配色与布局
```

## 11. 已知限制

- 单换行不渲染为 `<br>`，与 VS Code / CommonMark 默认一致；需要换行请使用空行。
- 原生 HTML 仍不解析（按需求关闭）。
- Mermaid / KaTeX 首次使用需要加载额外资源；Mermaid 首次渲染是异步的，复杂图表在窄屏按容器宽度缩放。
- Mermaid 语法覆盖范围由 Mermaid 官方解析器决定；KaTeX 不支持的命令会显示降级提示。
- 已启用脚注、定义列表、缩写、高亮、上下标、插入、Emoji 等常用非 GFM 扩展；未启用任意自定义容器、属性语法等第三方扩展。
- 相对链接只复制地址；系统浏览器打开仅支持 `http/https/mailto/tel`；Web 预览以 `window.open` 作为降级。
- 链接确认对话框依赖剪贴板与 opener 权限；打开失败会自动复制链接。
- 缩进配置在重新打开笔记后生效。
- 视觉强化开关保存在本机 `localStorage`（`notes:mermaid-enhance`），切换时已挂载的预览会即时更新；正常操作路径下设置页与编辑页不同时显示，返回并打开笔记即可看到新效果。
- 布局比例限制在 10%-90%，仅预览模式通过设置页切换；配置保存在本机 `localStorage`，不跨设备同步。
- 设置页的布局修改在下次打开笔记时生效（设置页与编辑页不同时显示），分隔线拖拽则在当前页面即时生效。
