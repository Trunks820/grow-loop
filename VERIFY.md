# 怎么验证 grow-loop

这份说明写给改 grow-loop 的人和 AI：怎么跑测试，怎么用练习场把各种情况演一遍，每一关应该看到什么。所有命令都在仓库根目录下运行，只要 Node.js 18 以上和 Git，不用装别的东西。

## 跑测试

```sh
npm test
```

全部测试大约要 2 分钟。看最后几行：`fail 0` 才算过。

只跑名字里带某段文字的测试：

```sh
node --test --test-name-pattern "停下的问题三段齐全"
```

## 练习场

练习场在一个空目录里搭好临时仓库，配上几个假的执行者和审查员，按剧本把 loop 的各种情况演一遍。不用真的派 AI，也不花钱，一关几秒钟。

```sh
node scripts/practice.mjs list                                   # 列出全部关卡
node scripts/practice.mjs <关卡> --out <空目录> --run             # 搭好并往下跑，碰到停下就停
node scripts/practice.mjs <关卡> --out <空目录> --run --to-end    # 剧本里的暂停点也不停，一直跑到提交
node scripts/practice.mjs continue --out <目录>                  # 回答完停下的问题后接着跑
node scripts/practice.mjs events --out <目录> [--last 6] [--types implement_completed,verify_recorded]
```

- `--out` 要指向一个不存在或空的目录。每跑一关用一个新目录。
- 跑的时候每一步打印一行中文，比如「派审查（一档第 1 次）：没过，安排一档修复」。
- 停下时会打印问题全文和选项，以及怎么回答。回答用 grow-loop 自己的命令：

  ```sh
  node bin/grow-loop.mjs answer --question <问题号> --option <选项> --text "<原话>" --repo <目录>
  ```

- 看战报：`node bin/grow-loop.mjs report --repo <目录>`；看证据包：`node bin/grow-loop.mjs evidence --repo <目录>`，生成的文件在 `<目录>/.loop/evidence.md`。
- `events` 默认不列派单开始和任务书预览这类细节，用 `--types` 点名就能看到。

练习目录里：`src/app.txt` 是唯一能改的文件，`check.mjs` 是测试命令（`node check.mjs`，`src/app.txt` 最后一行是「坏了」时不过），`.practice/` 放剧本和假执行者的计数，`.loop/` 是 grow-loop 的状态目录，`loop-lessons/` 是项目错题本。共用错题本放在 `<目录>/home/lessons/`，不碰你真正的用户目录；自己跑 grow-loop 命令看共用卡片时，先把环境变量 `GROW_LOOP_HOME` 设成 `<目录>/home`。

## 每一关应该看到什么

| 关卡 | 演的是什么 | 应该看到 |
|---|---|---|
| `tier1-review-cap` | 一档两次都审不过 | 不停下。升到二档后自动送审，二档第 1 次审过后提交。战报这一行：已提交，返工 2，一档审 2 次、二档审 1 次，等人 0 次，怎么过的是「审查通过（二档第 1 次）」。 |
| `tier2-review-cap` | 一档两次、二档两次都审不过 | 停下，标题「审查次数到上限，还有问题没过」。正文三段：为什么停写「二档的 2 次审查都没过」；现在什么情况写两档各审了几次、「最后一版已审过」、两条挡住的问题和位置；怎么选写每个选项会怎样，最后一行是建议。回答「再修一轮」后接着跑：依次一次修复、一次测试、一次审查（二档第 3 次），中间不停，然后提交。回答「允许提交」并写原话，证据包「怎么过的」写「你拍板放行：<原话>」。 |
| `tool-env-error` | 执行工具第一次报没权限 | 停下，标题「执行工具遇到环境问题」，正文写「一档已修复 0 次」，并引用工具原话 `permission_denied`。选「用当前实例重新执行」后接着跑，第二次正常做完。 |
| `tool-silent-exit` | 执行工具第一次什么都不说就退出 | 同上，正文写「工具没交回任何说明，退出码 3」，修复次数是 0。 |
| `self-review` | 总控没派审查员，自己交了一份审查报告 | 报告被拒，提示「审查员不能是总控自己」；战报里这个包还在「审查中」，审查次数是 0。 |
| `reviewer-no-model` | 审查员没登记模型 | 派审查之前就停下，标题「审查员对不上，派不了审查」，正文写着要在哪个配置文件里给哪个审查员补模型。 |
| `withdraw-finding` | 审查员报了两条挡住的问题，第 1 条指向不存在的文件，第 2 条指向存在的 `src/app.txt` | 停在派修复之前。用「文件不存在」撤第 2 条会被拒：「这个文件存在，不能用这个理由撤」。把改动里的「第 1 次开发」那一行写进一个文件，用 `--diff-quote` 撤第 2 条，再用 `--missing-locator` 撤第 1 条，包变成「待提交」，返工 0，战报多一行「P1 撤回 2 条审查意见」。命令见下。 |
| `acceptance-in-review` | 包里有 3 条验收 | 停在派审查之前；审查任务书预览里有「验收标准（逐条给结论）」一节，开头写着说明书 `VERIFY.md`，3 条全文都在，每条后面写着要的证据。加 `--to-end` 跑完后证据包第 8 节「验收对照表」有 3 行，「你确认」一栏空着。 |
| `review-missing-ac` | 审查员只给了 2 条验收的结论 | 报告被退回，提示「漏了 AC3 的结论」；战报里这个包还在「审查中」，审查次数是 0。 |
| `missing-evidence` | 审查员把 AC2 标成「没证据」 | 等待总控补证。`next` 返回 `EVIDENCE_INCOMPLETE`，缺 AC2，不扣修复次数。登记证据后继续独立复核。 |
| `review-writes-rule` | 审查员给挡住的问题写了「下次怎么做」 | 停在派修复之前。`loop-lessons/` 里多一张 `P001-保存前没有检查空输入.md`：状态「在用」，对得上文件 `src/**`，出处写着「P1 一档第 1 次审查 · practice-reviewer（practice-model-reviewer）」和报告路径，「要怎么做」是审查员写的那句。加 `--to-end` 跑完：提交里带着这张卡片，P001 仍是「在用」，证据包这个包「怎么过的」是审查通过、没有「审完又改过的文件」；战报「错题本」一节列出这次新加 P001。 |
| `verify-fail-no-card` | 第一次开发后测试没过 | 不停下：测试没过一次，修好后审过并提交。`lesson list` 显示「本项目还没有卡片」。 |
| `lesson-cap` | 预先放了 7 张都对得上的卡片 | 停在派开发之前。开发任务书「这个项目以前踩过的坑（照着做）」正好 5 条：工具卡 P001 排第一，接着是文件对得上的 P004、P003、P002，最后是标签对得上的 P007。每条写着编号、要怎么做、为什么和卡片路径。 |
| `tool-cards` | 开发用 agy、审查用 codex | 停在派审查之前。开发任务书里只有 agy 那张 P001；审查任务书预览里只有 codex 那张 P002；文件对不上的 P003 两边都没有。`events --types dispatch_started` 每条派单都列出用了哪几张卡片。 |
| `shared-needs-ok` | 共用要人点头 | 搭场时打印：设置文件把共用文件夹指到 `<目录>/vault/错题本`；不带原话的共用被拒绝，原因写着「要附上人的原话」；带了原话的那次成功，换成 S001；`loop-lessons/` 里剩 0 张。`vault/错题本/` 里有 `S001-…md`，上面写着「你的原话」；`home/lessons/` 里没有。 |
| `core-ideas` | 方案带着 4 条核心想法 | 停在派审查之前。开发任务书在「Package Specification」前有「核心想法（别做反）」一节，4 条原样照抄；审查任务书预览在「Scope & Goal」后有同样 4 条，后面跟一句「改动跟哪条对着干，就当普通问题报」。别的关卡的任务书里没有这一节。 |
| `choice-needed` | 审查员认为「删掉开工方案后算不算完工」要你定 | 第一次审查后停下，标题「要你定：删掉开工方案后，有放弃包的房子算不算完工」。正文三段：为什么停写「审查员认为这是做法上的取舍」；现在什么情况写审查员的理由和「现在的做法是……」；怎么选写每个选项会怎样，外加「另一种」，并写明「这一版不算修复次数，这一档多给一次审查」，最后一行是审查员的建议。选 `b` 并写原话后接着跑：开发任务书多一节「你定的」，原话一字不差；修复次数还是 0，一档第 2 次审查通过后提交。战报写「P1 问过你 1 条取舍」，证据包第 9 节列出这道题、你选的和原话。 |
| `prior-verdict-missing` | 第二次审查漏了上一轮一条问题的结论 | 第二次审查的报告被退回，原因写着漏了「日志里没写第几次开发」的结论；审查次数没增加。`continue` 接着跑：重交的报告两条都给了「已修」，审过并提交；`.loop/tech-debt.md` 里这一条标着「已修（P1 一档第 2 次审查确认）」。 |

撤回审错的意见（`withdraw-finding` 关）：

```sh
node bin/grow-loop.mjs review withdraw --finding 2 --missing-locator --reason "文件不存在" --repo <目录>   # 会被拒
node -e "require('fs').writeFileSync(process.argv[1], '第 1 次开发')" <别处>/quote.txt
node bin/grow-loop.mjs review withdraw --finding 2 --diff-quote <别处>/quote.txt --reason "第一行已经写了" --repo <目录>
node bin/grow-loop.mjs review withdraw --finding 1 --missing-locator --reason "文件不存在" --repo <目录>
node bin/grow-loop.mjs report --repo <目录>
```

## 改了 grow-loop 之后

1. 跑 `npm test`，`fail 0`。
2. 改到停下、审查次数、环境问题或记录的，跑一遍对应的练习关，对照上表。
3. 停下的问题正文要保持三段：为什么停、现在什么情况、怎么选（没有选项时是「下一步」），有选项时最后一行是建议。正文里不要出现整句英文；工具原话、命令和文件名照原样保留。
