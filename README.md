# grow-loop

[统一开发仓](https://github.com/Trunks820/grow) · [反馈问题](https://github.com/Trunks820/grow/issues) · 本仓随正式版自动更新。用 Git 安装的用户可以继续在原目录运行 `git pull`。

[![Tests](https://github.com/Trunks820/grow-loop/actions/workflows/test.yml/badge.svg)](https://github.com/Trunks820/grow-loop/actions/workflows/test.yml)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`grow-loop` 帮助 Codex、Claude Code、DeepSeek Harness 等宿主按工作包完成代码交付。总控按 CLI 返回的动作派活，由 CLI 运行本机验证，再由审查者关包，总控登记本地提交。CLI 管理修复预算、人工门禁、教训和证据，其他宿主可以接着同一状态目录继续执行。[0.9.0 变更记录](CHANGELOG.md)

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
- 用 `--repo <dir>` 指定目标仓库。新项目的运行数据默认放在 `~/.grow/workspaces/` 下，按工作树实际路径隔离，初始化回执会显示具体目录。已有的 `.loop/` 工作区原地续跑。自定义位置继续用 `--state-dir <dir>` 或 `GROW_LOOP_STATE_DIR`，后续命令沿用同一位置。只有显式指定仓内状态目录时才会自动写入 `.gitignore`，可用 `--no-gitignore` 跳过。
- 项目缺少启动说明时，主持助手先查已有命令和构建脚本。验证标准和审查责任保持不变。确实缺少必要环境、权限或业务决定时才请你处理。
- 同一次导入的多个包引用同一个待定问题时，提问会列出这次回答覆盖的包。确认后，后续包沿用原话。旧清单只有文字时不会按相似度猜测，外部操作仍需独立授权。

按总控协议配置执行器和验证命令，补齐包范围及任务书所需的内容，再探活和读取下一步。[总控执行协议](SKILL.md#coordinator-execution-protocol-mode-a)

```sh
node /path/to/grow-loop/bin/grow-loop.mjs probe --routed
node /path/to/grow-loop/bin/grow-loop.mjs next
```

开工时，总控根据本次任务和验收要求，只检查实际需要的能力。先看可复用的记录，必要时在对应执行环境做获准的无副作用检查。`probe` 能确认执行器是否可用，无法证明它能调用业务工具。总控一次说明谁能做什么、哪些能力尚未验证，普通检查无需你回复。数据写入、部署等敏感操作须先明确询问并取得对应授权。

`next` 返回本包当前动作。先预演、核对任务书，再按回执选择[一次推进一个包](#一次推进一个包)或分步执行。全部包完成后生成脱敏证据。外部操作遵守[授权与凭据规则](SKILL.md#mandatory-security--governance-red-lines)。

## 在方案网页看进度

用 `init --handoff` 或 `import --handoff` 读取 Grow Me 的 `task.manifest.json` 时，Loop 会在清单旁生成 `task.loop.html`。打开原来的方案页即可查看任务和验收进度。进度文件只带清单指纹、编号、状态和同步时间，不包含源码、日志或用户回答。请把它留在方案目录，不放进业务提交。

已有工作区可在原仓库下运行 `grow-loop progress --handoff <原清单目录>/task.manifest.json`。沿用原来的 `--repo` 和 `--state-dir`。这条命令只关联并发布进度，不会重新初始化、派单或重跑验收。旧版独立网页需通过新版 Grow Me 服务打开，或用 Grow Me 的 `scripts/loop-progress.mjs` 生成带进度的阅读副本。

进度文件写入失败不影响开发记录。复制到别处的单个 HTML 仍是静态方案。文件丢失时可用上述命令重新发布，核对最新状态可运行 `grow-loop report --brief`。

## 一次推进一个包

准备好执行器、验证命令和工作范围后，助手按 `next` 取当前包。以下以 P1 为例。先运行第一条命令，核对任务书、工具分工和授权范围。预演回执的 `next_command` 推荐 `run-pack` 时再运行第二条。沿用本次调用的仓库、工作区和宿主参数。

```sh
grow-loop dispatch --stage implement --dry-run
grow-loop run-pack --pack P1
```

只推进当前包。开发完成后执行验证，检查执行者是否逐项写了证据，再交给独立审查员。审查明确打回时，按已有预算修复并复验。检查证据编号只能发现漏项，证据可信度仍由审查员判断。若明确配置了跳过审查，回执会如实标记。需要指定宿主时沿用 `--host`。

人看进度用 `grow-loop report --brief`。总控恢复时先用 `grow-loop status --brief` 查看当前动作和派单记录，需要问题选项或完整清单再读 `grow-loop status --format shell`。原任务仍在运行就等它返回。进程退出却没有确认结果时，核对原回执、日志和实际改动，避免重复派单或重放写入。

遇到人工决定、执行异常、验证失败或重试才通过时交回总控。`READY_TO_COMMIT` 表示等待总控核对，程序不会提交、发布、启动下一包或常驻后台。自执行、涉及敏感操作或无法保持长命令时，仍可逐步使用 `dispatch`、`verify` 和 `next`。

### 只缺验收证据时

收到 `EVIDENCE_INCOMPLETE`，先看缺少哪几项。总控复用已有实跑记录，按验收编号写清环境、版本、操作、实际结果和审查员可读的日志位置。不要重放写操作。以 P1 为例，证据文件放在工作树外。

```sh
grow-loop record evidence --pack P1 --note-file /path/to/evidence.md
grow-loop next
```

登记证据后仍须独立复核。代码变化或无法核对 Git 基线时须重新验证，先确认验证命令不会重放写操作。只有缺证时不派开发返工、不升级开发，审查次数用完后由你决定是否再复核一次。若同时发现代码缺陷，先修复并验证，再补齐证据送审。

## 按名字分配角色

初始化后直接告诉当前助手想用哪些工具，例如「一档用 Grok，二档用反重力，Claude 审查」。助手先列出能找到的本机工具。确认后运行下面的命令即可，无需手写启动参数。

```sh
grow-loop agents available
grow-loop use --tier1 grok --tier2 agy --reviewer claude
```

可只指定一个角色。命令在当前工作区保存选择，不派单，不覆盖已有自定义命令。正在进行的包仍沿用原执行实例。工具升级或移动后，用同一条命令重新确认。没有全局命令时，使用 `node bin/grow-loop.mjs` 替代 `grow-loop`。

二档和审查员可以选同一个工具。只由一档开发的包照常派审。二档参与过开发时，Loop 自动另开只读会话复核。以 AGY 总控、Codex 同时负责二档和复核为例

```sh
grow-loop use --tier1 agy --tier2 codex --reviewer codex
```

工具选择不指定模型和推理强度。工作区 `config.json` 中分别设置 `executors.local-codex` 和 `executors.local-codex-reviewer` 的 `model`、`reasoning_effort`，例如开发用 medium、复核用 high。保留其余字段并核对分阶段设置。用同一模型的不同强度仍属于同模型复核。旧工作区若因同工具被拦，按上面的命令重新指定角色即可，无需重新初始化。

Codex 和 Claude Code 保留专用调用。Grok、Antigravity、DeepSeek Harness 可按任务选择可用入口。Kimi、OpenCode 和 Gemini 需由本机版本提供兼容接口。审查必须支持只读。只检查到程序不代表已经登录或有额度。任务发出后失败不会自动换工具或换协议重发。保留原有执行器配置方式和手工登记入口。

工具列表中的 `current_host` 表示当前助手，`implementation_only` 表示不能选作审查员。若未识别出当前助手，请确认后在 `use` 和 `dispatch --stage review` 两步都传 `--host <工具名>`。切换宿主后要重新核对。旧配置也会比对执行程序，同一个可执行文件换实例名仍不能自审。使用同一个解释器启动不同脚本时，请给独立审查程序配置单独的启动入口。

## 先选本机审查者

在任意目录运行 `node "/path/to/grow-loop/bin/grow-loop.mjs" probe --local`。无需初始化项目。Loop 先看会话环境变量，认不出或冲突时沿父进程链找最近的 AI 工具（Antigravity、Claude Code、Codex、Cursor、DSH、Grok）来识别宿主，再列出 PATH 中其他可启动的工具和可选模型，由你决定这次需求交给谁复核。仍认不出时先确认，再传 `--host <工具名>`。审查员的 `model` 写 `default` 就用该 CLI 自己的默认模型。

| 结果 | 可以确认的事 |
| --- | --- |
| `found` 和 `cli_status` | 找到命令、版本检查成功是两步。当前工具会被排除。 |
| `detection_only` | 只发现了安装线索，未调用该程序，也不会把它放入审查候选。 |
| `auth_status` | 仅 `verified_by_cli` 表示 CLI 自报已登录。额度、目标模型权限仍未知。 |
| `adapter_read_only` | 当前适配器是否提供只读派审参数。标记 `check_on_use` 时，真正派发前还会核对当前版本及权限能力。 |
| `cross_model_verified` | 本机探测不运行模型，始终为 `false`。不同工具可能调用同一个模型。 |

选定后，总控用本次需求编号和选择指纹在每次使用前复核。你可以随时改选。失效时重新询问。这个命令不派活、不写 `.loop`、不扣审查次数。已配置工作区仍用原有的 `probe` 和 `dispatch`。[选择和复核参数](docs/ADAPTER-SPEC.md#local-reviewer-selection)

内置目录之外的工具也能被发现。重新检测会查找本机 JetBrains、Zed 的 ACP 命令、全局 npm 包的 Agent 声明和部分具有明显特征的程序名。在 Windows 和 macOS 上还会检查常见的桌面应用位置。只读本机元数据，检测过程中不会自动安装或运行新发现的程序。只有名称匹配时可能误报。找不到安装信息、使用通用启动器或命令名没有特征时也可能漏报。

查看 `tools` 里的 `detection_only` 可分辨 `acp`、`package`、`name`、`desktop` 等线索。它们不会自动进入审查候选，若要主动派给其他 CLI，请单独核对并配置 `custom-cmd`。

## 漏检与 ACP

不知道工具品牌也可以补录。把路径换成你信任的本机程序的绝对路径。仅登记位置时不启动程序。两个 Skill 共用当前用户的 `~/.grow/agents/` 目录，登记不会修改项目路由。

```sh
node bin/grow-loop.mjs agents add local-tool "/absolute/path/to/program"
node bin/grow-loop.mjs agents list
node bin/grow-loop.mjs agents check local-tool
node bin/grow-loop.mjs agents remove local-tool
```

若程序支持 [ACP v1 stdio](https://agentclientprotocol.com/protocol/v1/transports)，可以显式登记为 ACP。下面以 DeepSeek Harness 为例，`--` 之后的参数逐项原样传递。

```sh
node bin/grow-loop.mjs agents add my-dsh "/absolute/path/to/dsh" --acp -- --profile acp
node bin/grow-loop.mjs agents check my-dsh
```

登记 ACP 或检查已有 ACP 时会启动你指定的程序，在空目录建会话，显示协议、恢复能力和工具提供的模型选项，不发送任务。程序本身可能联网或留存空会话。请先用原工具登录，勿把密钥放进参数。路径、启动参数等只写入本机登记文件。升级、迁移或修改启动参数后，核对来源并在原登记命令的 `--` 之前加 `--replace`。删除登记只移除本机记录。

### 独立审查

必须由人确认该程序有可靠的只读隔离，再用 `--acp --review` 登记。Grow 要求工具明确提供 `read-only` 或 `readonly` 模式并在每次委派时重新协商。只声明计划模式、无法切换权限或请求额外授权时会停止。普通检测、读取 IDE 配置或登记名称都不会自动授予审查权限。

[ACP 本身不提供沙箱](https://agentclientprotocol.com/protocol/v1/security)。Grow 不给服务端开放客户端文件或终端能力，拒绝额外权限请求，但无法限制外部程序直接使用自己的系统权限。只登记可信的程序，使用受控的运行环境。

### 把已登记的程序配置成执行器

在工作区配置文件的 `executors` 对象内增加一个实例。下面示例中的 `my-dsh` 是本机登记 ID。将 `routing.tier1` 或 `routing.tier2` 指向 `builder` 之前，先向用户说明该工具将收到任务书和工作目录。

```json
{
  "builder": { "kind": "acp", "agent": "my-dsh", "model": "default" }
}
```

先运行 `probe` 检查连接，使用 `dispatch --dry-run` 核对派单。项目只能引用已登记的 ID，不能通过 ACP 配置覆盖程序或传入额外启动参数。正式执行会使用原工具的账号并可能消耗额度。模型名和推理强度必须由该工具支持，不能确认时会停止。恢复会话仅限同一包、同一实例、同一角色和同一登记。没有恢复能力时，新一轮自动开新会话。

## 减少重复工作

同包返修默认续用执行者的开发会话。收尾复审默认续用同一审查员的只读会话。两边各用自己的上下文，每轮仍按最新任务书、代码和验证证据重新核对。换包、换执行实例或换模型时重新开始。需要从头做时，预演和正式派单都传 `--fresh`。可以在对应执行实例上设置 `"auto_resume": false`。

Codex、Claude 和支持推理强度选项的 ACP 实例可在 `config.json` 的对应 `executors.<实例名>` 中按阶段指定推理强度。例如，仅给已经选定的审查员增加下列字段，保留其他配置：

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

`report` 按工具汇总事件里记录的外部派单 Token。旧任务可用 `evidence` 读取已有的 `result.json`，第 6 节列出逐次增量。Codex 的输入包含缓存读取，非缓存输入单列。其他工具保留各自口径，不跨工具相加。累计回执按同包、同角色、同实例的实际会话取差额。缺少基线、计数回退或没有回执的派单会标出并跳过。部分字段缺失时只展示已知值。不会读取个人会话补数，也不包含主助手开销或金额。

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
| 核心想法 | `grow-loop ideas` | 可选。已确认的内容放进执行和审查任务书，不要求开工前再确认。[清单与交接](docs/UPSTREAM-BRIDGE.md#conversion) |
| 查看和推进 | `grow-loop probe`、`grow-loop status`、`grow-loop next`、`grow-loop dispatch`、`grow-loop verify` | [运行工作包](SKILL.md#coordinator-execution-protocol-mode-a) |
| 登记结果 | `grow-loop record implement`、`grow-loop record verify`、`grow-loop record evidence`、`grow-loop record review`、`grow-loop record commit` | [总控执行协议](SKILL.md#coordinator-execution-protocol-mode-a) |
| 外部收口 | `grow-loop record external --pack <ID> --note "<在外面做了什么>"` | 登记已在 loop 外完成的包，解锁依赖它的后续包。 |
| 中途改动 | `grow-loop pack insert`、`grow-loop pack tier`、`grow-loop pack scope`、`grow-loop forward`、`grow-loop todo add`、`grow-loop todo list`、`grow-loop todo dismiss` | [中途改动示例](#中途改动) |
| 错题本 | `grow-loop lesson list`、`grow-loop lesson add`、`grow-loop lesson disable`、`grow-loop lesson share` | 新项目默认在仓库外私存，已有 `loop-lessons/` 和指定的项目目录继续使用。跨项目共用需要明确同意。[错题本](SKILL.md#step-5--keep-the-lesson-book) |
| 回填决定 | `grow-loop status --format shell`、`grow-loop answer`、`grow-loop resume` | [壳接口](docs/SHELL-API.md) |
| 汇报进度 | `grow-loop report --brief` | 聊天默认贴短报。需要逐包明细、耗时、历史取舍或核心想法变更全文时再用 `grow-loop report`。旧版完成包只提示核对范围，不能据此认定要返工。 |
| 导出证据 | `grow-loop evidence` | [本地提交与证据](SKILL.md#step-8--commit-locally-and-generate-evidence) |
| 运行日志 | `grow-loop gc --dry-run`、`grow-loop gc --logs-only` | 前者只列出候选文件和字节数，后者清理当前工作区里符合保留规则的派单日志。 |

### 日志保留

所有包已提交、没有未决事项并生成默认 `evidence.md` 后，Loop 才会处理有完整记录的派单日志。空日志可在此时回收，成功派单的非空日志至少保留 7 天，已解决的失败至少保留 30 天。生成默认交付证据或再次初始化、追加交付时，会顺带检查当前工作区。没有后台定时任务。

正在执行、暂停待恢复、旧版缺少标记、原文件被改动或证据仍引用的日志都会保留。清理只处理可核实的派单 `stdout.log`、`stderr.log`。验证命令的日志、任务书、审查报告、状态、用户原话、错题本和结构化证据都保留。历史工作区不会被自动迁移或整目录删除。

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
