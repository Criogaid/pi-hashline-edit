# @criogaid/pi-hashline-edit

[![CI](https://github.com/Criogaid/pi-hashline-edit/actions/workflows/ci.yml/badge.svg)](https://github.com/Criogaid/pi-hashline-edit/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) [![npm downloads](https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) [![license](https://img.shields.io/npm/l/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit)

[English](README.md) · 简体中文

为 [Pi](https://github.com/earendil-works/pi-coding-agent) 提供基于行哈希锚点的文件编辑：修改行时引用锚点，写入前与当前文件核对。

模型引用 `read` 或 `grep` 输出中的锚点来修改行。过期或错误的修改会被拒绝，并附带足够的信息让模型自行纠正，而不是悄悄改错行。

## 目录

- [优势](#优势)
- [安装](#安装)
- [用法](#用法)
- [工具](#工具)
- [修改被拒绝时](#修改被拒绝时)
- [Action Fusion](#action-fusion)
- [配置](#配置)
- [输出预算](#输出预算)
- [限制](#限制)
- [开发](#开发)
- [贡献](#贡献)
- [许可证](#许可证)

## 优势

- **改到模型想改的位置。** 每一行都带一个简短的 `LINE#HASH` 锚点。模型看过之后文件如果变了，修改会被拒绝，报告会指出这一行移到了哪里。
- **不靠文本匹配。** 模型不需要原样复述旧文本，空白差异、重复片段和大段代码不再导致修改失败或改错地方。
- **文件字节不走样。** 保留 BOM、CRLF/LF 换行、文件末尾换行和所有未改动的字节；非法 UTF-8 和 NUL 字节在写入前就被拒绝。
- **安全写入。** 先写临时文件，再通过 link 或 rename 原子发布；读改写调用绑定实际读取的字节，出错时明确告知文件是否已经发布。
- **减少来回。** 修改可以顺带一条后续命令，例如 `npm test`（[Action Fusion](#action-fusion)）。
- **统一使用 JavaScript 正则。** `grep` 和 `replace` 都采用模型熟悉的 JavaScript 正则语义，同时借助 ripgrep 快速筛选候选文件。
- **输出按模型调整。** 结果大小随所选模型的上下文窗口缩放：小模型不会被撑爆，大模型也不会信息不足。

## 安装

```bash
pi install npm:@criogaid/pi-hashline-edit
```

需要 Pi 1.5.0 或更高版本。扩展只处理本地文件；如果使用远程或自定义存储，把 `hashlineEdit.enabled` 设为 `false` 并重新加载 Pi，即可恢复内置工具。

注册时，扩展查询 Pi 加载器的工作目录。Windows 使用 Windows 脚本宿主（`cscript.exe`），脚本无法返回有效路径时回退到 Windows PowerShell。macOS 和 Linux 使用 `/bin/pwd`。

## 用法

Pi 的模型会自动使用这些工具。调用 `read` 时传入 `anchors: true` 即可获得用于编辑的行锚点。

```text
greet.ts · 3 lines
1#ZR63§export function greet() {
2#GFYR§  return "hello";
3#FNSZ§}
```

模型把锚点复制到 `edit` 中：

```json
{
  "path": "greet.ts",
  "steps": [{ "action": "replace", "anchor": "2#GFYR", "lines": ["  return \"hello, hashline\";"] }]
}
```

只有第 2 行当前的校验值仍与 `GFYR` 匹配时，修改才会成功。内容已变的行碰巧通过校验的概率，默认长度下约为 1/100 万，`hashLen: 2` 时为 1/1,024。TUI 显示 diff，模型收到一份简短的 JSON 报告。

`edit` 和 `replace` 卡片用操作中原样复制的整行划分 diff 区段。修改前后都有的 BOM 留在文件头，原样复制的首行正文仍可以确定保留的是哪一条重复行。增删相邻行导致末行换行符变化时，原样复制的末行正文也可以确定保留的是哪一条重复行。每个区段按增删合计最多 128 行尝试对齐。超过上限时，卡片保留来源已确定的行，其余修改前后的行成块显示。

## 工具

扩展替换 Pi 的 `read`、`grep`、`edit`、`write`，并新增 `replace`。

| 工具 | 作用 |
| --- | --- |
| `read` | 读取 UTF-8 文本，按模型的输出预算分页。`anchors: true` 添加标题和编辑锚点。`anchors: false` 只返回各行，token 约少三分之一。CRLF 显示为 LF，独立的回车符显示为 `␍`。图片和含 NUL 字节的文件交给 Pi 内置的 `read`，不添加 Hashline 标题。 |
| `grep` | 用 JavaScript 正则或字面文本搜索文件和目录。默认的 `content` 模式保留文件标题和行号，`anchors: true` 给有效 UTF-8 行添加编辑锚点，`anchors: false` 返回普通带行号的文本。`files` 和 `count` 分别返回路径和计数。设了 limit 时保留遍历顺序中的前若干条匹配。搜索目录时遵守忽略规则，正向 `glob` 匹配到的文件和目录除外。目录搜索会跳过 `.git` 和链接目录，在 `path` 指定的目录之下也是如此。在 `path` 中直接指定被忽略的文件或这些目录本身即可搜索它。 |
| `edit` | 按锚点替换、插入或删除整行。一次调用中的所有操作基于同一份快照，要么全部生效，要么全部不生效。 |
| `replace` | 在单个文件内批量执行字面或正则替换。每条规则都必须有匹配，匹配区域重叠时整批拒绝。 |
| `write` | 新建文件（`mode: "create"`）或覆盖文件（`mode: "overwrite"`），内容原样写入，缺失的父目录会一并创建。 |

调用这些工具的脚本（例如 Pi 的 codemode）拿到的每个成功结果是一个对象，而不是结果文本：对象里是报告的各个字段，`read` 和 `grep` 另把正文放在 `text` 里。报告因为正文或调用本身已经体现而省略的事实，对象里也有：`grep` 的结果始终带 `matches` 和 `files`；`read` 至少返回一行且其后还有行时始终带 `nextOffset`，包括窗口由调用方的 `limit` 截止的情况（首行过长放不下时不返回任何行，结果带 `lineTooLong`，不带 `nextOffset`）；带 `then_run` 的修改包含命令状态和 Bash 提供的原生结构化字段。例如，被默认行数截断的读取是 `{ text, nextOffset, next }`，新建文件是 `{ publication }`；读图片时拿到 Pi 的图片块；读含 NUL 字节的文件时拿到 `{ text }`，内容是 Pi 原版 read 的输出，续读提示写在这段文本里。`write`、`edit`、`replace` 的结果和文件现有内容相同时不算失败：调用正常返回，`publication` 是 `NOT_PUBLISHED`，没有写入任何内容。调用失败时脚本收到异常，内容是报告文本。

### 路径

文件路径支持相对路径、绝对路径、`~`、可选的前导 `@` 和 `file://` URL。Windows 还支持 `/c/work/file.txt`、`/mnt/c/work/file.txt`、`/cygdrive/c/work/file.txt` 等 shell 盘符路径。相对路径以工作区目录为基准解析。

路径输入会把 U+202F 等部分 Unicode 空格归一化为普通空格。要精确读取文件名中含有 Unicode 空格的文件，请传入经过百分号编码的文件 URL，例如 `file:///home/me/space%E2%80%AFname.txt` 对应含有 U+202F 的文件名。`read` 和 `grep` 返回的路径，以及报告的 `missing` 里列出的路径，都可以直接传回工具，在所有平台上都用 `/` 作分隔符；请保留返回的写法，包括 URL 转义。`read` 将图片和含 NUL 字节的文件交给 Pi 时，也使用相同的路径语法。

### grep

Grep 按传入顺序访问各个搜索路径，在每个根路径内采用 ripgrep 的有序目录遍历。重复候选路径只在第一次出现时搜索。这不是对所有文件完整路径做全局字典序排序。不存在的路径列在报告的 `missing` 中（超出诊断块的路径计入 `omittedMissing`），其余路径照常搜索；只有全部路径都不存在，或某个不存在的路径含通配符时，调用才以 `PATH_NOT_FOUND` 失败。

Grep 用带 `m` 标志的原生 JavaScript 正则匹配 LF 视图（把 CRLF 换行显示为 LF 的文件文本）；`ignoreCase` 会加上 `i`，grep 不接受其他标志。不设 `multiline` 时逐物理行搜索；设为 true 时搜索整个文件，返回匹配涉及的每一物理行。上下文行不计入 `limit`；显示上下文行时，同一文件里行号不相邻的两组行之间有一行 `--`。content 输出会重读匹配文件，略过版本（文件字节的 SHA-256）已变的文件；`files` 和 `count` 直接报告搜索时的快照，不做第二次读取。扫描不完整时，报告会给出诊断或扫描上限。

grep 卡片以转义形式显示文件路径和计数行中的终端控制字符。`content` 模式隐藏匹配行的锚点哈希，并折叠共有缩进。

### replace

`replace` 在相同的 LF 视图上匹配，开头的 BOM 也参与匹配。组装文件时，原 BOM 保持在字节零处，即使匹配包含它或在它前面插入内容。替换包含文件头的匹配时，替换文本开头复制的 BOM 复用原文件头；显式插入或位于正文中的 U+FEFF 字符仍作为内容保留。若需连同 BOM 一起替换完整文件内容，使用 `write`。

### edit

`edit` 的操作：

| `action` | 效果 |
| --- | --- |
| `replace` / `delete` | 替换或删除一行；配合 `end` 处理闭区间范围。 |
| `insert_before` / `insert_after` | 在锚点前或后插入行。 |
| `prepend` / `append` | 在文件开头或末尾插入行。 |

一次调用最多 [64 个操作](src/pi/edit-tool.ts)。一次调用中的范围不能重叠，相邻两行之间的每个位置最多一次插入。位于替换或删除区间起点的插入放在该区间之前。

范围操作核对给出的 `anchor`、`end`，不逐行验证区间内部的内容。调用前其他位置的变化不会使未改变的锚点失效；发布前会复核修改操作实际读取的字节，检测到变化时拒绝发布。

`edit` 保留文件开头的 UTF-8 BOM。替换首行时可以带上原 BOM，不会写入两份；在开头新增或插入的行中，U+FEFF 按正文保留。

`edit` 调用先给出定位信息：`path`、`steps`，再是可选的 `then_run`。每个操作先给出动作和范围，再给出替换内容：`action`、`anchor`、可选的 `end`，最后是 `lines`。参数流式输出时，TUI 可以先显示文件和目标范围。

### 参数

模型能看到每个工具完整的参数 schema，定义位于 [`src/pi/`](src/pi/) 下的各工具文件。

`read` 和 `grep` 的默认 `content` 模式都要求显式传入 JSON 布尔值 `anchors`。`grep` 的 `files` 和 `count` 模式可以省略 `anchors`。启用约束采样时，提供方用 `null` 表示省略的字段。

在提供方支持时，所有工具都请求约束采样（Pi 的 `constrainedSampling`：提供方把模型输出限制在工具的 strict JSON schema 内），模型因此无法写出 schema 未声明的字段或取值，也无法超出 edit 的操作数上限。这时调用中没用到的可选字段都写 `null`，edit 每个操作里其 `action` 用不到的字段也一样。出于同一原因，grep 的 `pattern`、`path` 和 `glob` 只接受数组；在其他提供方上，Pi 会把单个字符串包成数组。

工具用 Pi 的转换规则检查参数的结构化克隆快照，再把该快照交给 Pi 转换并校验。`tool_call` 钩子收到转换后的值。工具在钩子运行后重新取快照，校验通过后用它执行操作。钩子改写的参数也必须符合工具的 schema 和操作规则。对普通对象和数组，两份快照均复制自有、可枚举的字符串键属性，其中的数组不能有空洞或命名属性。两次检查都会按元素的 schema 检查单值，并报告原参数中的路径，例如 `steps.lines[1]`。如果钩子在数组字段留下单值，该字段仍无法通过 schema 校验。参数无效时，工具在访问文件前返回 `INVALID_ARGUMENTS`，数组形状错误只报告首个出错路径。操作数组应按 schema 提交。Pi 先移除可选的 `null` 字段，再把单值包成数组：`replacements: [{ ..., flags: null }]` 会省略 `flags`，而 `replacements: { ..., flags: null }` 会把它转为字符串 `"null"`，随后 flags 校验失败。

## 修改被拒绝时

参数和锚点校验失败时不会改动文件。报告会给出错误码和相关字段。参数问题按字段给出 `fix`，锚点失败给出一条 `next` 恢复指引。锚点过期时，`failures` 给出找到的候选锚点，`candidateNeighborhoods` 在字节预算内补充候选位置附近的行。附近行中会去掉 `failures` 已显示的行。调用方确认目标后重新提交，`edit` 会再次核对提交的锚点。

发布期间或发布后的失败会明确标记 `NOT_PUBLISHED`、`PUBLISHED` 或 `UNKNOWN`。重试前应遵循报告的 `next`：发布后的错误可能意味着所需修改已经写入磁盘。

文件操作本身的参数有误（包括范围写反）时，工具在访问文件前逐项报告字段的含义和修正方法。`grep` 或 `replace` 的正则语法错误保留 V8 原始诊断，并附带 `fix`：原样匹配文本时用 `literal: true`，确实需要正则时修正表达式。工具不会自动切换模式。

## Action Fusion

`edit`、`replace`、`write` 可以带一个可选的 `then_run` 命令，在修改成功后立即运行：

```json
{
  "path": "src/foo.ts",
  "replacements": [{ "find": "oldName", "literal": true, "replace": "newName" }],
  "then_run": { "command": "npm test", "timeout": 60 }
}
```

命令通过会话自己的 Bash 工具执行，审批、覆盖和钩子照常生效。Fusion 把命令交给会话前，会确认修改成功且文件仍是刚写入的内容；命令结束后会再次检查。其他写入者仍可能在等待审批或命令执行时改动文件。`then_run` 参数有误时，有效的文件操作仍会完成。结果里的 `publication` 表示文件的实际发布状态，`then_run.status` 为 `failed`，并附有具体的参数诊断。Bash 不会启动。要重试命令，修正参数后单独调用 `bash` 即可。命令失败不会回滚文件。模型按顺序收到会话 Bash 最终结果的文本和图片内容块，保留原生格式、限制和截断，后面是独立的修改报告，其中 `then_run` 写明命令状态。Hashline 不对这些内容块应用字段预算。脚本收到 `then_run.status`，以及 Bash 提供的原生结构化字段：`output`（原始标准输出和标准错误，可以为空）、`truncated`、可选的 `full_output_path`、`exit_code` 和 `wall_time_seconds`。审批拦截、超时、跳过命令或未提供原生结构化结果的覆盖可以只有状态；诊断信息显示在内容中。如果自定义 Bash 调用修改类工具，而目标已在 Fusion 队列中，这次修改会直接报错，不会等待队列。TUI 把修改和命令分成两张卡片显示，Bash 发出第一条执行进度后，命令卡片按实际生效的超时值倒计时。

修改调用在 Fusion 队列中等待时可以取消，取消后不会写入文件。前面的修改和命令仍占有队列。

命令卡片使用 Pi 原生工具组件处理鼠标点击和全局展开快捷键，输出更新或屏幕重绘时保留各自的展开状态。内置 Bash 渲染器直接显示命令的内容、完整输出路径和截断信息。命令卡片保存这些值以供会话恢复；当前支持的 Pi API 无法取得其他扩展自定义的 Bash 渲染器。

## 配置

在 Pi 的全局设置（`~/.pi/agent/settings.json`）或项目的 `.pi/settings.json` 中添加 `hashlineEdit`：

```json
{
  "hashlineEdit": {
    "enabled": true,
    "actionFusion": true,
    "hashLen": 4,
    "shiftRadius": 15,
    "read": { "defaultLimit": 2000 },
    "grep": { "defaultLimit": 100, "defaultContext": 0, "regexTimeoutMs": 5000 },
    "replace": { "regexTimeoutMs": 5000 }
  }
}
```

| 设置项 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 注册扩展的工具。 |
| `actionFusion` | `true` | 允许修改类工具使用 `then_run`。 |
| `hashLen` | `4` | 锚点哈希长度，2–8。 |
| `shiftRadius` | `15` | 锚点过期时先在附近多少行内查找，再查全文件，0–100；`0` 关闭恢复查找。 |
| `read.defaultLimit` | `2000` | 调用未指定时返回的行数，与 Pi 内置 read 一致。 |
| `read.maxKiB` | 按模型 | read 输出的固定上限，1–4096 KiB。 |
| `grep.defaultLimit` | `100` | 调用未指定时返回的匹配行数。 |
| `grep.defaultContext` | `0` | 每个匹配前后的上下文行数，0–20。 |
| `grep.regexTimeoutMs` / `replace.regexTimeoutMs` | `5000` | 单次正则计算的时限，3000–300000 毫秒。 |

扩展以 Pi 的工作目录（嵌入时为 SDK 会话的 `cwd`）为基准读取 `.pi/settings.json`，也以它解析工具的相对路径。项目中的 `hashlineEdit` 会整体替换全局配置；非法值回退为默认值。修改设置后需重新加载 Pi。`enabled: false` 保留 Pi 内置工具；`actionFusion: false` 不再为新调用提供 `then_run`，但仍显示已保存的命令卡片。以 [配置 schema](src/pi/config.ts) 为准。

## 输出预算

输出预算根据所选模型声明的上下文容量计算，不使用剩余上下文。容量已知时按每上下文 token 一字节计，最高 4 MiB。带锚点的 read 行获得其四分之一，grep 载荷获得八分之一，各至少 512 字节；384,000 token 的模型每次 read 为 93.8 KiB，每次 grep 为 46.9 KiB。诊断块获得容量的四分之一，至少 512 字节；自由文本字段获得诊断块预算的四分之一，至少 128 字节。Grep 预览按每 100 字节 grep 载荷保留一个 UTF-16 单元，至少 500 个。文件的第一行若放在文件标题之后会超出载荷，就进一步缩窄到放得下为止，`linePreviewLimit` 报告所显示预览中最窄的宽度。定义和回退值位于 [`budgets.ts`](src/pi/budgets.ts)。

参数拒绝报告序列化为 JSON 后不超过诊断块预算。编辑失败时，失败条目列表和候选锚点的上下文各按紧凑 JSON 计入一个诊断块，只省略完整条目或整行，并给出省略数量；replace 未匹配的规则列表和缺失路径列表同样如此。

模型容量未知或非法时，默认上限为 read 行 64 KiB、grep 载荷 50 KiB、每个诊断块 16 KiB、每个自由文本字段 4 KiB、每条 grep 预览 500 个 UTF-16 单元。显式设置 `read.maxKiB` 只覆盖 read 上限。每次执行使用开始时取得的预算快照。

Read 因默认行数或字节预算截断窗口时会报告 `nextOffset`；只有调用方指定的 `limit` 生效时不额外报告 `nextOffset`。首行放不下时报告 `lineTooLong`，其值为字节上限。传 `anchors: false` 时，`offset` 超过最后一行会以 `OFFSET_PAST_END` 失败，并给出文件的 `totalLines`；从第一行读空文件返回空文本。Grep 分别报告载荷和行预览的截断，非法 UTF-8 的普通预览不带编辑锚点。

grep 载荷被截断时，只有去掉上下文后能在相同字节预算内多显示至少一条匹配行，报告才提示用 `context: 0` 重试；否则提示缩小搜索范围。依据部分预览重写前需检查完整行：`invalidUtf8` 列出的路径使用 Bash，有效 UTF-8 使用 `read`。

如果 grep 首行放不下列范围标记，预览会保留一个完整字符，用省略号表示省去的正文。只放得下省略号时，`linePreviewLimit` 为零。

## 限制

- 锚点是简短的校验和：能发现内容变化和行位移，但可能碰撞，也不能证明模型真的读过这一行。
- 只编辑 UTF-8 文本，不支持 UTF-16 和旧式代码页。
- 版本检查能发现大多数并发修改，但没有跨进程锁，也没有多文件事务。
- 覆盖写入时保留符号链接、改写其指向的文件。发布前会检查路径是否仍解析到同一位置，以及目标是否仍是只有一个硬链接的普通文件。
- Grep 的[搜索限制](src/pi/grep-search.ts)允许 multiline 文件最多 64 MiB、单条物理行最多 64 × 1024² 个 UTF-16 单元。最多使用四个匹配 worker，每个 worker 的 V8 老生代堆上限为 512 MiB；单次正则计算受配置中的超时约束。
- 候选发现回退到作用域内所有文件时，累计排入队列的文件大小达到 [256 MiB 扫描预算](src/pi/grep-candidates.ts) 后停止继续加入文件；最后一个文件可以使总量超过该阈值。报告会指出预算是否阻止了后续文件的扫描。Ripgrep 协议记录的[上限为 16 MiB](src/pi/rg-process.ts)，其 stderr 最多保留 64 KiB（开头和结尾）。候选分析不支持或超限时会扩大候选范围，最终匹配仍由 JavaScript 决定。

## 开发

| 命令 | 检查内容 |
| --- | --- |
| `npm run format:check` | 格式。 |
| `npm run typecheck` | 源码、测试和基准测试的类型。 |
| `npm test` | 核心与工具测试。 |
| `npm run test:integration` | 真实 ripgrep、大文件、已安装包和真实 Pi 会话。 |
| `npm run test:all` | 两套测试，与 CI 一致。 |
| `npm run test:cartesian` | 耗时较长的笛卡尔积正则矩阵；修改正则翻译或预筛后运行。 |

报告字段和错误码定义在 [`report-schema.ts`](src/pi/report-schema.ts)。模块职责见 [`src/core/AGENTS.md`](src/core/AGENTS.md) 与 [`src/pi/AGENTS.md`](src/pi/AGENTS.md)。[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 列出了借鉴的技术和测试用例。

## 贡献

提问和报告缺陷请到 [GitHub issues](https://github.com/Criogaid/pi-hashline-edit/issues)。欢迎提交 pull request：请先运行[开发](#开发)一节的检查，并遵循 [`AGENTS.md`](AGENTS.md) 中的提交约定。

## 许可证

[MIT](LICENSE)
