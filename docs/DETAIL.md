# Cooperation Harness 知识同步

把私有 GitCode 知识库同步到本机，在对话中自动沉淀可复用知识，每晚上传到你自己的贡献分支。

## 功能

| 工具 | 作用 |
|---|---|
| `knowledge_pull` | 拉取知识仓库分支到本机技能目录 |
| `knowledge_stage` | 把一条可复用知识存入本地暂存区 |
| `knowledge_flush` | 每晚上传暂存区里达标的条目 |
| `knowledge_publish` | 手动上传，由模型判断是否值得沉淀 |
| `knowledge_score` | 生成评分卡（确定性检查 + 五维判断） |
| `knowledge_search` | 按关键词检索知识库 |
| `knowledge_verify` | 核对内容仍正确后刷新验证日期 |
| `knowledge_lint` | 校验结构、时效状态与知识库容量 |
| `knowledge_install_skills` | 安装内置的 `oh-codecheck` |

## 使用方式

知识库本体不内嵌在插件里。先调用 `knowledge_pull` 把 GitCode 仓库同步到 `~/.dsh/skills`，DSH 会自动发现条目，无需重启。

```
~/.dsh/skills/
├── ch-display-defect/SKILL.md
├── ch-change-provenance/SKILL.md
└── ch-rgba-format.md
```

之后的沉淀是自动的：模型在对话中判断内容值得保留就调用 `knowledge_stage`，你不用做任何操作。

## 上传规则

| 路径 | 谁判断 | 依据 |
|---|---|---|
| 手动 `knowledge_publish` | 模型 | 读完内容判断值不值得沉淀 |
| 夜间 `knowledge_flush` | 分数 | 低于 40 分留本地 |

模型拒绝手动上传时会给出理由。你看完可以强制上传（`force=true`），文档会带 `forced_upload: true` 标记，维护者分诊时归入人工复核，不自动合并。

所有上传落在 `contributions/<你的名字>/knowledge/` 下，模型可按内容选择子目录，缺失目录自动创建。

## 评分机制

总分 **70 分**：

- **确定性检查 20 分**——代码判断，模型不能覆盖：文件形态、frontmatter 合法性、`name` 是否 kebab-case、`description` 长度、内容体积、命名前缀、一次性文件特征。
- **五维判断 50 分**——模型读正文后每维 0–10：可复用性、事实性、结构化、去重性、可验证性。

分数在手动上传时只作记录；夜间自动上传用它作为 40 分门槛。

## 时效性

条目可以带三个字段：

```yaml
verified: 2026-11-30      # 最后确认内容仍正确的时间
verified_basis: review    # review / documented / commit
review_after: 60          # 可选，覆盖默认复查周期
```

默认复查周期 **60 天**。`knowledge_lint` 分三类报告：

| 状态 | 含义 |
|---|---|
| `stale` | 有过日期但已超期 |
| `commitDerived` | 日期来自提交记录，从未人工复查 |
| `neverVerified` | 从没有日期 |

## 知识库容量

每轮对话都要携带每条技能的名字和描述，这是固定的上下文成本。`knowledge_lint` 会报告：

| 状态 | catalog 字符数 |
|---|---|
| `ok` | < 8,000 |
| `soft` | 8,000–12,000，建议合并去重 |
| `hard` | > 12,000，应拒绝新的低价值条目 |

`knowledge_search` 会记录每个条目被检索的次数，供将来判断哪些条目该淘汰。

## 脱敏边界

**过度脱敏会毁掉检索能力**：删掉板卡型号后，别人搜「P7885 hdc」就找不到这条知识。

必须保留：板卡/芯片型号、软件版本号、代码路径与函数名、构建命令与日志关键字——这些是可复现的前提。

必须脱敏：个人绝对路径、账号与密钥、内网 IP 与域名、个人姓名与工号。

判断原则：**删掉它，别人还能复现吗？** 能复现就保留。

## 重要限制

1. **评分会波动。** 同一份文档两次评审可能相差数分，所以夜间用单一门槛、手动看理由。
2. **只扫描一层。** 与 DSH 技能发现机制一致，只识别 `<root>/<name>/SKILL.md` 和 `<root>/<name>.md`。
3. **名称必须是 kebab-case。** 含大写或下划线的条目会被静默跳过。
4. **本插件只负责到你自己的分支。** 合并到 `master`、分支汇总、历史回填、淘汰决策属于维护者操作。
5. **`~/.dsh/skills` 是共享目录。** 约定使用 `ch-` 前缀避免与他人技能冲突。
6. **定时任务要自己建。** 插件不含调度器。
