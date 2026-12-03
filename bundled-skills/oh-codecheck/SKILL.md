---
name: oh-codecheck
description: >-
  使用本地门禁规则集（xlsx：Java/C/C++/TS/JS/Python/ArkTS/仓颉/JSON/敏感词）对代码做合规扫描并生成 xlsx 报告。
  先按语言选择规则集，再用内置脚本跑确定性检查（尺寸/命名/敏感词/不安全函数/公网地址/空 catch 等），
  最后把脚本判不了的语义规则（并发、序列化、加密、异常处理等）逐条人工审查补全，
  输出带规则编号与 xlsx 行号溯源的报告，可直接给出修改建议。
  用户要求代码扫描、代码检视/review 代码、门禁检查、开源合规检查、敏感词检查、生成扫描报告，
  或询问“这段代码违反了哪些规则”“帮我检查这个项目”时使用。
  Keywords: code scan, code review, gate check, compliance check, lint rules, sensitive words,
  OAT license check, code inspection, static analysis report.
license: 内部使用（规则集来自华为 OpenHarmony 门禁规则集，使用前请确认授权范围）
compatibility: 需要 Python 3.8+（仅用标准库）；生成 xlsx 报告需 openpyxl，缺失时可用 --format md 输出 Markdown。无网络依赖。
metadata:
  version: "1.0"
  languages: java, c, cpp, typescript, javascript, python, arkts, cangjie, json
  report-format: xlsx (default), md
---

# 基于门禁规则集的代码扫描（oh-codecheck）

对一段代码或整个仓库，按本地门禁规则集逐条核对，输出可追溯的扫描报告。

**核心原则**：报告中出现的每条规则都必须来自规则集文件真实内容，并给出 xlsx 行号溯源；
判不了的规则如实标注“需人工确认”，**绝不编造规则**。

---

## 0. 准备工作（每次执行前）

脚本位于本 skill 的 `scripts/` 下。先确定解释器与目录：

```bash
# 任意 Python 3.8+ 都能跑（规则集解析只用标准库）。
# 若不确定用哪个解释器，先跑一次自检/探测（跨工具通用）：
#   python <SKILL_DIR>/scripts/doctor.py          # 看当前环境是否够用
#   python <SKILL_DIR>/scripts/doctor.py --find   # 列出本机可用解释器并给推荐
PY=python
# 需要 xlsx 报告时，优先选用带 openpyxl 的解释器（doctor --find 的第一项）

SKILL_DIR=<本 skill 所在目录>          # oh-codecheck 目录
RULESET_DIR="$SKILL_DIR/规则集"        # 规则集已内置在 skill 目录下
```

规则集随 skill 一起分发（`oh-codecheck/规则集/*.xlsx`），脚本默认就会定位到它，
所以 `--ruleset-dir` 通常可以省略，只有规则集放在别处时才需显式传入。

确认规则集可读：

```bash
$PY "$SKILL_DIR/scripts/codecheck.py" rules --summary
```

输出每个规则集文件的规则总数 / 敏感词规则数 / 实质规则数 / 带建议的规则数。
若目录不存在或某语言缺规则集，**直接告诉用户缺少哪个语言的规则集**，不要用别的语言规则集顶替。

---

## 1. 确定扫描范围与语言

先把范围固定下来，后续所有步骤都基于同一份文件清单：

| 用户说 | `--paths` 取值 |
| --- | --- |
| “扫描这个仓库 / 整个项目” | `.`（脚本会跳过 `node_modules`、`build`、`out`、`.git` 等目录） |
| “扫描 src 下” | `src` |
| “检查这个文件” | 具体文件路径 |

语言由扩展名自动判定：

| 扩展名 | 语言 | 规则集文件关键字 |
| --- | --- | --- |
| `.java` | JAVA | `Java` |
| `.c/.h/.cpp/.cc/.hpp/.hxx/.inl` | C++ | `C语言` |
| `.ts/.mts/.cts` | TYPESCRIPT | `Ts`（不会误匹配 ArkTs） |
| `.js/.mjs/.cjs/.jsx` | JAVASCRIPT | `JS` |
| `.py` | PYTHON | `Python` |
| `.ets` | ARKTS | `ArkTs` |
| `.json/.json5` | JSON | `JSON`（XTS 专用，只扫 `Test.json`/`build-profile.json5` 类文件） |
| `.md` | DOCS | `敏感词规则集(docs仓专属)` |
| 仓颉 `.cj` | CANGJIE | `仓颉` |

同一文件名有多个日期版本时，用最新的日期后缀。

---

## 2. 生成扫描计划

```bash
$PY "$SKILL_DIR/scripts/codecheck.py" plan \
    --workspace . --paths src \
    --output .oh-codecheck/plan.json
```

产出的 `plan.json` 包含：规则集清单、语言、待扫文件（含行数）、**需人工审查的实质规则全集**
（含正确示例、错误示例、修改建议、CWE、xlsx 行号）。

关键数字先看一眼：`substantive_rules` 是该语言真正需要动脑判断的规则数。
（例如 Java 规则集 436 条中有 307 条是敏感词规则，实质规则只有 129 条。）

---

## 3. 跑确定性静态扫描

```bash
$PY "$SKILL_DIR/scripts/codecheck.py" check \
    --workspace . --paths src \
    --output .oh-codecheck/scan.json
# 需要语言通用命名提示时追加 --convention
# 只跑部分规则：--only G.FMT G.NAM   /  跳过：--skip WordsTool
```

静态引擎覆盖以下**可机械判定**的规则（阈值全部读自规则集「选项」列）：

| 类别 | 覆盖内容 | 对应规则（按语言，编号不统一） |
| --- | --- | --- |
| 敏感词 | 规则集 `WordsTool.*` 的词表，代码与文档全文扫描 | `WordsTool.*`（各语言一致） |
| 尺寸度量 | 源文件行数、函数/代码块行数、嵌套深度、圈复杂度、方法行数、参数个数 | `超大函数[LANG]`、`超大圈复杂度`、`超大深度函数`、`超大源文件`；Java 另有 `G.MET.01` |
| 行长 | 行宽超限（默认 160，ArkTS 120，以规则选项为准） | Java/TS/JS `G.FMT.02`；C++ `G.FMT.05-CPP` |
| 命名 | 变量/方法/类命名风格（**按标题语义匹配**） | Java 变量 `G.NAM.06`、方法 `G.NAM.04`；ArkTS/TS `G.NAM.02`/`G.NAM.03`；Python `G.NAM.01`（蛇形） |
| 地址 | 硬编码公网 IP / 外网 URL | **Java `G.OTH.04`**；TS/JS/C++/ArkTS `G.OTH.05`；Python 无 |
| 动态执行 | `eval()` / `new Function()` | `G.AOD.01` |
| 声明规范 | 未声明变量赋值、语句缺分号 | `G.DCL.01`、`G.FMT.12` |
| 注释 | 交付代码中的 TODO/FIXME/TBD | **Java `G.CMT.07`**；C++ `G.CMT.05-CPP` |
| 异常 | 空 catch 块 | `G.ERR.01` |
| C/C++ | 不安全函数（`strcpy/strcat/sprintf/gets...`）、危险函数（`realloc/atoi...`）、`std::string` 存口令、`#if` 未闭合 | `G.FUU.21`、`G.FUU.09`、`G.STD.07-CPP`、`G.PRE.13` |
| 仓库 | 二进制文件 | `OAT.1` |

> **注意编号差异**：同一含义的规则在不同语言规则集中编号不同（如上表粗体）。
> 引擎**按规则标题语义定位**、编号仅作兜底，所以换语言不会漏检；
> 但若你改写了规则标题文字，对应检查会失效。

`scan.json` 里 `findings` 是**规则违规**（每条带 `trace` 规则溯源），
`conventions` 是语言通用约定提示（`in_ruleset=false`，不计入违规数，报告单独成节）。

**这一步不是全部**：静态引擎只覆盖上述类别。同语言下其余规则必须走第 4 步。

---

## 4. 对静态判定不了的规则逐条人工审查

规则集多数条目是语义规则（并发陷阱、序列化泄露、加密算法、异常处理、接口设计……），
必须读代码判断。按下面流程执行，避免漏审或瞎猜：

1. 从 `plan.json` 的 `review_rules[].rules` 取**实质规则**列表（已排除敏感词规则）。
2. **按类别批量审**，不要逐条孤立看：规则标题前缀已经分类，例如
   `G.CON`（并发）、`G.SER`（序列化）、`G.EDV`（外部数据/XML）、`G.FIO`（文件操作）、
   `G.ERR`（异常）、`G.DCL/G.TYP/G.EXP`（声明/类型/表达式）、`G.FMT`（格式）、`OAT`（开源治理）。
3. 每类先用 `grep`/`rg` 定位相关代码模式（如 `synchronized`、`Executors`、`XMLParser`、
   `ObjectInputStream`、`Runtime.exec`、`catch`），再把**规则集给的错误示例**与代码比对。
4. 判定标准：
   - 代码模式与「错误示例」实质一致 → 违规；
   - 有规则明确允许的例外（示例中有“例外”段）→ 不违规；
   - 仅形似但语义不同 → 不报（宁缺勿滥，避免误报）。
5. 需要更多上下文时用 `$PY scripts/codecheck.py rules --lang <LANG> --query <关键字> --with-samples`
   查回原始规则（含正确/错误示例、修改建议、xlsx 行号）。

把审查结论写成 JSON（字段格式见 `references/review-schema.md`），存为 `.oh-codecheck/review.json`：

```json
{
  "ruleset": "Java门禁规则集_OAT_敏感词 - 20260126.xlsx",
  "findings": [
    {
      "rule": "G.CON.01",
      "rule_title": "对共享变量做同步访问控制时需避开同步陷阱",
      "level": "致命",
      "file": "src/Demo.java",
      "line": 9,
      "message": "在可被继承的类方法中使用 synchronized(getClass()) 作为锁",
      "snippet": "synchronized (getClass()) {",
      "suggestion": "改为 synchronized (Demo.class) 或专用私有锁对象",
      "cwe": "413",
      "confidence": "高",
      "trace": "Java门禁规则集_OAT_敏感词 - 20260126.xlsx 第7行 · G.CON.01#1"
    }
  ],
  "notes": ["Java 实质规则 129 条已逐条审查，其中并发类 12 条命中 1 条。"]
}
```

规则编号在同一语言内可能重复（如 Java `G.CON.01` 有 5 个场景），此时用 `G.CON.01#2` 形式
标出第几个场景，并保留 `trace` 行号——**这样才能唯一追溯到规则集原行**。

审查结束后，若需要补充静态扫描没覆盖的命名等问题，用 `--convention` 重跑一次 `check`。

---

## 5. 生成报告（xlsx 模板）

报告**默认输出 xlsx**，严格按模板的 8 列结构：

| 列 | 表头 | 内容 |
| --- | --- | --- |
| A | 序号 | 1..N |
| B | 级别 | 致命 / 严重 / 一般 / 提示 |
| C | 规则 | 规则编号（重号写 `G.CON.01#2`） |
| D | 文件路径 | 相对工作区的路径 |
| E | 行号 | `12` 或区间 `12-20`；无行号留空 |
| F | 问题描述 | 一句话说明 |
| G | 修改建议 | 规则集建议或具体改法 |
| H | 备注 | 处理状态 / 置信度 / 规则溯源 |

```bash
$PY "$SKILL_DIR/scripts/codecheck.py" report \
    --workspace . --scan .oh-codecheck/scan.json --review .oh-codecheck/review.json \
    --project <项目名>
# 输出：<项目名>_代码扫描报告_<YYYYMMDD>.xlsx（默认落在 --workspace 下）
# 指定路径：--output "<路径>.xlsx"
```

- 首个工作表「扫描结果」是 8 列明细，按 致命 > 严重 > 一般 > 提示 排序，表头冻结并带筛选。
- 第二个工作表「汇总」给出项目、扫描文件数、语言、各级别计数。
- 语言通用约定的条目排在明细末尾，规则列标「（约定）」，备注注明“非规则集条目”。

需要 Markdown 版时加 `--format md`（适合直接贴进文档/PR）：

```bash
$PY "$SKILL_DIR/scripts/codecheck.py" report --workspace . \
    --scan .oh-codecheck/scan.json --review .oh-codecheck/review.json --format md \
    --project <项目名> --query "src/ 下 Java/TS 源码" \
    --output "<项目名>_代码扫描报告_<今天日期>.md"
```

在 `review.json` 里给某条加 `note` 字段，会原样进入 xlsx 的「备注」列（例如写“已修复：xxx”）。

写完报告后**把关键结论直接回复给用户**（总违规数、各级别数量、Top 问题、最需先修的项），
不要只说“报告已生成”。

---

## 交付物与目录约定

```
.oh-codecheck/                      # 中间产物（可加进 .gitignore）
  plan.json   scan.json   review.json
<项目名>_代码扫描报告_<日期>.xlsx    # 最终报告（默认 xlsx；--format md 时为 .md）
```

- 报告放在**当前项目工作区**下；用户指定目录时按其指定。
- 日期取当前系统时间（脚本默认使用东八区当前时间），不要臆造日期。
- xlsx 输出依赖 openpyxl；缺库时改用 `--format md` 输出 Markdown 版。
- 中间产物留在 `.oh-codecheck/`，不要删，用户可能要复核。

---

## 硬性约束

1. **规则必须真实**：只引用 `plan.json` / `rules` 子命令返回的规则；缺某语言规则集时明确告知，不借用。
2. **行号必须真实**：引用位置以实际读到的代码为准；静态结果的行号由脚本扫描得出，可直接用。
3. **不夸大、不隐瞒**：只静态覆盖了一部分规则，必须在报告“扫描说明与限制”里说清楚哪些类别是审查得出的、可能漏报。
4. **敏感词中文匹配需复核**：中文没有分词边界，`WordsTool.doc1` 等词是子串匹配，命中后要结合上下文判断是否真违规。
5. **大仓库分批**：文件数超过约 300 个或单文件超过 2000 行时，按目录分批 `check`，最后用
   `merge` 或多次 `report --scan` 合并；不要一次性全量读进上下文。
6. **不要用别的工具链顶替**：不要改成 ESLint/CheckStyle/Sonar 的输出——本 skill 的判定依据是规则集本身。

---

## 常见问题

| 现象 | 处理 |
| --- | --- |
| `规则集目录不存在` | 确认 `oh-codecheck/规则集/` 存在；规则集放在别处时用 `--ruleset-dir` 指定 |
| `缺少语言 X 对应的规则集` | 如实告知用户，该语言跳过并写入报告“扫描说明” |
| 规则计数为 0 | 检查 `--paths` 是否指到了空目录，或扩展名不在支持列表 |
| 静态结果为空 | 正常：说明该语言的规则多为语义类，以第 4 步审查为准 |
| 中文输出乱码 | 脚本已强制 UTF-8 输出；若终端仍乱码，用 `--output` 写文件再读 |

## 依赖处理（缺 openpyxl 时）

生成 xlsx 报告需要 openpyxl，脚本按以下顺序处理，**不会中断扫描**：

1. 已安装 openpyxl → 直接写 xlsx
2. 缺失 → **自动尝试** `pip install openpyxl`（普通环境优先 `--user`，虚拟环境直接装）
3. 安装失败（无 pip、无网络、无写权限、PEP 668 受管环境等）→ **自动降级为 CSV**，
   同名同目录，并打印一行可操作的原因说明

控制开关：

| 方式 | 作用 |
| --- | --- |
| `--no-install` | 本次不尝试自动安装，直接降级 |
| 环境变量 `CODESCAN_NO_INSTALL=1` | 全局禁用自动安装（适合内网/离线环境） |
| `--format md` | 不依赖任何第三方库，直接出 Markdown |

注意：**没有 Python 解释器时脚本无法运行**，这是硬前提（脚本全部为 Python 实现）。
AI 工具通常自带运行时；若用户环境确实没有 Python，先如实告知，不要尝试其他工具链顶替。

参考文档：
- `references/ruleset-format.md`——xlsx 列结构、选项语法、各语言规则分布
- `references/review-schema.md`——审查结果 JSON 字段与示例
- `references/report-template.md`——报告模板与写作要求
- `references/portability.md`——**跨工具使用**（Codex/Trae/OpenCode/Claude Code 等的安装位置、调用差异、降级用法）
