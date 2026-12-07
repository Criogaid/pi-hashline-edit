<div align="center">
  <h1>pi-hashline-edit</h1>
  <p>
    <strong>按行锚点修改，而不是凭记忆复述文本。</strong><br />
    为 <a href="https://github.com/earendil-works/pi-coding-agent">Pi</a> 提供带哈希锚点的 <code>read</code>、<code>grep</code>、<code>edit</code>、<code>replace</code> 和 <code>write</code>。
  </p>
  <p>
    <a href="https://github.com/Criogaid/pi-hashline-edit/actions/workflows/ci.yml"><img src="https://github.com/Criogaid/pi-hashline-edit/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/v/@criogaid/pi-hashline-edit" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/npm/l/@criogaid/pi-hashline-edit" alt="license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

Pi 内置的 `edit` 靠匹配模型复述的旧文本来确定修改位置。**pi-hashline-edit** 改为让模型引用简短的 `LINE#HASH` 锚点，并在写入前把每个锚点与磁盘上的文件核对。过期的修改会被拒绝，并指出这一行去了哪里，模型据此重试，而不是改错行。

## 为什么用

- **改到模型想改的位置。** 只要有一个锚点过期，整个调用就被拒绝。
- **无需复述文本。** 空白差异和重复片段不再让修改出错。
- **文件字节不走样。** 保留 BOM、换行符和所有未改动的字节；非法 UTF-8 和 NUL 字节在写入前就被拒绝。
- **安全发布。** 原子写入，并绑定调用实际读取的字节；失败时报告是否已经发布。
- **减少来回。** 修改可以在同一次调用里运行检查，例如 `npm test`。
- **统一的正则方言。** `grep` 和 `replace` 使用 JavaScript 正则，由 ripgrep 筛选候选文件。
- **输出按模型调整。** 结果预算随模型的上下文窗口缩放。

## 工作方式

**1. 带锚点读取。** `read` 或 `grep` 传入 `anchors: true`：

```text
greet.ts · 3 lines
1#EV5B§export function greet(name: string) {
2#GFYR§  return "hello";
3#FNSZ§}
```

**2. 按锚点修改。**

```json
{
  "path": "greet.ts",
  "steps": [{ "action": "replace", "anchor": "2#GFYR", "lines": ["  return `hello, ${name}`;"] }]
}
```

只有第 2 行仍与 `GFYR` 匹配时修改才会生效。内容已变的行碰巧通过校验的概率，默认长度下约为 1/100 万（`hashLen: 2` 时为 1/1,024）。模型收到 `{ "publication": "PUBLISHED" }`，TUI 显示 diff。

**3. 过期的修改被拒绝。** 如果读取之后上方新增了一行，调用不写入任何内容，报告指出这一行移到了哪里（节选）：

```json
{
  "error": "ANCHOR_MISMATCH",
  "publication": "NOT_PUBLISHED",
  "failures": [{ "cited": "2#GFYR", "result": "shifted", "candidate": "3#CTW7", "content": "  return \"hello\";" }],
  "next": "Confirm a candidate or observed anchor is the intended target before reusing it. Otherwise use read or grep with anchors: true."
}
```

模型确认候选后重新提交，新锚点和其他锚点一样再次核对。

## 快速开始

```bash
pi install npm:@criogaid/pi-hashline-edit
```

> [!NOTE]
> 需要 Pi 1.5.0 或更高版本，只处理本地文件。如果使用远程或自定义存储，把 `hashlineEdit.enabled` 设为 `false` 并重新加载 Pi，即可恢复内置工具。

## 工具

| 工具 | 作用 |
| --- | --- |
| `read` | 读取 UTF-8 文本，按模型的输出预算分页。`anchors: false` 不带锚点，token 约少三分之一。图片和含 NUL 字节的文件交给 Pi 内置的 read。 |
| `grep` | 用 JavaScript 正则或字面文本逐行搜索，遵守忽略规则并跳过 `.git`。`anchors: true` 添加编辑锚点。使用 `context` 时，匹配行的行号或锚点后仍是 `§`，上下文行改用 `¦`。 |
| `edit` | 按锚点替换、插入或删除整行。所有操作基于同一份快照，要么全部生效，要么全部不生效。 |
| `replace` | 在单个文件内执行字面或正则替换。每条规则都必须有匹配，匹配重叠时整批拒绝。 |
| `write` | 新建（`mode: "create"`）或覆盖（`mode: "overwrite"`）文件，内容原样写入。 |

`edit` 的操作有 `replace` 和 `delete`（单行，或配合 `end` 的闭区间）、`insert_before` 和 `insert_after`、`prepend` 和 `append`。一次调用最多 [64 个操作](src/pi/edit-tool.ts)，范围不能重叠。范围操作只核对 `anchor` 和 `end` 两行，不逐行核对区间内部；发布前会复核读取的字节，检测到变化时拒绝发布。

路径可以是相对路径、绝对路径、`~`、带 `@` 前缀的路径或 `file://` URL，Windows 上还支持 `/c/...` 形式的盘符路径。必填的布尔字段（`anchors`、`literal`）只接受 JSON `true` 或 `false`。Pi 的 codemode 等脚本拿到的每个成功结果是一个对象，定义见 [`report-schema.ts`](src/pi/report-schema.ts)。

## 修改被拒绝时

参数和锚点校验失败时不会改动文件。报告指出相关字段，每个参数问题附带 `fix`，锚点失败附带恢复候选和一条 `next`；重新提交的锚点会再次核对。发布期间或发布后的失败会标明 `NOT_PUBLISHED`、`PUBLISHED` 或 `UNKNOWN`，重试前先按 `next` 处理。正则语法错误保留 V8 的诊断，工具不会自行切换为字面匹配。

## Action Fusion

`edit`、`replace`、`write` 接受 `then_run`，在修改成功后立即运行一条命令：

```json
{
  "path": "src/foo.ts",
  "replacements": [{ "find": "oldName", "literal": true, "replace": "newName" }],
  "then_run": { "command": "npm test", "timeout": 60 }
}
```

命令通过会话自己的 Bash 工具执行，审批和钩子照常生效。报告分别给出发布状态和命令状态，命令失败不会回滚文件。

## 配置

在 `~/.pi/agent/settings.json` 或项目的 `.pi/settings.json` 中添加 `hashlineEdit`：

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
| `actionFusion` | `true` | 允许使用 `then_run`。 |
| `hashLen` | `4` | 锚点哈希长度，2–8。 |
| `shiftRadius` | `15` | 锚点过期时先在附近多少行内查找，再查全文件，0–100；`0` 关闭恢复查找。 |
| `read.defaultLimit` | `2000` | 未指定 `limit` 时每次 read 的行数。 |
| `read.maxKiB` | 按模型 | read 的固定上限，1–4096 KiB。 |
| `grep.defaultLimit` | `100` | 未指定 `limit` 时每次 grep 的匹配数。 |
| `grep.defaultContext` | `0` | 每个匹配前后的上下文行数，0–20。 |
| `grep.regexTimeoutMs` / `replace.regexTimeoutMs` | `5000` | 单次正则计算的时限，3000–300000 毫秒。 |

项目中的 `hashlineEdit` 会整体替换全局配置，非法值回退为默认值。修改设置后需重新加载 Pi。以[配置 schema](src/pi/config.ts) 为准。

## 输出预算

预算根据模型声明的上下文窗口计算，每 token 计一字节，最高 4 MiB：带锚点的 read 行获得四分之一，grep 载荷获得八分之一。384,000 token 的模型每次 read 为 93.8 KiB，每次 grep 为 46.9 KiB；窗口未知时默认为 64 KiB 和 50 KiB。`read.maxKiB` 覆盖 read 上限。截断的结果会说明如何继续，例如 read 的 `nextOffset`。所有预算定义在 [`budgets.ts`](src/pi/budgets.ts)。

## 限制

- 锚点是简短的校验和：可能碰撞，也不能证明模型读过这一行。
- 只编辑 UTF-8 文本。
- 没有跨进程锁，也没有多文件事务。
- 覆盖写入保留符号链接，只发布到只有一个硬链接的普通文件。
- Grep [允许单行](src/pi/grep-search.ts)最多 64 × 1024² 个 UTF-16 单元，最多四个 worker，每个堆上限 512 MiB。全范围回退扫描在排队文件达到 [256 MiB](src/pi/grep-candidates.ts) 时停止加入，ripgrep 记录上限为 [16 MiB](src/pi/rg-process.ts)。

## 开发

`npm run format:check`、`npm run typecheck` 和 `npm run test:all`（两套测试，与 CI 一致）。模块职责见 [`src/core/AGENTS.md`](src/core/AGENTS.md) 与 [`src/pi/AGENTS.md`](src/pi/AGENTS.md)；[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 列出借鉴的技术。

提问和报告缺陷请到 [GitHub issues](https://github.com/Criogaid/pi-hashline-edit/issues)。欢迎提交 pull request，请遵循 [`AGENTS.md`](AGENTS.md) 中的约定。

## 许可证

[MIT](LICENSE)
