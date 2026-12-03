# 审查结果 JSON 格式（review.json）

模型逐条审查规则的结论写入此文件，再由 `report` 子命令与静态扫描结果合并。

## 1. 顶层结构

```json
{
  "ruleset": "Java门禁规则集_OAT_敏感词 - 20260126.xlsx",
  "findings": [ Finding, ... ],
  "notes": [ "审查说明文本", ... ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `ruleset` | 否 | 本次审查使用的规则集文件名；多语言时可不填，报告会从各条 finding 的 `trace` 推断 |
| `findings` | 是 | 违规条目数组；无违规则为 `[]` |
| `notes` | 否 | 审查过程说明，写入报告“扫描说明与限制” |

## 2. Finding 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `rule` | 是 | 规则编号，如 `G.CON.01`；重号场景写 `G.CON.01#2`（第 2 个场景） |
| `rule_code` | 否 | 与 `rule` 相同即可；缺省时脚本从 `rule` 拆出 |
| `rule_title` | 建议 | 规则描述，取自规则集 `规则名称` 列去掉编号后的部分 |
| `level` | 是 | `致命` / `严重` / `一般` / `提示`，**必须与规则集 B 列一致**（静态结果会自动带入） |
| `file` | 是 | 相对工作区的路径，用 `/` 分隔，如 `src/main/Demo.java` |
| `line` | 是 | 行号（整数，1-based，实际代码行） |
| `column` | 否 | 列号 |
| `message` | 是 | 一句话说明为什么违规（不要复制规则标题） |
| `snippet` | 建议 | 违规代码片段（1–6 行） |
| `suggestion` | 建议 | 修改建议；优先引用规则集 K 列，规则集无建议时给出可操作方案（含改后示例） |
| `cwe` | 否 | 取自规则集 N 列 |
| `confidence` | 建议 | `高` / `中` / `低`；`低` 会在报告里提示需人工确认 |
| `trace` | 建议 | 规则出处：`<规则集文件名> 第<行号>行 · <规则引用>` |
| `note` | 否 | 处理状态说明，原样进入 xlsx 报告的「备注」列（如“已修复：改为…，提交 abc123”） |
| `end_line` | 否 | 问题跨多行时给结束行号，xlsx 行号列显示为 `起始-结束` |

## 3. 写法要求

1. **一条违规一个 finding**，不要把多处合并成一条；同一规则在多处命中就写多条。
2. `level` 必须照抄规则集，不要自行升降级（如把“提示”升成“严重”）。
3. `line` 必须是真实行号，不能用“大概在文件中间”这类模糊描述。
4. 未命中任何规则的代码**不要写进 findings**；想提示的通用建议放 `notes`
   或标 `"in_ruleset": false`（会被报告归入“其他发现”，不计入违规数）。
5. 同一规则同一位置不要重复报告（静态引擎已报过的，`report` 会自动去重）。

## 4. 示例

```json
{
  "ruleset": "Java门禁规则集_OAT_敏感词 - 20260126.xlsx",
  "findings": [
    {
      "rule": "G.CON.01#1",
      "rule_code": "G.CON.01",
      "rule_title": "对共享变量做同步访问控制时需避开同步陷阱--避免使用class这类容易造成歧义的对象锁",
      "level": "致命",
      "file": "src/Demo.java",
      "line": 12,
      "column": 9,
      "message": "使用 synchronized (getClass()) 作为锁，子类实例持有不同锁对象，无法真正互斥",
      "snippet": "synchronized (getClass()) {\n    return format.parse(str);\n}",
      "suggestion": "改为 synchronized (Demo.class)，或使用专门的私有 lock 对象",
      "cwe": "413",
      "confidence": "高",
      "trace": "Java门禁规则集_OAT_敏感词 - 20260126.xlsx 第7行 · G.CON.01#1"
    },
    {
      "rule": "G.ERR.01",
      "rule_title": "不要通过一个空的catch块忽略异常",
      "level": "严重",
      "file": "src/Demo.java",
      "line": 21,
      "message": "catch 块为空，异常被静默吞掉，无法感知解析失败",
      "snippet": "catch (ParseException e) {\n}",
      "suggestion": "至少记录日志 log.warn(\"parse failed\", e)，或向上抛出",
      "confidence": "高",
      "trace": "Java门禁规则集_OAT_敏感词 - 20260126.xlsx 第xx行 · G.ERR.01"
    }
  ],
  "notes": [
    "Java 实质规则 129 条已逐条审查，其中并发类 G.CON.* 12 条、异常类 G.ERR.* 8 条命中 1 条。",
    "G.SER.* 序列化规则因本文件无序列化代码，判定不适用。"
  ]
}
```
