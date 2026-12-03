#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""codecheck 统一命令行入口。

三个子命令对应 SKILL.md 的三步流程：

  plan     扫描前准备：定位规则集、列出待扫文件、导出需模型逐条审查的规则清单
  check    执行确定性静态扫描，输出 JSON 结果（可合并模型审查结果）
  report   合并静态结果 + 人工审查结果，生成 Markdown 扫描报告

用法示例（任意 Python 3.8+，与具体 AI 工具无关）：
  python codecheck.py plan  --workspace . --paths src
  python codecheck.py check --workspace . --paths src --output scan.json
  python codecheck.py report --workspace . --scan scan.json --review review.json \
         --project MyApp --output MyApp_代码扫描报告_20261127.md
"""

from __future__ import annotations

import datetime
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import checks  # noqa: E402
import report as report_mod  # noqa: E402
import report_xlsx  # noqa: E402
from ruleset import (  # noqa: E402
    RulesetIndex, RulesetError, _ensure_utf8_stdio, default_ruleset_dir,
    load_words, search_rules,
)

LEVELS = ("致命", "严重", "一般", "提示")


def _now() -> datetime.datetime:
    tz = datetime.timezone(datetime.timedelta(hours=8))
    return datetime.datetime.now(tz)


def _load_json(path: str) -> dict:
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def _write_json(path: str, payload) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


# ---------------------------------------------------------------- plan

def cmd_plan(args) -> int:
    workspace = os.path.abspath(args.workspace)
    index = RulesetIndex(args.ruleset_dir)
    try:
        files = checks.collect_files(args.paths, workspace,
                                     include=args.include, exclude=args.exclude)
    except FileNotFoundError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2

    langs = sorted({f.lang for f in files})
    plan = {
        "workspace": workspace,
        "ruleset_dir": args.ruleset_dir,
        "generated_at": _now().isoformat(timespec="seconds"),
        "ruleset_summary": index.summary(),
        "languages": langs,
        "files": [{"path": f.path, "lang": f.lang, "lines": len(f.lines)} for f in files],
        "missing_rulesets": [],
        "review_rules": [],
    }

    for lang in langs:
        try:
            rules = index.load(lang)
        except RulesetError as exc:
            plan["missing_rulesets"].append(str(exc))
            continue
        substantive = [r for r in rules if not r.is_sensitive_word]
        words = [w for r in rules if r.is_sensitive_word for w in r.keywords]
        plan["review_rules"].append({
            "language": lang,
            "ruleset": rules[0].source if rules else "",
            "total_rules": len(rules),
            "substantive_rules": len(substantive),
            "sensitive_words": len(words),
            "rules": [dict(r.to_dict(include_samples=not args.no_samples)) for r in substantive],
        })

    if args.output:
        _write_json(args.output, plan)
        print(f"已写出扫描计划 -> {args.output}")
        print(f"语言：{', '.join(langs) or '无'}；待扫文件：{len(files)}；"
              f"需人工审查的实质规则：{sum(x['substantive_rules'] for x in plan['review_rules'])}")
    else:
        print(json.dumps({
            "languages": langs,
            "files": len(files),
            "missing_rulesets": plan["missing_rulesets"],
            "review_rules": [{k: v for k, v in x.items() if k != "rules"}
                             for x in plan["review_rules"]],
        }, ensure_ascii=False, indent=2))
    for msg in plan["missing_rulesets"]:
        print(f"[提示] {msg}", file=sys.stderr)
    return 0


# ---------------------------------------------------------------- check

def cmd_check(args) -> int:
    workspace = os.path.abspath(args.workspace)
    try:
        files = checks.collect_files(args.paths, workspace,
                                     include=args.include, exclude=args.exclude)
    except FileNotFoundError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    if not files:
        print("[提示] 没有找到可扫描的源文件（检查扩展名或用 --include 指定）", file=sys.stderr)
    index = RulesetIndex(args.ruleset_dir)
    findings, notes = checks.run_checks(files, index, args.paths, workspace,
                                        only=args.only, skip=args.skip,
                                        allow_convention=args.convention)
    ruleset_findings = [f for f in findings if f.in_ruleset]
    conventions = [f for f in findings if not f.in_ruleset]
    payload = {
        "generated_at": _now().isoformat(timespec="seconds"),
        "workspace": workspace,
        "ruleset_dir": args.ruleset_dir,
        "summary": checks.summarize(ruleset_findings, files),
        "convention_summary": {"total": len(conventions)},
        "files": [{"path": f.path, "lang": f.lang, "lines": len(f.lines)} for f in files],
        "findings": [f.to_dict() for f in ruleset_findings],
        "conventions": [f.to_dict() for f in conventions],
        "notes": notes,
    }
    if args.output:
        _write_json(args.output, payload)
        s = payload["summary"]
        print(f"静态扫描完成：{len(files)} 个文件，检出 {s['total']} 处规则违规 "
              f"(致命 {s['by_level'].get('致命', 0)} / 严重 {s['by_level'].get('严重', 0)} / "
              f"一般 {s['by_level'].get('一般', 0)} / 提示 {s['by_level'].get('提示', 0)})")
        if conventions:
            print(f"另有 {len(conventions)} 条语言通用约定提示（非规则集条目，未计入）")
        print(f"结果 -> {args.output}")
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    for n in notes:
        print(f"[提示] {n}", file=sys.stderr)
    return 0


# ---------------------------------------------------------------- report

def cmd_report(args) -> int:
    workspace = os.path.abspath(args.workspace)
    scan = _load_json(args.scan) if args.scan else None
    review = _load_json(args.review) if args.review else None
    if scan is None and review is None:
        print("[错误] 至少需要 --scan 或 --review 之一", file=sys.stderr)
        return 2

    fmt = (args.format or "xlsx").lower()
    if fmt not in ("xlsx", "md"):
        print(f"[错误] 不支持的格式：{fmt}（可选 xlsx / md）", file=sys.stderr)
        return 2

    if fmt == "xlsx":
        out, stats, note = report_xlsx.build_xlsx(
            workspace=workspace, scan=scan, review=review,
            project=args.project, output=args.output,
            allow_install=not getattr(args, "no_install", False),
        )
        print(f"报告已生成 -> {out}")
        if note:
            print(f"[提示] {note}", file=sys.stderr)
        print(f"违规合计 {stats['total']} 处 (致命 {stats['by_level'].get('致命', 0)} / "
              f"严重 {stats['by_level'].get('严重', 0)} / 一般 {stats['by_level'].get('一般', 0)} / "
              f"提示 {stats['by_level'].get('提示', 0)})"
              + (f"；另有语言通用约定 {stats['conventions']} 条" if stats.get("conventions") else ""))
        return 0

    md, stats = report_mod.build_report(
        workspace=workspace,
        scan=scan,
        review=review,
        project=args.project,
        ruleset_dir=args.ruleset_dir,
        scan_time=args.time or _now().strftime("%Y-%m-%d %H:%M:%S"),
        query=args.query or "",
    )
    if args.output:
        parent = os.path.dirname(os.path.abspath(args.output))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(md)
        print(f"报告已生成 -> {args.output}")
        print(f"违规合计 {stats['total']} 处 (致命 {stats['by_level'].get('致命', 0)} / "
              f"严重 {stats['by_level'].get('严重', 0)} / 一般 {stats['by_level'].get('一般', 0)} / "
              f"提示 {stats['by_level'].get('提示', 0)})")
    else:
        print(md)
    return 0


# ---------------------------------------------------------------- merge

def cmd_merge(args) -> int:
    """把模型逐条审查结果合并进静态扫描结果，形成统一 review.json。"""
    review = _load_json(args.review) if args.review else []
    scan = _load_json(args.scan) if args.scan else None
    if isinstance(review, dict):
        review = review.get("findings", [])
    merged = list(review)
    if scan:
        merged += scan.get("findings", [])
    payload = {"generated_at": _now().isoformat(timespec="seconds"),
               "source": {"scan": bool(scan), "review": bool(args.review)},
               "findings": merged}
    _write_json(args.output, payload)
    print(f"已合并 {len(merged)} 条 -> {args.output}")
    return 0


# ---------------------------------------------------------------- rules

def cmd_rules(args) -> int:
    index = RulesetIndex(args.ruleset_dir)
    if args.summary:
        text = json.dumps(index.summary(), ensure_ascii=False, indent=2)
        if args.output:
            with open(args.output, "w", encoding="utf-8") as fh:
                fh.write(text + "\n")
            print(f"已写出 -> {args.output}")
        else:
            print(text)
        return 0
    try:
        rules = index.load(args.lang)
    except RulesetError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    if args.query:
        rules = search_rules(rules, args.query, limit=args.limit)
    elif args.kind == "substantive":
        rules = [r for r in rules if not r.is_sensitive_word][:args.limit or None]
    elif args.kind == "sensitive":
        rules = [r for r in rules if r.is_sensitive_word][:args.limit or None]
    elif args.limit:
        rules = rules[:args.limit]
    text = json.dumps([r.to_dict(include_samples=args.with_samples) for r in rules],
                      ensure_ascii=False, indent=2)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
        print(f"已写出 {len(rules)} 条规则 -> {args.output}")
    else:
        print(text)
    return 0


def cmd_words(args) -> int:
    index = RulesetIndex(args.ruleset_dir)
    try:
        rules = index.load(args.lang)
    except RulesetError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    words = load_words(rules)
    if args.output:
        _write_json(args.output, words)
        print(f"已写出 {len(words)} 条敏感词 -> {args.output}")
    else:
        print(json.dumps(words, ensure_ascii=False, indent=2))
    return 0


# ---------------------------------------------------------------- main

def build_parser():
    import argparse

    ap = argparse.ArgumentParser(prog="codecheck", description="按门禁规则集扫描代码")
    ap.add_argument("--ruleset-dir", default=default_ruleset_dir(),
                    help="规则集目录（默认：<skill>/规则集）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add_common(p):
        p.add_argument("--workspace", default=os.getcwd(), help="工作区根目录")
        p.add_argument("--include", nargs="*", default=[], help="只扫描匹配的文件（glob）")
        p.add_argument("--exclude", nargs="*", default=[], help="排除匹配的文件（glob）")

    p_plan = sub.add_parser("plan", help="扫描前准备：规则集与文件清单、待审查规则")
    add_common(p_plan)
    p_plan.add_argument("--paths", nargs="+", required=True)
    p_plan.add_argument("--output", default="")
    p_plan.add_argument("--no-samples", action="store_true", help="不输出示例代码（输出更小）")
    p_plan.set_defaults(func=cmd_plan)

    p_check = sub.add_parser("check", help="执行确定性静态扫描")
    add_common(p_check)
    p_check.add_argument("--paths", nargs="+", required=True)
    p_check.add_argument("--output", default="")
    p_check.add_argument("--only", nargs="*", default=[], help="只跑这些规则编号前缀")
    p_check.add_argument("--skip", nargs="*", default=[], help="跳过这些规则编号前缀")
    p_check.add_argument("--convention", action="store_true",
                         help="附带规则集未覆盖的语言通用命名约定提示")
    p_check.set_defaults(func=cmd_check)

    p_rep = sub.add_parser("report", help="合并静态结果与人工审查结果，生成报告（xlsx/md）")
    p_rep.add_argument("--workspace", default=os.getcwd())
    p_rep.add_argument("--scan", default="", help="check 输出的 JSON")
    p_rep.add_argument("--review", default="", help="模型审查结果 JSON")
    p_rep.add_argument("--format", default="xlsx", choices=["xlsx", "md"],
                       help="报告格式，默认 xlsx（按模板的 8 列结构）")
    p_rep.add_argument("--project", default="", help="项目名")
    p_rep.add_argument("--query", default="", help="扫描范围描述（仅 md 用，如 用户指定目录 src/）")
    p_rep.add_argument("--time", default="", help="扫描时间（仅 md 用，默认当前时间）")
    p_rep.add_argument("--output", default="", help="输出路径；xlsx 省略时自动命名")
    p_rep.add_argument("--no-install", action="store_true",
                       help="缺 openpyxl 时不要尝试自动安装，直接降级为 CSV")
    p_rep.set_defaults(func=cmd_report)

    p_merge = sub.add_parser("merge", help="合并 scan.json 与 review.json")
    p_merge.add_argument("--scan", default="")
    p_merge.add_argument("--review", default="")
    p_merge.add_argument("--output", required=True)
    p_merge.set_defaults(func=cmd_merge)

    p_rules = sub.add_parser("rules", help="查询规则集内容")
    p_rules.add_argument("--summary", action="store_true")
    p_rules.add_argument("--lang", default="")
    p_rules.add_argument("--kind", choices=["all", "substantive", "sensitive"], default="all")
    p_rules.add_argument("--query", default="")
    p_rules.add_argument("--limit", type=int, default=0)
    p_rules.add_argument("--with-samples", action="store_true")
    p_rules.add_argument("--output", default="")
    p_rules.set_defaults(func=cmd_rules)

    p_words = sub.add_parser("words", help="导出某语言的敏感词表")
    p_words.add_argument("--lang", required=True)
    p_words.add_argument("--output", default="")
    p_words.set_defaults(func=cmd_words)

    return ap


def main(argv=None) -> int:
    _ensure_utf8_stdio()
    args = build_parser().parse_args(argv)
    if getattr(args, "cmd", "") == "rules" and not args.summary and not args.lang:
        print("[错误] --summary 或 --lang 至少提供一个", file=sys.stderr)
        return 2
    try:
        return args.func(args)
    except RulesetError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
