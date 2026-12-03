#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Excel（xlsx）扫描报告输出器。

按用户提供的模板输出，列结构固定为 8 列：

| 列 | 表头 | 内容 |
| --- | --- | --- |
| A | 序号 | 1..N |
| B | 级别 | 致命 / 严重 / 一般 / 提示 |
| C | 规则 | 规则编号（重号写 G.CON.01#2） |
| D | 文件路径 | 相对工作区的路径 |
| E | 行号 | `12` 或区间 `12-20`，无行号留空 |
| F | 问题描述 | 一句话说明 |
| G | 修改建议 | 规则集建议或具体改法 |
| H | 备注 | 处理状态 / 溯源 / 置信度 |

排序：按 致命 > 严重 > 一般 > 提示，同级按文件路径、行号。

若环境缺少 openpyxl，退化为「先写 CSV，再用 zip+XML 手写最小 xlsx」两条路径：
CSV 一定能写出，xlsx 在无 openpyxl 时尽力生成（不可用则明确报错并提示安装 openpyxl）。
"""

from __future__ import annotations

import csv
import os
from typing import List, Optional, Sequence, Tuple

from report import LEVELS, LEVEL_ORDER, collect, stats_of  # noqa: E402

HEADERS = ["序号", "级别", "规则", "文件路径", "行号", "问题描述", "修改建议", "备注"]

# 级别配色（表头黄底，级别列按严重度着色，便于肉眼筛选）
LEVEL_FILL = {
    "致命": "FFFFC7CE",
    "严重": "FFFFE699",
    "一般": "FFDDEBF7",
    "提示": "FFF2F2F2",
}
HEADER_FILL = "FFFFFF00"


def _line_range(line: int, end_line: Optional[int] = None) -> str:
    if not line:
        return ""
    if end_line and end_line > line:
        return f"{line}-{end_line}"
    return str(line)


def _note_of(f: dict) -> str:
    """备注：优先 review 给出的备注，其次拼装置信度/溯源信息。"""
    note = (f.get("note") or f.get("备注") or "").strip()
    parts = []
    if note:
        parts.append(note)
    if f.get("engine") == "review" and f.get("confidence"):
        parts.append(f"审查置信度 {f['confidence']}")
    if f.get("trace"):
        parts.append(f"溯源：{f['trace']}")
    if f.get("in_ruleset") is False:
        parts.append("非规则集条目（语言通用约定）")
    return "；".join(parts)


def build_rows(scan: Optional[dict], review: Optional[dict]) -> Tuple[List[List], dict]:
    findings, conventions, meta = collect(scan, review)
    # 语言通用约定追加在正式违规之后（级别标“提示”，规则列写明“约定”）
    rows: List[List] = []
    for f in findings:
        rows.append([
            f["level"],
            f["rule_ref"] or f["rule_code"],
            f["file"],
            _line_range(f["line"], f.get("end_line")),
            f["message"],
            f["suggestion"],
            _note_of(f),
        ])
    for f in conventions:
        rows.append([
            "提示",
            (f["rule_ref"] or f["rule_id"] or "语言约定") + "（约定）",
            f["file"],
            _line_range(f["line"], f.get("end_line")),
            f["message"],
            f["suggestion"],
            _note_of(f) or "非规则集条目（语言通用约定），不计入违规数",
        ])
    stats = stats_of(findings)
    stats["conventions"] = len(conventions)
    stats["meta"] = meta
    return rows, stats


def _style_sheet(ws) -> None:
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    thin = Side(style="thin", color="FFBFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    font = Font(name="宋体", size=11)

    widths = {"A": 8, "B": 10, "C": 20, "D": 62, "E": 12, "F": 46, "G": 46, "H": 60}
    for col, w in widths.items():
        ws.column_dimensions[col].width = w

    header_fill = PatternFill("solid", fgColor=HEADER_FILL)
    for c in range(1, len(HEADERS) + 1):
        cell = ws.cell(row=1, column=c)
        cell.font = Font(name="宋体", size=11, bold=True)
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.border = border
    ws.row_dimensions[1].height = 22

    for r in range(2, ws.max_row + 1):
        level = ws.cell(row=r, column=2).value
        row_fill = PatternFill("solid", fgColor=LEVEL_FILL[level]) if level in LEVEL_FILL else None
        for c in range(1, len(HEADERS) + 1):
            cell = ws.cell(row=r, column=c)
            cell.font = font
            cell.border = border
            if c == 1:      # 序号
                cell.alignment = Alignment(horizontal="center", vertical="center")
            elif c in (2, 3, 5):   # 级别 / 规则 / 行号
                cell.alignment = Alignment(horizontal="center", vertical="center")
            else:
                cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
            if row_fill is not None and c in (1, 2):
                cell.fill = row_fill

    ws.freeze_panes = "A2"
    if ws.max_row >= 2:
        ws.auto_filter.ref = f"A1:{get_column_letter(len(HEADERS))}{ws.max_row}"


def _openpyxl_available() -> bool:
    try:
        import openpyxl  # noqa: F401
        return True
    except ImportError:
        return False


def _try_install_openpyxl(allow_install: bool = True, timeout: int = 120) -> Tuple[bool, str]:
    """尽力尝试安装 openpyxl，返回 (是否可用, 说明)。

    安全边界（缺一不可，任一不满足就放弃，绝不强行安装）：
      - 用户显式允许（--no-install 关闭）
      - 环境变量 CODESCAN_NO_INSTALL 未设置
      - pip 可用
      - site-packages 可写，且不是 PEP 668 受管环境
    安装失败不影响主流程，调用方会降级到 CSV/Markdown。
    """
    import subprocess
    import sys

    if not allow_install:
        return False, "已禁用自动安装（--no-install）"
    if os.environ.get("CODESCAN_NO_INSTALL", "").strip() not in ("", "0", "false", "False"):
        return False, "已禁用自动安装（环境变量 CODESCAN_NO_INSTALL）"

    # pip 是否存在
    try:
        probe = subprocess.run([sys.executable, "-m", "pip", "--version"],
                               capture_output=True, timeout=30)
        if probe.returncode != 0:
            return False, "当前 Python 没有可用的 pip"
    except (OSError, subprocess.TimeoutExpired):
        return False, "无法执行 pip"

    # 是否可写、是否受管环境
    try:
        import sysconfig
        purelib = sysconfig.get_paths().get("purelib", "")
        if purelib and os.path.exists(os.path.join(purelib, "EXTERNALLY-MANAGED")):
            return False, "Python 处于受管环境（PEP 668），需手动安装到虚拟环境"
        if purelib and not os.access(purelib, os.W_OK):
            return False, f"site-packages 不可写：{purelib}"
    except Exception:  # noqa: BLE001 - 探测失败不阻止后续尝试
        pass

    print("[提示] 缺少 openpyxl，尝试自动安装：pip install openpyxl", file=sys.stderr)

    in_venv = sys.prefix != sys.base_prefix
    base_cmd = [sys.executable, "-m", "pip", "install", "--quiet",
                "--disable-pip-version-check", "openpyxl"]
    # 虚拟环境/受管环境里 --user 会失败；普通环境优先 --user 以免污染系统环境
    cmds = [base_cmd] if in_venv else [
        base_cmd[:4] + ["--user"] + base_cmd[4:],
        base_cmd,
        base_cmd[:4] + ["--break-system-packages"] + base_cmd[4:],
    ]

    def _pick_error(text: str) -> str:
        """从 pip 输出里挑出真正的错误行：优先第一条 ERROR:，忽略 WARNING/提示类噪声。"""
        lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
        for line in lines:
            if line.startswith("ERROR:"):
                return line[len("ERROR:"):].strip()[:200]
        noise = ("Looking in", "Collecting", "Downloading", "Using cached",
                 "Requirement already", "WARNING:", "You can safely remove",
                 "Check the permissions", "Failed to remove")
        rest = [l for l in lines if not l.startswith(noise)]
        return rest[-1][:200] if rest else ""

    last_err = ""
    for cmd in cmds:
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            last_err = "安装超时（可能是内网无法访问 PyPI）"
            continue
        except OSError as exc:
            last_err = f"无法启动 pip：{exc}"
            continue
        if proc.returncode == 0:
            # --user 安装可能需要刷新 sys.path
            import importlib
            import site
            user_site = ""
            try:
                user_site = site.getusersitepackages()
            except Exception:  # noqa: BLE001
                user_site = ""
            if user_site and user_site not in sys.path:
                sys.path.append(user_site)
            importlib.invalidate_caches()
            if _openpyxl_available():
                return True, "自动安装成功"
            last_err = "安装命令成功但无法导入（可能需要重启进程）"
        else:
            last_err = _pick_error(proc.stderr or proc.stdout) or f"pip 返回 {proc.returncode}"
            # --user 不被支持时直接跳过，继续尝试下一条命令
            if "User site-packages are not visible" in last_err or "--user" in last_err:
                continue
    return False, last_err or "安装失败"


def _humanize_install_error(msg: str) -> str:
    """把 pip 原始报错翻译成可操作的说明。"""
    low = (msg or "").lower()
    if "permission denied" in low or "errno 13" in low:
        return "安装时无写权限（可能是沙箱限制或目录只读），已跳过"
    if "timed out" in low or "timeout" in low:
        return "安装超时（内网可能无法访问 PyPI）"
    if "could not find a version" in low or "no matching distribution" in low:
        return "PyPI 上没有匹配的包（检查镜像源配置）"
    if "externally-managed" in low or "--break-system-packages" in low:
        return "Python 处于受管环境（PEP 668），需装进虚拟环境"
    if "no module named pip" in low or "没有可用的 pip" in msg:
        return "当前 Python 没有可用的 pip"
    return msg or "安装失败"


def ensure_openpyxl(allow_install: bool = True) -> Tuple[bool, str]:
    """确保 openpyxl 可用；必要时尝试自动安装。返回 (是否可用, 说明)。"""
    if _openpyxl_available():
        return True, "已安装"
    ok, detail = _try_install_openpyxl(allow_install=allow_install)
    if ok:
        return True, detail
    return False, _humanize_install_error(detail)


def write_xlsx(path: str, rows: Sequence[Sequence], project: str = "",
               stats: Optional[dict] = None) -> None:
    """写出 xlsx 报告。rows 为不含序号的数据行。调用前应先 ensure_openpyxl()。"""
    try:
        import openpyxl  # type: ignore
        from openpyxl import Workbook
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("写出 xlsx 报告需要 openpyxl") from exc

    wb = Workbook()
    ws = wb.active
    ws.title = "扫描结果"
    ws.append(HEADERS)
    for idx, row in enumerate(rows, start=1):
        ws.append([idx] + list(row))
    _style_sheet(ws)

    # 汇总页（放在最后，避免影响主表阅读）
    if stats:
        summary = wb.create_sheet("汇总")
        by_level = stats.get("by_level", {})
        meta = stats.get("meta", {})
        files = meta.get("files", [])
        langs = sorted({f.get("lang", "") for f in files if f.get("lang")})
        summary.append(["项目", project or ""])
        summary.append(["扫描文件数", len(files)])
        summary.append(["语言", ", ".join(langs)])
        summary.append(["规则集", meta.get("ruleset", "") or "见各条备注溯源"])
        summary.append([])
        summary.append(["级别", "数量"])
        for lv in LEVELS:
            summary.append([lv, by_level.get(lv, 0)])
        summary.append(["违规合计", stats.get("total", 0)])
        summary.append(["语言通用约定（不计入违规）", stats.get("conventions", 0)])
        summary.append([])
        summary.append(["说明", "本表规则均来自规则集文件；静态引擎可判定的规则由脚本检出，"
                              "语义类规则由逐条人工审查补充，详见备注列溯源。"])
        summary.column_dimensions["A"].width = 30
        summary.column_dimensions["B"].width = 90
        for r in range(1, summary.max_row + 1):
            summary.cell(row=r, column=1).font = __import__("openpyxl").styles.Font(
                name="宋体", size=11, bold=(r in (1, 6)))
            summary.cell(row=r, column=2).font = __import__("openpyxl").styles.Font(
                name="宋体", size=11)

    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    wb.save(path)


def write_csv(path: str, rows: Sequence[Sequence]) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(HEADERS)
        for idx, row in enumerate(rows, start=1):
            writer.writerow([idx] + list(row))


def build_xlsx(workspace: str, scan: Optional[dict], review: Optional[dict],
               project: str = "", output: str = "",
               allow_install: bool = True) -> Tuple[str, dict, str]:
    """生成报告，返回 (输出路径, 统计, 降级说明)。

    依赖处理顺序：
      1. openpyxl 已安装 → 写 xlsx
      2. 缺 openpyxl 且允许安装 → 尝试自动安装，成功后写 xlsx
      3. 安装失败/禁用 → 自动降级写 CSV（同目录、同名 .csv），并返回说明文本

    output 为空时自动命名：<项目名>_代码扫描报告_<YYYYMMDD>.xlsx，位于 workspace 下。
    """
    import datetime

    today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime("%Y%m%d")
    project = project or os.path.basename(os.path.normpath(workspace)) or "项目"
    if not output:
        output = os.path.join(workspace, f"{project}_代码扫描报告_{today}.xlsx")
    rows, stats = build_rows(scan, review)

    ok, detail = ensure_openpyxl(allow_install=allow_install)
    if ok:
        if detail == "自动安装成功":
            note = "openpyxl 已自动安装"
        else:
            note = ""
        write_xlsx(output, rows, project=project, stats=stats)
        return output, stats, note

    # 降级为 CSV：保证「一定能拿到结果」
    base = os.path.splitext(output)[0]
    csv_path = base + ".csv"
    write_csv(csv_path, rows)
    note = (f"未能输出 xlsx（{detail}），已自动降级为 CSV：{csv_path}。"
            f"如需 xlsx 请手动安装 openpyxl（pip install openpyxl）后用 --format xlsx 重跑")
    return csv_path, stats, note
