# 壳接口

`grow-loop status --format shell` 输出一个 JSON 对象。`grow-loop status` 继续输出原有格式。读取状态和提交回答时，请沿用同一组 `--repo`、`--state-dir` 参数或工作区环境设置。总控在包停住时按问题和选项回填，再继续执行。[总控执行协议](../SKILL.md#coordinator-execution-protocol-mode-a)

总控续接优先用 `grow-loop status --brief`。回执 `grow-loop.brief/1` 只有 `loop_status`、同一份 `now`、可选的 `dispatch` 和问题摘要（编号、类型、标题）。要展示问题或回填时再取完整壳接口，按原问题核对选项。已满足连续执行条件时 `now.next_command` 优先给出绑定当前包的 `run-pack`。命令只作提示，不能据此推断已经授权。

后台命令交还控制时继续等原进程。回执丢失或宿主恢复后先读 `status --brief`，按已登记阶段继续。若有 `dispatch`，用 `run_id`、`stage` 对照原派单。只显示当前包最近一次外部派单，`started_at`、`finished_at` 是记录时间，`run_ms` 来自执行器，`since_finish_ms` 是结束到这次查询的间隔（可能包含后续工作），缺记录为 `null`。这些数值不能证明宿主何时收到回执或会唤醒总控。

`DISPATCH_RUNNING` 等原命令。`DISPATCH_UNCONFIRMED` 表示在途进程已失联，或日志有派出记录却缺少后续处理记录。这两种情况都没有下一条派发命令。核对原进程、该次输出、事件记录和工作区，不能凭退出状态推定验收成功，也不能自动重派。确认需要重新执行后再沿用手动派单流程。

精简回执遇到 `NEEDS_FILL` 或 `BLOCKED_DEPENDENCY`，先由总控用 `grow-loop next` 查看缺项或依赖，结合原资料判断能否自行补齐。缺少业务决定或授权时才询问用户。不要自动填答案、确认清单或跳过门禁。完整壳接口保留原有人工处理提示。

## 状态 `grow-loop.status/1`

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `schema` | 字符串 | 固定为 `grow-loop.status/1`。 |
| `loop_status` | 字符串 | 流程状态，取 `IDLE`（空工作区）、`RUNNING`、`COMPLETED` 或 `ABORTED`。 |
| `active_pack_id` | 字符串或 `null` | 当前选中的包号。 |
| `now` | 对象 | 当前停点、接下来由谁处理，以及下一条命令。 |
| `packs` | 数组 | 已确认清单中的包，按已确认的顺序排列。 |
| `pending` | 对象 | 清单待确认的改动和待处理事项计数。 |
| `question` | 对象或 `null` | 当前等待人工处理的问题。见下文。 |

### `now`

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `pack_id` | 字符串或 `null` | 停点所在的包。未选中包时，使用清单中第一个未提交的包。 |
| `phase` | 字符串 | 当前阶段。开工前为 `PENDING`，后续为 `IMPLEMENT`、`VERIFY`、`REVIEW`、`COMMIT`。人工停点为 `MANIFEST_CHANGED`、`NEEDS_FILL`、`BLOCKED_DEPENDENCY` 或 `PAUSE_FOR_HUMAN`。空、完成、终止时分别为 `IDLE`、`COMPLETED`、`ABORTED`。 |
| `waiting_for` | 字符串 | 取下表中的一个值。 |
| `reason` | 字符串或 `null` | 人工停点使用 `question.kind`。外部执行器运行中为 `DISPATCH_RUNNING`，等待协调者登记 `self` 的结果为 `SELF_RUN_PENDING`，普通阶段和结束时为 `null`。 |
| `next_command` | 字符串或 `null` | 建议的下一条 CLI 命令。`<…>` 表示需要填入参数，`[…]` 表示可选参数。等待外部执行器或流程已结束时为 `null`。 |

| `waiting_for` | 含义 |
| --- | --- |
| `human` | 请处理 `question`。有选项时回填答案，缺字段或前置包未完成时按问题正文操作。 |
| `executor` | 外部派发进程仍在运行。 |
| `coordinator` | 协调者推进流程，例如派发、验证、登记自执行结果或登记本地提交。 |
| `none` | 流程已完成或终止。 |

清单待确认时优先显示 `MANIFEST_CHANGED`。状态读取展示当前已登记的停点。运行 `next` 会执行开工检查，提交阶段还会检查 Git，因此下一条命令可能发现新的门禁。

`next_command` 沿用 `next` 的建议。实现阶段先预演，标准外部执行器在任务书核对通过后优先用 `run-pack`，沿用原工作区和宿主。预演过期时重新预演。手动流程仍可逐步派单。等待 `self` 时，实施成功后把完成说明写进文件，运行 `grow-loop record implement --passed --note-file <完成说明.md>`。必须明确选择一个结果，误用 `--report` 不会消耗修复次数。审查交给独立审查员。`grow-loop record commit --from-git` 在完成本地提交后登记。`NEEDS_FILL` 时先改清单，再运行建议的 `manifest-ack`。

审查仅缺证时，`next` 和 `run-pack` 返回 `EVIDENCE_INCOMPLETE`。`now.phase` 仍是 `REVIEW`，`waiting_for` 为 `coordinator`，`reason` 为 `EVIDENCE_INCOMPLETE`。总控按 `missing` 中的验收编号补齐可复核记录，每项一行，例如 `AC2：测试版本、操作、实测结果、日志位置`。运行 `grow-loop record evidence --note-file <证据.md>` 后按 `next` 继续。登记证据不代表通过审查。

### `packs[]`

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id`、`title` | 字符串 | 包号和标题。 |
| `status` | 字符串 | 已登记的状态，取 `PENDING`、`IMPLEMENT`、`VERIFY`、`REVIEW`、`READY_TO_COMMIT`、`PAUSED_FOR_HUMAN`、`COMMITTED`。 |
| `tier` | 字符串或 `null` | 当前档位 `tier1` 或 `tier2`。 |
| `instance` | 字符串或 `null` | 当前实施执行实例。 |
| `tier1_repairs`、`tier2_repairs` | 整数 | 两档分别已用了几次修复机会。 |
| `review_rounds` | 整数 | 已登记的审查次数，两档合计。 |
| `tier1_reviews`、`tier2_reviews` | 整数 | 两档分别审了几次。审查次数按档算，每档各有 `review.max_rounds` 次。0.2.6 之前登记的包，以前的审查都算在一档。 |
| `passed_by` | 对象或 `null` | 这一包是怎么走到提交的。`kind` 取 `review`（审查通过，带 `tier`、`tier_round`、`review_run_id`；提交的文件和审查时看到的不一样时，带 `changed_after_review` 文件列表）、`human`（人在关口放行，带 `gate_reason`、`decision` 原话）、`external`（在 loop 外完成，带 `note`）或 `no_review`（审查已关闭）。都带开发派单号 `implement_run_id`（`external` 除外）。还没走到提交时为 `null`。 |
| `needs` | 字符串数组 | 还没开工的包在 `manifest.json` 里缺的字段，可含 `goal`、`scope_files`、`acceptance_criteria`，导入的包还可含 `risk`、`tags`。齐全或已经开工时为 `[]`。 |
| `inflight_run` | 对象或 `null` | 已登记且尚未清掉的派发，`stage` 是 `implement` 或 `review`，`started_at` 是 ISO 8601 时间。旧记录缺少 `stage` 或 `started_at` 时，对应字段为 `null`。当前是否在等待外部执行器由 `now.waiting_for` 表示。 |
| `commit` | 字符串或 `null` | 登记时保存的提交号，保留完整值。 |
| `completed_externally` | 对象或 `null` | 在 loop 外完成的包包含 `note`（脱敏后的登记说明）和 `at`（ISO 8601 登记时间）。此类包的 `status` 为 `COMMITTED`，`commit` 为 `null`。 |
| `gate` | 字符串或 `null` | 已登记的门禁原因。 |

### `pending`

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `manifest_change` | 对象或 `null` | 待确认的清单差异，含 `changes` 和原有的 `ack_command`。 |
| `lesson_drafts` | 整数 | 固定为 `0`。0.3.0 起错题本没有草稿，这个字段留给还在读它的壳。 |
| `open_todos` | 整数 | 仍为 `open` 的待办数。 |
| `in_round_tech_debt` | 整数 | 工作区仍标为“本轮一起修”的技术债数。 |

### `lessons`

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `project_dir` | 字符串 | 项目错题本显示路径。新项目默认在私人工作区，已有 `loop-lessons` 或配置指定的目录继续使用。 |
| `active` | 整数 | 项目里「在用」的卡片数。 |
| `added` | 整数 | 这个状态目录里新加、现在还在的卡片数。 |
| `pending_share` | 整数 | 标了「建议共用」、在等人点头的项目卡片数。 |

### `core_ideas`

方案没有核心想法时为 `null`。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `version` | 整数 | 现在用的是第几版，从 1 起，每跑一次 `grow-loop ideas` 换了新的就加 1。 |
| `confirmed` | 布尔 | `false` 表示这几条是 AI 归纳、人还没看过。 |
| `stale_packs` | 字符串数组 | 按旧版做完的包号。 |

`manifest_change.changes` 含新增、移除的包号数组 `added_packs`、`removed_packs`，顺序变化标记 `order_changed`，以及 `changed_packs` 和 `manifest_fields`。顺序改变时带包号数组 `old_order` 和 `new_order`。`changed_packs` 的每项含 `id` 和 `fields`。`fields` 与 `manifest_fields` 的每项含字段名 `field`、变动前后的值 `old_value` 和 `new_value`。某侧原本没有该字段时，其值为 `null`，并附 `old_missing: true` 或 `new_missing: true`。值沿用清单差异的脱敏规则。

## 中文问题

命令返回人工停点时会附上 `question`。清单待确认仍以退出码 `1` 返回 `error: "manifest_changed"`，同时附 `question`。交接包因人工停点无法派发或登记结果时，命令保留退出码 `1` 和标准错误提示，并在标准输出返回 `ok: false` 和 `question`。`next`、`dispatch`、`verify`、`record` 等命令的原有字段继续可用。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id` | 字符串 | 不透明的停点标识。同一工作区同一停点反复读取时保持稳定。 |
| `kind` | 字符串 | 下表中的停点类型。 |
| `title`、`body` | 字符串 | 中文标题和正文。正文固定分三段：`为什么停：`、`现在什么情况：`、`怎么选：`（没有选项时是 `下一步：`），有选项时最后一行是 `建议：`。正文可能含换行，以及原清单里的问题、工具原话或 Git 文件名等原始内容。总控原样贴给人，不要自己概括。 |
| `recommended` | 字符串或 `null` | 建议选的选项 `id`。要看情况才能定时为 `null`，理由仍写在正文的建议里。 |
| `options` | 数组 | 可提交的选项。每项含字符串 `id`、中文字符串 `label`、布尔值 `needs_text` 和中文字符串或 `null` 的 `text_hint`。 |
| `answer_command` | 字符串或 `null` | 回填命令模板，自带本问题 `id`。需要在清单中处理时为 `null`。 |

### 各停点的选项

门禁选项按本次门禁的 `allowed_resume_actions` 生成。除表中标出“必填”的选项外，`--text` 可省略。

| `kind` | 选项和回填效果 |
| --- | --- |
| `AMBIGUITY` | 正文列出需回答的问题。`approve` 按回答开工（必填），`abort` 终止流程。 |
| `EXTERNAL_EFFECT` | 正文列出仍需授权的操作。`approve` 需要授权原话，`abort` 终止。操作清单变更后重新取题，旧授权只覆盖仍在清单中的原操作。 |
| `BLAST_RADIUS_SPLIT` | `approve` 允许整包按高档执行，`abort` 终止，以便重新拆包。 |
| `BUDGET_EXCEEDED` | 正文给出两档各修了几次，和最后一次没过的原话（测试命令和前几行报错，或审查挡住的问题）。`repair` 再修一轮：当前档再修一次，修完自动测试、自动送审；`commit` 允许进入本地提交阶段（原话必填，写进提交记录）；`abort` 终止。再修一轮之后还不过，会回来问人，不再自动修。 |
| `REVIEW_CAP_REACHED` | 仅缺证时可选 `recheck` 追加一次独立复核，或 `abort` 终止。其他情况按实际选项处理，`repair` 再修、测、审各一次，`commit` 允许进入本地提交阶段（原话必填，写进提交记录），`abort` 终止。 |
| `INFRA_BLOCKED` | 正文给出两档各修了几次和工具原话；环境问题不扣修复次数。`retry` 用当前实例重试，`switch_instance:<标识>` 选择一个已配置的其他实例并重新执行，`abort` 终止。每个实例各有一个选项。 |
| `EXECUTOR_BLOCKED` | 正文显示执行者没做完的原因（固定两行：卡在哪、需要人做什么；没写第二行时正文会提示）。`continue` 在扩范围或补好条件后让执行者接着写（原话必填，不扣修复次数），`retry` 用当前实例从头重新执行，`approve` 确认代码已写完并接受现有改动进入验证，`switch_instance:<标识>` 换一个已配置的实例重新实现，`abort` 终止。 |
| `EXTERNAL_COMMIT` | 正文列出外部提交及其文件、冲突文件。`approve` 以当前 Git HEAD 为基线并回到原阶段（必填），`abort` 终止。 |
| `OUT_OF_SCOPE_CHANGE` | 正文用中文显示范围外文件的 Git 状态。`expand` 将列出的文件加入包范围（必填），`revert` 确认改动已撤掉，`ignore` 将非本包改动的当前内容记入开工快照（必填，登记提交时仍按范围外文件检查），`abort` 终止。越界复查通过后回到验证或准备提交阶段。 |
| `REVIEWER_INVALID` | 正文写明审查员哪一条对不上：是总控自己、写过这个包的代码，或没在配置里登记模型。`retry` 改好配置后重新检查，`switch_instance:<标识>` 换成一个对得上的审查员（只列对得上的），`abort` 终止。都不占审查次数。 |
| `CHOICE_NEEDED` | 审查员认为某件事是取舍、要人定。标题是「要你定：<那件事>」，正文写审查员的理由和现在的做法。选项是审查员给的 2–3 个选项（`id` 照报告），外加 `other`（另一种，要写原话）；`recommended` 是审查员建议的那个。一次审查提了几条就一条一条问。审查通过后：全部选了现在的做法就去提交，否则回去照着改一版，不扣修复次数，这一档多一次审查。审查没过时：答完照常修复，答案写进修复任务书。 |
| `RELEASE` | `approve` 记录批准并回到执行阶段，`abort` 终止。 |
| `MANIFEST_CHANGED` | `confirm` 确认这份清单改动并登记原因（必填）。 |
| `NEEDS_FILL` | `options` 为空。按正文补齐工作区的 `manifest.json`，确认改动后再运行 `next`。 |
| `BLOCKED_DEPENDENCY` | `options` 为空。只在没有包能开工时出现，正文逐个列出剩下的包卡在哪：在等哪个包、依赖的包不存在、依赖的包已从清单删掉但没做完，或者和别的包互相等。改清单里的依赖并确认，或用 `record external` 登记前置包，再运行 `next`。用 `--pack` 指到还在等的包而别的包能开工时，正文只列这个包在等什么，并请你先运行 `next`。 |

如果执行者因为范围外的文件停下，人同意改这些文件，先用 `grow-loop pack scope` 扩范围，再选 `continue`。用 `answer` 回填时传 `--text`，用 `resume` 时传 `--decision`。继续后回到 `IMPLEMENT`，保留修复次数且不生成教训。下次派活默认续用当前实例保存的实现会话，找不到会话时会新开并在 `warnings` 提醒。任务书开头会列出停下的原因、决定原话和暂停后新加进范围的文件。旧状态里的关口仍可按原有选项回填。

## 回填

```sh
grow-loop answer --question <问题ID> --option <选项ID> --text "回答原话"
```

选项要求文字时，传入非空文字。壳可用参数数组传入 `--text=<原话>`，包括前后空格、换行或以 `--` 开头的文字。问题已处理、停点已换或选项无效时，命令退出码为 `1`，错误说明写入标准错误。停点变化时请重新读取 `grow-loop status --format shell` 及其中的 `question`。

门禁的有效选项沿用 `resume`，把填写的文字交给 `--decision`。理由随 `gate_resumed.decision` 入账，继续执行时沿用 `resolved_gates` 或 `decisions`，写入任务书的“已经定了的”。确认清单沿用 `manifest-ack --reason`，在 `manifest_changed.details.answer_text` 保留回填原话，并在仍有当前包时写入该包的决定。现有脱敏规则照常生效。成功后的 JSON 使用对应命令的返回格式，壳可再次取状态继续。

## 版本规则

同一版本允许新增字段，壳应忽略未知字段。删除字段、改字段类型或含义、改变固定取值集合都会升级 `schema`。`question` 嵌入状态时沿用状态版本，其他命令内附带的问题使用同一结构。用 ID 选择问题和选项，显示文字可随表述改进。
