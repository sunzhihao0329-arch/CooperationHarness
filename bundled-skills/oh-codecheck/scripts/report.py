#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""扫描报告生成：把静态扫描结果与模型审查结果合并为 Markdown 报告。

报告结构遵循 SKILL.md 的模板：
  概览 → 结论 → 违规明细（按级别排序）→ 规则命中统计 → 未覆盖/待确认 → 整改优先级
"""

from __future__ import annotations

import os
from typing import Dict, List, Optional, Sequence, Tuple

LEVELS = ("致命", "严重", "一般", "提示")
LEVEL_ORDER = {lv: i for i, lv in enumerate(LEVELS)}


def _norm_level(level: str) -> str:
    lv = (level or "").strip()
    return lv if lv in LEVEL_ORDER else "一般"


def _norm_finding(d: dict, engine: str) -> dict:
    """统一字段，容忍模型审查 JSON 的写法差异。"""
    file = d.get("file") or d.get("path") or d.get("文件名") or ""
    line = d.get("line") or d.get("line_no") or d.get("行号") or 0
    try:
        line = int(line)
    except (TypeError, ValueError):
        line = 0
    end_line = d.get("end_line") or d.get("endLine") or 0
    try:
        end_line = int(end_line) if end_line else 0
    except (TypeError, ValueError):
        end_line = 0
    rule_ref = (d.get("rule_ref") or d.get("report_ref") or d.get("rule") or
                d.get("rule_id") or d.get("规则") or "")
    rule_code = d.get("rule_code") or (str(rule_ref).split()[0] if rule_ref else "")
    return {
        "rule_ref": str(rule_ref).strip(),
        "rule_code": str(rule_code).strip(),
        "rule_title": d.get("rule_title") or d.get("title") or d.get("规则名称") or "",
        "level": _norm_level(d.get("level")),
        "file": str(file).replace("\\", "/"),
        "line": line,
        "end_line": end_line,
        "column": d.get("column") or 0,
        "message": d.get("message") or d.get("说明") or d.get("description") or "",
        "snippet": d.get("snippet") or d.get("代码") or "",
        "suggestion": d.get("suggestion") or d.get("修改建议") or "",
        "cwe": d.get("cwe") or d.get("CWE") or "",
        "trace": d.get("trace") or "",
        "evidence": d.get("evidence") or "",
        "confidence": d.get("confidence") or ("高" if engine == "static" else "中"),
        "note": d.get("note") or d.get("备注") or "",
        "engine": engine,
        "in_ruleset": d.get("in_ruleset", True),
    }


def _dedupe(items: Sequence[dict]) -> List[dict]:
    seen = set()
    out = []
    for it in items:
        key = (it["rule_ref"] or it["rule_code"], it["file"], it["line"], it["message"][:40])
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    return out


def collect(scan: Optional[dict], review: Optional[dict]) -> Tuple[List[dict], List[dict], dict]:
    findings: List[dict] = []
    conventions: List[dict] = []
    meta: dict = {"files": [], "notes": [], "ruleset": "", "files_scanned": 0}

    if scan:
        for d in scan.get("findings", []):
            findings.append(_norm_finding(d, "static"))
        for d in scan.get("conventions", []):
            conventions.append(_norm_finding(d, "static"))
        meta["files"] = scan.get("files", [])
        meta["notes"] = scan.get("notes", [])
        meta["files_scanned"] = scan.get("summary", {}).get("files_scanned", len(meta["files"]))

    if review:
        items = review.get("findings", []) if isinstance(review, dict) else review
        for d in items or []:
            if d.get("in_ruleset") is False or not (d.get("rule_code") or d.get("rule")):
                conventions.append(_norm_finding(d, "review"))
            else:
                findings.append(_norm_finding(d, "review"))
        if isinstance(review, dict):
            meta["ruleset"] = review.get("ruleset") or meta["ruleset"]
            meta["notes"] += review.get("notes", []) or []

    findings = _dedupe(findings)
    findings.sort(key=lambda f: (LEVEL_ORDER[f["level"]], f["file"], f["line"], f["rule_ref"]))
    conventions = _dedupe(conventions)
    conventions.sort(key=lambda f: (f["file"], f["line"]))
    return findings, conventions, meta


def _cell(text: str, limit: int = 60) -> str:
    t = (text or "").replace("\n", " ").replace("|", "\\|").strip()
    return t if len(t) <= limit else t[: limit - 1] + "…"


def stats_of(findings: Sequence[dict]) -> dict:
    by_level = {lv: 0 for lv in LEVELS}
    by_rule: Dict[str, int] = {}
    by_file: Dict[str, int] = {}
    for f in findings:
        by_level[f["level"]] = by_level.get(f["level"], 0) + 1
        key = f["rule_ref"] or f["rule_code"] or "(通用约定)"
        by_rule[key] = by_rule.get(key, 0) + 1
        by_file[f["file"]] = by_file.get(f["file"], 0) + 1
    return {"total": len(findings), "by_level": by_level, "by_rule": by_rule, "by_file": by_file}


def build_report(workspace: str, scan: Optional[dict], review: Optional[dict],
                 project: str = "", ruleset_dir: str = "", scan_time: str = "",
                 query: str = "") -> Tuple[str, dict]:
    findings, conventions, meta = collect(scan, review)
    stats = stats_of(findings)
    project = project or os.path.basename(os.path.normpath(workspace)) or "项目"
    ruleset_names = set()
    for f in findings:
        if f.get("trace"):
            ruleset_names.add(f["trace"].split(" 第")[0])
    if meta.get("ruleset"):
        ruleset_names = {meta["ruleset"]}
    files = meta.get("files", [])
    langs = sorted({f.get("lang", "") for f in files if f.get("lang")})

    L: List[str] = []
    L.append(f"# {project} 代码扫描报告")
    L.append("")
    L.append(f"- **扫描时间**：{scan_time}")
    L.append(f"- **工作区**：`{workspace}`")
    if query:
        L.append(f"- **扫描范围**：{query}")
    L.append(f"- **规则集**：{', '.join(sorted(ruleset_names)) or '（未加载）'}")
    L.append(f"- **扫描文件**：{len(files)} 个" + (f"（语言：{', '.join(langs)}）" if langs else ""))
    L.append(f"- **结论**：共检出 **{stats['total']}** 处规则违规"
             f"（致命 {stats['by_level']['致命']} / 严重 {stats['by_level']['严重']} / "
             f"一般 {stats['by_level']['一般']} / 提示 {stats['by_level']['提示']}）")
    L.append("")
    L.append("> 说明：本报告的规则均来自规则集文件实际内容；静态引擎无法可靠判定的规则由逐条人工审查补充，"
             "审查类条目附置信度，低置信度需结合上下文确认。")
    L.append("")

    if files:
        L.append("## 扫描文件清单")
        L.append("")
        L.append("| 文件 | 语言 | 行数 | 违规数 |")
        L.append("| --- | --- | --- | --- |")
        counts = stats["by_file"]
        for f in files:
            L.append(f"| `{f.get('path', '')}` | {f.get('lang', '')} | {f.get('lines', '')} | "
                     f"{counts.get(f.get('path', ''), 0)} |")
        L.append("")

    L.append("## 违规明细")
    L.append("")
    if not findings:
        L.append("未发现违反所选规则集的情况。")
        L.append("")
    for idx, f in enumerate(findings, start=1):
        title = f["rule_title"] or f["rule_ref"] or f["rule_code"]
        ref = f["rule_ref"] or f["rule_code"]
        # 规则标题常与编号同名（如 G.NAM.06 变量采用小驼峰命名 之外的情况），避免重复
        head = f"{ref} {title}" if title and title != ref and not title.startswith(ref) else ref
        L.append(f"### {idx}. [{f['level']}] {head}")
        loc = f"{f['file']}:{f['line']}" if f["line"] else f["file"]
        L.append("")
        L.append(f"- **文件/位置**：`{loc}`" + (f"（第 {f['column']} 列）" if f.get("column") else ""))
        L.append(f"- **问题**：{f['message']}")
        if f["snippet"]:
            lang_hint = os.path.splitext(f["file"])[1].lstrip(".") or ""
            L.append(f"- **代码**：")
            L.append("")
            L.append(f"  ```{lang_hint}")
            for ln in str(f["snippet"]).splitlines()[:6]:
                L.append(f"  {ln}")
            L.append("  ```")
        if f["suggestion"]:
            L.append(f"- **修改建议**：{f['suggestion']}")
        extra = []
        if f["cwe"]:
            extra.append(f"CWE {f['cwe']}")
        if f["engine"] == "review":
            extra.append(f"审查置信度 {f['confidence']}")
        if f.get("evidence"):
            extra.append(f"{f['evidence']}")
        if extra:
            L.append(f"- **依据**：{'；'.join(extra)}")
        if f.get("trace"):
            L.append(f"- **规则溯源**：{f['trace']}")
        L.append("")

    if stats["by_rule"]:
        L.append("## 规则命中统计")
        L.append("")
        L.append("| 规则 | 命中次数 |")
        L.append("| --- | --- |")
        for k, v in sorted(stats["by_rule"].items(), key=lambda kv: (-kv[1], kv[0])):
            L.append(f"| {k} | {v} |")
        L.append("")

    if conventions:
        L.append("## 其他发现（非规则集条目 / 待人工确认）")
        L.append("")
        L.append("以下内容不是所选规则集的条目，或无法由规则给出确定性结论，仅供参考：")
        L.append("")
        for f in conventions:
            loc = f"{f['file']}:{f['line']}" if f["line"] else f["file"]
            label = f["rule_ref"] or f["rule_title"] or "通用约定"
            L.append(f"- `{loc}` {label}：{f['message']}")
            if f["suggestion"]:
                L.append(f"  - 建议：{f['suggestion']}")
        L.append("")

    notes = [n for n in meta.get("notes", []) if n]
    if notes:
        L.append("## 扫描说明与限制")
        L.append("")
        for n in notes:
            L.append(f"- {n}")
        L.append("- 静态引擎覆盖尺寸/命名/敏感词/地址/格式类可机械判定的规则，其余规则依赖审查类判断，"
                 "复杂语义规则（并发、序列化、加密等）只能由人工审查给出，可能存在遗漏。")
        L.append("")

    L.append("## 整改优先级")
    L.append("")
    if stats["by_level"]["致命"] or stats["by_level"]["严重"]:
        L.append(f"1. **立即修复**：致命 {stats['by_level']['致命']} / 严重 {stats['by_level']['严重']} 项，"
                 "属门禁级红线，须在合入前排清。")
    else:
        L.append("1. **立即修复**：无致命/严重违规。")
    L.append(f"2. **本迭代修复**：一般 {stats['by_level']['一般']} 项。")
    L.append(f"3. **后续规划**：提示 {stats['by_level']['提示']} 项，可在重构或代码评审中逐步整改。")
    L.append("")
    L.append("---")
    L.append("")
    L.append(f"报告由 codecheck 技能生成（规则集目录：`{ruleset_dir or '默认'}`）。")
    L.append("")
    return "\n".join(L), stats
