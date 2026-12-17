# grow-loop

[统一开发仓](https://github.com/Trunks820/grow) · [反馈问题](https://github.com/Trunks820/grow/issues) · 本仓随正式版自动更新。用 Git 安装的用户可以继续在原目录运行 `git pull`。

[![Tests](https://github.com/Trunks820/grow-loop/actions/workflows/test.yml/badge.svg)](https://github.com/Trunks820/grow-loop/actions/workflows/test.yml)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`grow-loop` 帮助 Codex、Claude Code、DeepSeek Harness 等宿主按工作包完成代码交付。总控按 CLI 返回的动作派活，由 CLI 运行本机验证，再由审查者关包，总控登记本地提交。CLI 管理修复预算、人工门禁、教训和证据，其他宿主可以接着同一状态目录继续执行。[0.5.0 变更记录](CHANGELOG.md)

## 快速开始

需要 Node.js 18 或以上版本和 Git，无需安装第三方依赖。克隆项目后可在仓库里运行 `npm test`，怎么验证改动见 [VERIFY.md](VERIFY.md)。Node.js 18.0.0 可用 `node test/grow-loop.test.mjs` 直接运行测试文件。

把本项目目录链接到宿主的 Skill 目录即可让宿主读取 `SKILL.md`。直接运行下面的 Node 命令，或者在已经链接 CLI 的环境中用 `grow-loop` 代替 `node /path/to/grow-loop/bin/grow-loop.mjs`。

在目标仓库执行以下两种初始化命令中的一种。已有工作区时，可按桥接指南追加交接包。[清单格式、交接导入与替换](docs/UPSTREAM-BRIDGE.md)

```sh
node /path/to/grow-loop/bin/grow-loop.mjs init --manifest delivery.json --profile standard-test
node "/path/to/grow-loop/bin/grow-loop.mjs" init --handoff task.manifest.json --profile standard-test
```

- `standard-test` 允许按需补测试，初始验证命令是 `npm test`。
- `live-smoke` 禁止新增单测，初始化后配置项目的构建、已有回归检查和隔离环境实测脚本。
- 不在目标仓库时，通过 `--repo <dir>` 指定仓库。状态默认在 `<repo>/.loop/`，初始化将它加入 `.gitignore`，可用 `--no-gitignore` 跳过。使用 `--state-dir <dir>` 或 `GROW_LOOP_STATE_DIR` 指定外置状态目录时，CLI 不改仓库的 `.gitignore`。后续命令沿用同一工作区。

按总控协议配置执行器和验证命令，补齐包范围及任务书所需的内容，再探活和读取下一步。[总控执行协议](SKILL.md#coordinator-execution-protocol-mode-a)

```sh
node /path/to/grow-loop/bin/grow-loop.mjs probe
node /path/to/grow-loop/bin/grow-loop.mjs next
```

`next` 返回本包当前动作。按总控协议依次派发实现、运行验证、完成审查、登记本地提交，再读下一步。全部包完成后生成脱敏证据。外部操作遵守 [Approval Envelope 和 Zero-Custody 红线](SKILL.md#mandatory-security--governance-red-lines)。

## 先选本机审查者

在任意目录运行 `node "/path/to/grow-loop/bin/grow-loop.mjs" probe --local`。无需初始化项目。Loop 先看会话环境变量，认不出或冲突时沿父进程链找最近的 AI 工具（Antigravity、Claude Code、Codex、Cursor、DSH、Grok）来识别宿主，再列出 PATH 中其他可启动的工具和可选模型，由你决定这次需求交给谁复核。仍认不出时先确认，再传 `--host <工具名>`。审查员的 `model` 写 `default` 就用该 CLI 自己的默认模型。

| 结果 | 可以确认的事 |
| --- | --- |
| `found` 和 `cli_status` | 找到命令、版本检查成功是两步。当前工具会被排除。 |
| `detection_only` | 只发现了安装线索，未调用该程序，也不会把它放入审查候选。 |
| `auth_status` | 仅 `verified_by_cli` 表示 CLI 自报已登录。额度、目标模型权限仍未知。 |
| `adapter_read_only` | 当前适配器是否提供只读派审参数。AGY 和 Grok 可发现，DSH 有执行适配器，三者仍需确认只读接入方式。 |
| `cross_model_verified` | 本机探测不运行模型，始终为 `false`。不同工具可能调用同一个模型。 |

选定后，总控用本次需求编号和选择指纹在每次使用前复核。你可以随时改选。失效时重新询问。这个命令不派活、不写 `.loop`、不扣审查次数。已配置工作区仍用原有的 `probe` 和 `dispatch`。[选择和复核参数](docs/ADAPTER-SPEC.md#local-reviewer-selection)

内置目录之外的工具也能被发现。重新检测会查找本机 JetBrains、Zed 的 ACP 命令、全局 npm 包的 Agent 声明和部分具有明显特征的程序名。在 Windows 和 macOS 上还会检查常见的桌面应用位置。只读本机元数据，检测过程中不会自动安装或运行新发现的程序。只有名称匹配时可能误报。找不到安装信息、使用通用启动器或命令名没有特征时也可能漏报。

查看 `tools` 里的 `detection_only` 可分辨 `acp`、`package`、`name`、`desktop` 等线索。它们不会自动进入审查候选，若要主动派给其他 CLI，请单独核对并配置 `custom-cmd`。

## 减少重复工作

同包返修默认续用执行者的开发会话。收尾复审默认续用同一审查员的只读会话。两边各用自己的上下文，每轮仍按最新任务书、代码和验证证据重新核对。换包、换执行实例或换模型时重新开始。需要从头做时，预演和正式派单都传 `--fresh`。可以在对应执行实例上设置 `"auto_resume": false`。

Codex 和 Claude 实例可在 `config.json` 的对应 `executors.<实例名>` 中按阶段指定推理强度。例如，仅给已经选定的审查员增加下列字段，保留其他配置：

```json
{
  "reasoning_effort_by_stage": {
    "review": "high",
    "recheck": "medium",
    "high_risk": "high"
  }
}
```

未配置时保留实例原有设置。执行者还可以指定 `implement` 和 `repair`。使用前通过 `dispatch --dry-run` 确认实际参数和工具支持情况。[续用条件和推理强度](docs/ADAPTER-SPEC.md#dispatch-state-and-resume)

Loop 负责正式验证。开发时按需定位和复现，避免为了交回再跑一遍完整构建。验证配置中的 JDK、Maven、Gradle 目录和 `path_prepend` 默认也用于外部开发进程，可设置 `verification.share_build_env` 为 `false` 关闭。[构建环境和验证命令](docs/UPSTREAM-BRIDGE.md#verification-settings)

`report` 显示已记录的阶段耗时、续用请求、首审通过和一档升级比例。每包明细在 `evidence.md` 第 6 节。比较相似工作包的执行、返修和审查时间后，再决定是否调档。首审通过率低且频繁升级时，优先检查任务书、工具环境和执行者选型。

## 包的开工顺序

`next` 按依赖挑包。清单顺序只在几个包都能开工时决定先后。

- 还没开工的包，要等 `depends_on` 里的包都登记提交才能开工。排在前面但还在等的包会被跳过，先做后面能开工的包，前置包提交后再回来做它。依赖可以指向清单后面的包，CLI 不改清单顺序。
- 当前包已经开工（实现、验证、审查、待提交）或停在人工关口时，`next` 一直返回它，不会跳到别的包。已经排到、前置包也齐了的包同样保留，改清单顺序不会把它换掉，只影响之后挑包。
- 剩下的包都开不了工时，`next` 返回 `BLOCKED_DEPENDENCY`，逐个列出每个包卡在哪：在等哪个包、依赖的包不存在、依赖的包已从清单删掉但没做完，或者和别的包互相等。改清单里的 `depends_on` 并确认清单改动，或用 `record external` 登记已在 loop 外做完的前置包，再运行 `next`。
- 包开工前要有目标（`goal`）、至少一个范围文件（`scope_files`）和至少一条验收标准（`acceptance_criteria`），从 grow-me 导入的包还要有 `risk` 和 `tags`。缺了 `next` 返回 `NEEDS_FILL` 并列出缺的字段，包不开工，`dispatch` 和 `record implement` 也不放行。已经开工的包不再检查。
- `init`、`import`、`manifest-ack`、`pack insert` 以及其他改到依赖的清单写入，遇到互相等的包或指向不存在的包会直接报错。`init --force` 会清掉提交记录，所以沿用的清单也要过这道检查。已经保存的旧工作区照常打开，改到依赖时才检查。

## 命令清单

运行 `grow-loop --help` 查看命令用法。

| 用途 | 命令 | 说明 |
| --- | --- | --- |
| 准备工作区 | `grow-loop init`、`grow-loop import`、`grow-loop manifest-ack` | [清单与交接](docs/UPSTREAM-BRIDGE.md) |
| 核心想法 | `grow-loop ideas` | 方案开头那几条「最要紧的是什么」，每份任务书都带；人改主意时换新的。[清单与交接](docs/UPSTREAM-BRIDGE.md#conversion) |
| 查看和推进 | `grow-loop probe`、`grow-loop status`、`grow-loop next`、`grow-loop dispatch`、`grow-loop verify` | [运行工作包](SKILL.md#coordinator-execution-protocol-mode-a) |
| 登记结果 | `grow-loop record implement`、`grow-loop record verify`、`grow-loop record review`、`grow-loop record commit` | [总控执行协议](SKILL.md#coordinator-execution-protocol-mode-a) |
| 外部收口 | `grow-loop record external --pack <ID> --note "<在外面做了什么>"` | 登记已在 loop 外完成的包，解锁依赖它的后续包。 |
| 中途改动 | `grow-loop pack insert`、`grow-loop pack tier`、`grow-loop pack scope`、`grow-loop forward`、`grow-loop todo add`、`grow-loop todo list`、`grow-loop todo dismiss` | [中途改动示例](#中途改动) |
| 错题本 | `grow-loop lesson list`、`grow-loop lesson add`、`grow-loop lesson disable`、`grow-loop lesson share` | 一条一张卡片，项目的放 `loop-lessons/`，跟代码一起提交。[错题本](SKILL.md#step-5--keep-the-lesson-book) |
| 回填决定 | `grow-loop status --format shell`、`grow-loop answer`、`grow-loop resume` | [壳接口](docs/SHELL-API.md) |
| 汇报进度 | `grow-loop report` | 从台账算出的中文战报，汇报时贴原文 |
| 导出证据 | `grow-loop evidence` | [本地提交与证据](SKILL.md#step-8--commit-locally-and-generate-evidence) |

## 中途改动

```bash
grow-loop pack insert --file followup.json --after W01 --reason "先补迁移检查"
grow-loop pack insert --file prerequisite.json --before W02 --reason "先补测试数据"
grow-loop pack tier --id W02 --tier tier2 --reason "需要跨模块修改"
grow-loop pack scope --id W02 --add src/a.mjs,src/b.mjs --reason "本包处理权限边界" --todo T001
grow-loop forward --from W01 --to W03 --text "补查旧客户端兼容性" --reason "W03 负责客户端"
grow-loop forward --to W03 --todo T002 --reason "在兼容性包处理"
grow-loop todo add --pack W02 --text "src/c.mjs：缺少超时处理" --reason "实现时发现超范围问题"
grow-loop todo list
grow-loop todo dismiss --todo T003 --reason "已确认现有重试覆盖该场景"
```

- `pack insert` 从 UTF-8 JSON 文件读取单个包对象。`--after` 在新包未写 `depends_on` 时让它依赖锚点，并让原来依赖锚点的待开工包也依赖新包。`--before` 让锚点包依赖新包，只能用于 `PENDING` 包。遇到已开工或已完成的锚点请用 `--after`。输出和流水账会列出插入位置与依赖有变化的包。
- `pack tier` 为待开工包指定开工时采用的档位，拆包等门禁照常生效。已开工包的改档从下次派活起生效。更换执行实例时会清除旧会话，已用的修复次数照计。
- `pack scope` 去重后扩充 `scope_files`，并把 `estimated_files` 至少提高到范围文件数。可以用逗号分隔文件，也可以重复传 `--add`。请列出具体文件，任一条目是目录时整次扩范围都会被拒绝。修改后的范围会出现在下次生成的实现任务书里。附带 `--todo` 会把该待办标为 `expanded`。
- `forward` 接受一段文字或一条 open 待办。文字默认来自当前包，可用 `--from` 指定来源包。转待办时沿用它的来源并标为 `forwarded`。目标包的初次实现和修复任务书会列出转来的发现、来源与原因。
- 执行者做完时，回复末尾固定写三节：「原因」「怎么解决的」「怎么验证的」。缺了只在派活结果里提醒，不拦。审查任务书和证据包会把这三节和 loop 自己跑的验证并排放。自己执行时把三节写进文件，用 `grow-loop record implement --passed --note-file <文件>` 登记。
- Codex 实现派活结束后，标题含「超范围没改」的节中，具体列表项会转成 open 待办。有这一节却未解析出待办时，派活结果会提醒。自己执行时用 `todo add` 记录。`todo list` 显示全部待办，`status` 的 `open_todos` 显示待处理项。

写入类命令都需要非空 `--reason`。改清单的命令更新快照，并在 `events.jsonl` 写入 `manifest_changed`，其 `source` 分别为 `pack_insert`、`pack_tier`、`pack_scope`、`forward`。自动及手动新增待办写入 `todo_added`，关闭写入 `todo_dismissed`。修改包目标或验收时，走[清单确认流程](docs/UPSTREAM-BRIDGE.md#fill-the-required-fields)。各命令可沿用工作区的 `--repo` 和 `--state-dir`。

## 目录结构

```text
grow-loop/
├── SKILL.md                  # 总控执行协议和授权红线
├── CHANGELOG.md              # 版本变更记录
├── VERIFY.md                 # 怎么跑测试、怎么用练习场、每关应该看到什么
├── package.json              # 零依赖 ESM 包定义
├── bin/grow-loop.mjs         # CLI 入口
├── profiles/                 # standard-test 与 live-smoke
├── src/
│   ├── adapters/             # self / codex / claude / dsh / custom-cmd
│   ├── state.mjs             # 原子持久化与事件流水账
│   ├── router.mjs            # 状态流转、修复预算和审查路由
│   ├── schedule.mjs          # 按依赖挑下一个包、依赖检查
│   ├── gate.mjs              # 人工门禁
│   ├── handoff.mjs           # 交接清单导入
│   ├── task-builder.mjs      # 任务书生成
│   ├── ref-scan.mjs          # 联改引用搜索
│   ├── scope-paths.mjs       # 路径规整与范围通配符匹配
│   ├── probe.mjs             # 本机执行器探活
│   ├── reviewer.mjs          # 审查实例校验和本次需求的选择复核
│   ├── verify.mjs            # 本机验证与日志
│   ├── review-report.mjs     # Markdown 审查报告解析
│   ├── git-watch.mjs         # 外部提交与文件范围检查
│   ├── lesson-cards.mjs      # 错题卡片的读写和挑选
│   ├── tech-debt.mjs         # 技术债
│   ├── shell-api.mjs         # 壳状态和人工回填
│   ├── evidence.mjs          # 交付证据包
│   └── redact.mjs            # 脱敏和残留扫描
├── docs/
│   ├── LOOP-RULES.md         # CLI 自己执行的规矩（档位、修复、验证、审查、教训、Git 检查）
│   ├── UPSTREAM-BRIDGE.md    # 清单、上游转换与验证配置
│   ├── ADAPTER-SPEC.md       # 执行器、派发记录与审查格式
│   └── SHELL-API.md          # 壳状态与回填契约
├── scripts/practice.mjs      # 练习场：用假执行者按剧本演出各种情况
└── test/grow-loop.test.mjs   # Node 原生单元与端到端测试
```

## 致谢

感谢 [LINUX DO](https://linux.do) 社区对开源项目的支持与技术交流氛围，欢迎前往社区分享使用经验与改进建议。

## License

MIT. See [LICENSE](LICENSE).
