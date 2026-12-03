# 跨工具使用指南（Codex / Trae / OpenCode / Claude Code / DSH …）

本 skill 遵循 **Agent Skills 开放规范**（`SKILL.md` + `scripts/` + `references/`），
不绑定任何特定工具。本文说明在各工具中如何安装与调用，以及移植时的注意事项。

## 1. 前提

| 项 | 要求 |
| --- | --- |
| Python | **3.8+**（脚本仅用标准库，无需第三方包） |
| openpyxl | 可选。**仅** `report` 生成 xlsx 时需要；缺失时会尝试自动安装，失败则降级为 CSV |
| 网络 | 扫描全程不需要；仅“自动安装 openpyxl”时才会访问 PyPI |
| 磁盘 | 约 500 KB（含 9 个规则集 xlsx） |

先自检环境（任何工具里都适用）：

```bash
python scripts/doctor.py          # 当前环境够不够用
python scripts/doctor.py --find   # 本机所有可用解释器 + 推荐项
```

## 2. 安装位置

把整个 `oh-codecheck/` 目录放到下表中任一位置即可（**目录名与 `name` 保持一致**，
即 `oh-codecheck`）。

| 工具 | 全局位置 | 项目级位置 | 说明 |
| --- | --- | --- | --- |
| **Claude Code** | `~/.claude/skills/oh-codecheck/` | `.claude/skills/oh-codecheck/` | 规范发源地，兼容性最好 |
| **OpenCode** | `~/.config/opencode/skills/`<br>或 `~/.claude/skills/`、`~/.agents/skills/` | `.opencode/skills/`<br>或 `.claude/skills/`、`.agents/skills/` | 自动搜索兼容目录；也可在 `opencode.json` 的 `skills` 数组里加路径 |
| **Codex** | 取决于版本，优先试 `~/.codex/skills/` | 项目内 skill 目录 | 若该版本未内置 skills 机制，见第 4 节“降级用法” |
| **Trae** | 见其 IDE 的 Agent/规则配置 | 同上 | Trae 的 skills 支持随版本变化，按第 4 节使用最稳 |
| **DSH** | `~/.dsh/skills/` | — | 已验证可用 |

> 各工具都在快速迭代，目录名可能变动。**通用做法**：把目录放进工具能识别的 skills 根目录，
> 或用配置项显式指向本目录（如 OpenCode 的 `skills` 数组）。

## 3. 调用方式差异

不同工具加载 skill 的方式不同，但**执行流程一样**：

| 工具 | 触发方式 |
| --- | --- |
| Claude Code / DSH | 自动匹配描述，或 `/oh-codecheck` |
| OpenCode | 自动匹配，或提示中 `@oh-codecheck` |
| Codex / Trae | 按各工具的 skill/规则加载机制；无该机制时用第 4 节 |

脚本调用**与工具无关**，始终是：

```bash
python <SKILL_DIR>/scripts/codecheck.py <plan|check|report|rules|words> ...
```

注意各工具的脚本执行协议可能不同（有的直接给命令行，有的传 JSON 参数数组）。
**本 skill 一律用命令行形式**，因此工具需要能执行任意 shell/Python 命令。

## 4. 降级用法（工具不支持 skills 时）

把 `SKILL.md` 的正文内容贴进对话，或放进工具的规则文件
（如 `AGENTS.md`、`.trae/rules/`、项目根 `CLAUDE.md`），然后让模型按流程执行。
脚本照常可用，只是失去了“自动发现技能”的便利。

最小可用流程（任何工具、任何 shell）：

```bash
PY=python                      # 或 doctor --find 推荐的那个
S=<此 skill 目录>/scripts/codecheck.py

$PY $S check --workspace . --paths src --output .oh-codecheck/scan.json
$PY $S report --workspace . --scan .oh-codecheck/scan.json --project MyApp
```

## 5. 移植注意事项

1. **路径一律相对 skill 自身解析**：脚本按 `<skill>/规则集` 定位规则集，
   因此整个目录可以整体复制、重命名上级目录，都不影响运行。
2. **规则集文件名含中文**：主流系统无问题；若经过某些老式压缩工具或 CI 打包会乱码，
   建议用 zip/tar 原样打包，校验解压后 `ls 规则集/` 仍为 9 个文件。
3. **输出编码**：脚本已强制 UTF-8 输出；Windows 控制台若仍乱码，用 `--output` 写文件后查看。
4. **产物目录**：中间文件写在工作区的 `.oh-codecheck/`，建议加进 `.gitignore`。
5. **自动安装可能被拦截**：企业内网、只读环境、PEP 668 受管环境都会失败——
   这属于预期行为，会自动降级为 CSV。需要强制关闭用 `--no-install` 或
   环境变量 `CODESCAN_NO_INSTALL=1`。
6. **规则集授权**：规则集来自华为 OpenHarmony 门禁规则集，对外分发前请确认授权范围；
   也可只分发 `SKILL.md + scripts + references`，让对方用自己的规则集
   （`--ruleset-dir` 或环境变量 `CODESCAN_RULESET_DIR` 指定）。

## 6. 打包分发

```bash
# 直接打包整个目录（保留中文文件名）
zip -r oh-codecheck.zip oh-codecheck/
# 或
tar -czf oh-codecheck.tar.gz oh-codecheck/
```

解压后自检：

```bash
cd oh-codecheck && python scripts/doctor.py && python scripts/codecheck.py rules --summary
```

第二条命令能列出 9 个规则集及其规则数，即说明安装成功。
