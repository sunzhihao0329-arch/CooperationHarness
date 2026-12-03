#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""确定性静态检查引擎。

只实现「能可靠机械化判定」的规则子集，其余规则交给模型逐条语义审查
（见 SKILL.md 的混合流程）。所有阈值均来自规则集「选项」列，规则内置默认值
仅在该规则未配置阈值时兜底，并在结果中标注 source 字段说明来源。

输出统一为 Finding 列表：
  {rule_code, rule_id, level, file, line, column, message, snippet, suggestion, cwe,
   engine: "static", evidence}
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass, field, asdict
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple

from ruleset import (  # noqa: E402
    BINARY_EXTS, LEVEL_ORDER, Rule, RulesetIndex, RulesetError, default_ruleset_dir,
    lang_for_ext, load_words,
)

MAX_FILE_BYTES = 2 * 1024 * 1024


@dataclass
class Finding:
    rule_code: str          # 规则编号（可能重号）
    rule_id: str
    level: str
    file: str
    line: int
    column: int
    message: str
    snippet: str = ""
    suggestion: str = ""
    cwe: str = ""
    engine: str = "static"      # static / review
    evidence: str = ""
    rule_ref: str = ""          # 唯一规则引用（无重号时 == rule_code）
    trace: str = ""             # 规则集文件名 + xlsx 行号
    in_ruleset: bool = True     # False 表示通用语言约定（非规则集条目）

    @property
    def level_rank(self) -> int:
        return LEVEL_ORDER.get(self.level, 2)

    def key(self) -> Tuple:
        return (self.rule_ref or self.rule_code, self.file, self.line, self.message)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["level_rank"] = self.level_rank
        d["report_ref"] = self.rule_ref or self.rule_code
        return d


def finding_from_rule(rule: Rule, sf, line: int, column: int, message: str,
                      snippet: str = "", evidence: str = "") -> Finding:
    """统一构造规则违规。sf 可为 SourceFile 或文件路径字符串。"""
    path = sf.path if hasattr(sf, "path") else str(sf).replace("\\", "/")
    return Finding(
        rule_code=rule.code, rule_id=rule.rule_id, level=rule.level,
        file=path, line=line, column=column, message=message,
        snippet=snippet,
        suggestion=rule.suggestion or rule.title,
        cwe=rule.cwe,
        evidence=evidence,
        rule_ref=rule.ref,
        trace=rule.trace,
        in_ruleset=True,
    )


@dataclass
class SourceFile:
    path: str            # 相对路径（报告用）
    abspath: str
    lang: str
    text: str
    lines: List[str]
    ext: str

    @property
    def name(self) -> str:
        return os.path.basename(self.path)


def read_text(path: str) -> Optional[str]:
    try:
        with open(path, "rb") as fh:
            raw = fh.read(MAX_FILE_BYTES + 1)
    except OSError:
        return None
    if len(raw) > MAX_FILE_BYTES:
        raw = raw[:MAX_FILE_BYTES]
    for enc in ("utf-8-sig", "utf-8", "gb18030", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return None


def looks_binary(path: str) -> bool:
    if os.path.splitext(path)[1].lower() in BINARY_EXTS:
        return True
    try:
        with open(path, "rb") as fh:
            chunk = fh.read(4096)
    except OSError:
        return True
    if b"\x00" in chunk:
        return True
    try:
        chunk.decode("utf-8")
    except UnicodeDecodeError:
        # 非 UTF-8 也可能是 GBK 源码，交给 read_text 判定
        return False
    return False


def collect_files(paths: Sequence[str], workspace: str, include: Sequence[str] = (),
                  exclude: Sequence[str] = ()) -> List[SourceFile]:
    """展开路径（文件/目录）为可扫描源码列表。"""
    import fnmatch

    skip_dirs = {".git", ".svn", ".hg", "node_modules", "build", "out", "dist",
                 "__pycache__", ".idea", ".vscode", "oh_modules", ".gradle", "target",
                 ".dart_tool", "Pods", "vendor"}

    def match_any(rel: str, pats: Sequence[str]) -> bool:
        rel_p = rel.replace(os.sep, "/")
        return any(fnmatch.fnmatch(rel_p, p) or fnmatch.fnmatch(os.path.basename(rel_p), p)
                   for p in pats)

    candidates: List[str] = []
    for p in paths:
        ap = p if os.path.isabs(p) else os.path.join(workspace, p)
        ap = os.path.abspath(ap)
        if os.path.isfile(ap):
            candidates.append(ap)
        elif os.path.isdir(ap):
            for root, dirs, files in os.walk(ap):
                dirs[:] = [d for d in dirs if d not in skip_dirs and not d.startswith(".")]
                for f in files:
                    candidates.append(os.path.join(root, f))
        else:
            raise FileNotFoundError(f"路径不存在：{p}")

    result: List[SourceFile] = []
    for ap in sorted(set(candidates)):
        rel = os.path.relpath(ap, workspace)
        if include and not match_any(rel, include):
            continue
        if exclude and match_any(rel, exclude):
            continue
        lang = lang_for_ext(os.path.splitext(ap)[1])
        if not lang:
            continue
        if looks_binary(ap):
            continue
        text = read_text(ap)
        if text is None:
            continue
        if lang == "JSON":
            # JSON 规则是 XTS 专用门禁，只扫 Test.json / build-profile.json5 之类
            base = os.path.basename(ap).lower()
            if "json" not in base:
                continue
        result.append(SourceFile(
            path=rel.replace(os.sep, "/"),
            abspath=ap,
            lang=lang,
            text=text,
            lines=text.splitlines(),
            ext=os.path.splitext(ap)[1].lower(),
        ))
    return result


# --------------------------------------------------------------------------
# 规则定位：把代码语言映射到本引擎擅长的规则
# --------------------------------------------------------------------------

class RuleTable:
    """按规则编号查询规则；同一语言内可能同名多条（不同场景），保留全部。"""

    def __init__(self, rules: Sequence[Rule]):
        self.rules = list(rules)
        self.by_code: Dict[str, List[Rule]] = {}
        for r in self.rules:
            self.by_code.setdefault(r.code, []).append(r)

    def get(self, *codes: str) -> List[Rule]:
        out: List[Rule] = []
        for c in codes:
            out.extend(self.by_code.get(c, []))
        return out

    def by_title(self, *keywords: str, exclude: Sequence[str] = ()) -> Optional[Rule]:
        """按标题关键字查找规则（优先级高于编号）。

        规则编号在不同语言中不一致（例如「禁止代码中包含公网地址」在 Java 是
        G.OTH.04，在 TS/JS/C++/ArkTS 是 G.OTH.05），因此规则定位一律优先按标题语义，
        编号只作为兜底，避免换语言就静默失效。
        """
        for r in self.rules:
            if r.is_sensitive_word:
                continue
            t = r.title
            if all(k in t for k in keywords) and not any(e in t for e in exclude):
                return r
        return None

    def first(self, *codes: str) -> Optional[Rule]:
        got = self.get(*codes)
        return got[0] if got else None

    def by_title_prefix(self, *prefixes: str) -> List[Rule]:
        out = []
        for r in self.rules:
            if r.is_sensitive_word:
                continue
            if any(r.title.startswith(p) for p in prefixes):
                out.append(r)
        return out

    def size_rule(self, keyword: str) -> Optional[Rule]:
        for r in self.rules:
            if r.is_sensitive_word:
                continue
            if r.title.startswith(keyword) and r.size_threshold:
                return r
        return None

    def naming_rule(self, kind: str) -> Optional[Rule]:
        """按标题语义查找命名规则（规则编号在不同语言中含义不同，不能按编号硬编码）。

        kind: variable / method / class / constant / package
        """
        want = {
            "variable": ("变量", "lowerCamelCase", "小驼峰"),
            "method": ("方法名", "函数应", "方法名、参数名", "lowerCamelCase"),
            "class": ("类名", "类、枚举", "构造器函数、类", "UpperCamelCase", "大驼峰"),
            "constant": ("常量名",),
            "package": ("包名",),
        }.get(kind, ())
        for r in self.rules:
            if r.is_sensitive_word:
                continue
            t = r.title
            if kind == "variable":
                # 明确排除「方法名采用小驼峰」这类方法规则
                if t.startswith(("方法名", "函数应", "类名")) or "方法名" in t[:6]:
                    continue
                if ("变量" in t and ("小驼峰" in t or "lowerCamelCase" in t)) or \
                        t.startswith("使用统一的命名风格"):
                    return r
            elif kind == "method":
                if ("方法名" in t or t.startswith("函数应") or "方法名、参数名" in t) and \
                        ("小驼峰" in t or "lowerCamelCase" in t):
                    return r
            elif kind == "class":
                if ("类、枚举" in t or "类名、枚举名" in t or t.startswith("构造器函数、类")) and \
                        ("大驼峰" in t or "UpperCamelCase" in t):
                    return r
            elif kind == "constant":
                if t.startswith("常量名") and "大写" in t:
                    return r
            elif kind == "package":
                if t.startswith("包名") and "小写" in t:
                    return r
        return None


# --------------------------------------------------------------------------
# 通用工具
# --------------------------------------------------------------------------

def strip_comments_for_metrics(line: str, lang: str, in_block: List[bool]) -> str:
    """粗略去注释（度量行数/行宽时用），in_block 为可变状态 [bool]。"""
    s = line
    if in_block[0]:
        end = s.find("*/")
        if end < 0:
            return ""
        s = s[end + 2:]
        in_block[0] = False
    if lang in ("C++", "JAVA", "JAVASCRIPT", "TYPESCRIPT", "ARKTS", "CANGJIE", "JSON"):
        while "/*" in s:
            start = s.find("/*")
            end = s.find("*/", start + 2)
            if end < 0:
                s = s[:start]
                in_block[0] = True
                break
            s = s[:start] + " " * (end + 2 - start) + s[end + 2:]
        if lang in ("C++", "JAVA", "JAVASCRIPT", "TYPESCRIPT", "ARKTS", "CANGJIE"):
            if "//" in s:
                # 未考虑字符串内的 //，度量场景下可接受
                idx = s.find("//")
                s = s[:idx]
    elif lang == "PYTHON":
        if "#" in s:
            s = s[: s.find("#")]
    return s


CODE_KEYWORDS = {
    "C++": {"if", "for", "while", "switch", "catch"},
    "JAVA": {"if", "for", "while", "switch", "catch"},
    "JAVASCRIPT": {"if", "for", "while", "switch", "catch"},
    "TYPESCRIPT": {"if", "for", "while", "switch", "catch"},
    "ARKTS": {"if", "for", "while", "switch", "catch"},
    "CANGJIE": {"if", "for", "while", "switch", "catch"},
    "PYTHON": {"if", "for", "while", "except", "with", "elif", "else", "try", "def", "class"},
}


# --------------------------------------------------------------------------
# 各规则实现
# --------------------------------------------------------------------------

def check_line_width(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    out = []
    for i, line in enumerate(sf.lines, start=1):
        n = len(line.rstrip("\r"))
        if n > limit:
            out.append(finding_from_rule(
                rule, sf.path, i, limit + 1, f"行宽 {n} 字符，超过阈值 {limit}",
                snippet=line.strip()[:200], evidence=f"len={n} > {limit}",
            ))
    return out


def check_file_size(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    n = len(sf.lines)
    if n <= limit:
        return []
    return [finding_from_rule(
    rule, sf.path, 1, 1, f"源文件共 {n} 行，超过阈值 {limit} 行",
    snippet="", evidence=f"lines={n} > {limit}",
)]


def _brace_blocks(lines: List[str], lang: str) -> List[Tuple[int, int]]:
    """返回代码块 (start_line, end_line) 列表（基于大括号配对；Python 走缩进）。"""
    blocks = []
    stack: List[int] = []
    in_block = [False]
    for idx, raw in enumerate(lines, start=1):
        s = strip_comments_for_metrics(raw, lang, in_block)
        opens = s.count("{")
        closes = s.count("}")
        for _ in range(opens):
            stack.append(idx)
        for _ in range(closes):
            if stack:
                blocks.append((stack.pop(), idx))
    return blocks


def _python_function_blocks(lines: List[str]) -> List[Tuple[int, int, int]]:
    """返回 (def行号, 结束行号, 缩进) 列表。"""
    funcs = []
    i = 0
    while i < len(lines):
        m = re.match(r"^(\s*)(?:async\s+)?def\s+\w+", lines[i])
        if not m:
            i += 1
            continue
        indent = len(m.group(1))
        start = i + 1
        j = i + 1
        end = start
        while j < len(lines):
            ln = lines[j]
            if not ln.strip():
                j += 1
                continue
            cur = len(ln) - len(ln.lstrip())
            if cur <= indent:
                break
            end = j + 1
            j += 1
        funcs.append((start, end, indent))
        i = max(j, i + 1)
    return funcs


def _count_metrics(sf: SourceFile, start: int, end: int) -> Dict[str, int]:
    """统计代码块行数 / 嵌套深度 / 圈复杂度近似值（排除空行和纯注释行）。"""
    in_block = [False]
    code_lines = 0
    depth = 0
    max_depth = 0
    complexity = 1
    kw = CODE_KEYWORDS.get(sf.lang, set())
    for i in range(start - 1, min(end, len(sf.lines))):
        raw = sf.lines[i]
        s = strip_comments_for_metrics(raw, sf.lang, in_block)
        if not s.strip():
            continue
        code_lines += 1
        for tok in re.findall(r"\b[A-Za-z_]\w*\b", s):
            if tok in kw:
                complexity += 1
        depth += s.count("{") - s.count("}")
        if depth < 0:
            depth = 0
        max_depth = max(max_depth, depth)
    return {"lines": code_lines, "depth": max_depth, "complexity": complexity}


def check_function_size(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    out = []
    if sf.lang == "PYTHON":
        blocks = [(s, e) for s, e, _ in _python_function_blocks(sf.lines)]
        kind = "函数"
    else:
        blocks = [(s, e) for s, e in _brace_blocks(sf.lines, sf.lang) if e > s]
        kind = "代码块"
    for s, e in blocks:
        m = _count_metrics(sf, s, e)
        if m["lines"] > limit:
            out.append(finding_from_rule(
                rule, sf.path, s, 1, f"{kind}（第 {s}-{e} 行）有效代码 {m['lines']} 行，超过阈值 {limit}",
                snippet=sf.lines[s - 1].strip()[:120], evidence=f"lines={m['lines']} > {limit}",
            ))
    return out


def check_nesting_depth(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    out = []
    if sf.lang == "PYTHON":
        for s, e, indent in _python_function_blocks(sf.lines):
            # 以 def 缩进为基准，按缩进层级近似嵌套深度
            maxd = 0
            for i in range(s, min(e, len(sf.lines))):
                ln = sf.lines[i]
                if not ln.strip() or ln.lstrip().startswith("#"):
                    continue
                cur = len(ln) - len(ln.lstrip())
                maxd = max(maxd, (cur - indent) // 4 if cur > indent else 0)
            if maxd > limit:
                out.append(finding_from_rule(
                    rule, sf.path, s, 1, f"函数（第 {s}-{e} 行）缩进嵌套深度约 {maxd} 层，超过阈值 {limit}",
                    snippet=sf.lines[s - 1].strip()[:120], evidence=f"depth={maxd} > {limit}",
                ))
        return out
    for s, e in _brace_blocks(sf.lines, sf.lang):
        m = _count_metrics(sf, s, e)
        if m["depth"] > limit:
            out.append(finding_from_rule(
                rule, sf.path, s, 1, f"代码块（第 {s}-{e} 行）最大嵌套深度 {m['depth']}，超过阈值 {limit}",
                snippet=sf.lines[s - 1].strip()[:120], evidence=f"depth={m['depth']} > {limit}",
            ))
    return out


def check_complexity(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    out = []
    if sf.lang == "PYTHON":
        blocks = [(s, e) for s, e, _ in _python_function_blocks(sf.lines)]
    else:
        blocks = [(s, e) for s, e in _brace_blocks(sf.lines, sf.lang) if e > s]
    for s, e in blocks:
        m = _count_metrics(sf, s, e)
        if m["complexity"] > limit:
            out.append(finding_from_rule(
                rule, sf.path, s, 1, f"圈复杂度近似值 {m['complexity']}，超过阈值 {limit}",
                snippet=sf.lines[s - 1].strip()[:120], evidence=f"complexity≈{m['complexity']} > {limit}",
            ))
    return out


METHOD_RE = {
    "JAVA": re.compile(r"^\s*(?:@\w+\s+)*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[^>]+>\s*)?[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;{]*\)\s*(?:throws\s+[\w.,\s]+)?\{"),
    "TYPESCRIPT": re.compile(r"^\s*(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*(\w+)\s*\([^;]*\)\s*(?::\s*[\w<>\[\]|,.\s]+)?\{\s*$"),
    "JAVASCRIPT": re.compile(r"^\s*(?:(?:async|static|get|set)\s+)*(\w+)\s*\([^;]*\)\s*\{\s*$"),
}
CTRL_WORDS = {"if", "for", "while", "switch", "catch", "else", "try", "do", "return", "new",
              "typeof", "delete", "await", "function", "super", "this", "constructor"}


def _js_ts_method_blocks(sf: SourceFile) -> List[Tuple[int, int, str, int]]:
    """返回 (起始行, 结束行, 方法名, 参数个数)。"""
    regex = METHOD_RE.get(sf.lang)
    if not regex:
        return []
    funcs: List[Tuple[int, int, str, int]] = []
    in_block = [False]
    for idx, line in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(line, sf.lang, in_block)
        m = regex.match(s)
        if not m:
            continue
        name = m.group(1)
        if name in CTRL_WORDS:
            continue
        params = s[s.find("(") + 1: s.rfind(")")] if "(" in s else ""
        pcount = 0 if not params.strip() else len([p for p in params.split(",") if p.strip()])
        # 找到配对的大括号结束行
        depth = 0
        end = idx
        started = False
        for j in range(idx - 1, len(sf.lines)):
            t = strip_comments_for_metrics(sf.lines[j], sf.lang, in_block)
            depth += t.count("{") - t.count("}")
            if "{" in t:
                started = True
            if started and depth <= 0:
                end = j + 1
                break
        funcs.append((idx, end, name, pcount))
    return funcs


def _java_method_blocks(sf: SourceFile) -> List[Tuple[int, int, str, int]]:
    funcs: List[Tuple[int, int, str, int]] = []
    in_block = [False]
    depth_at_line: List[int] = []
    depth = 0
    for line in sf.lines:
        s = strip_comments_for_metrics(line, sf.lang, in_block)
        depth_at_line.append(depth)
        depth += s.count("{") - s.count("}")
    regex = METHOD_RE["JAVA"]
    for idx, line in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(line, sf.lang, in_block)
        m = regex.match(s)
        if not m or depth_at_line[idx - 1] != 1:
            continue
        name = m.group(1)
        if name in CTRL_WORDS or name in ("class", "interface", "enum"):
            continue
        params = s[s.find("(") + 1: s.rfind(")")]
        pcount = 0 if not params.strip() else len([p for p in params.split(",") if p.strip()])
        end = idx
        d = 0
        started = False
        for j in range(idx - 1, len(sf.lines)):
            t = strip_comments_for_metrics(sf.lines[j], sf.lang, in_block)
            d += t.count("{") - t.count("}")
            if "{" in t:
                started = True
            if started and d <= 0:
                end = j + 1
                break
        funcs.append((idx, end, name, pcount))
    return funcs


def check_method_length(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    out = []
    if sf.lang == "JAVA":
        blocks = _java_method_blocks(sf)
    elif sf.lang in ("JAVASCRIPT", "TYPESCRIPT", "ARKTS"):
        blocks = _js_ts_method_blocks(sf)
    else:
        return out
    for s, e, name, _ in blocks:
        m = _count_metrics(sf, s, e)
        if m["lines"] > limit:
            out.append(finding_from_rule(
                rule, sf.path, s, 1, f"方法 {name}（第 {s}-{e} 行）{m['lines']} 行，超过阈值 {limit}",
                snippet=sf.lines[s - 1].strip()[:120], evidence=f"lines={m['lines']} > {limit}",
            ))
    return out


def check_param_count(sf: SourceFile, rule: Rule, limit: int) -> List[Finding]:
    out = []
    if sf.lang == "JAVA":
        blocks = _java_method_blocks(sf)
    elif sf.lang in ("JAVASCRIPT", "TYPESCRIPT", "ARKTS"):
        blocks = _js_ts_method_blocks(sf)
    else:
        blocks = []
    for s, e, name, pcount in blocks:
        if pcount > limit:
            out.append(finding_from_rule(
                rule, sf.path, s, 1, f"方法 {name} 参数个数 {pcount}，超过阈值 {limit}",
                snippet=sf.lines[s - 1].strip()[:120], evidence=f"params={pcount} > {limit}",
            ))
    return out


IDENT_WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]*")

# 声明提取：key = (语言族, 类别) -> [(regex, 分组名)]
_GROUP_JS = ("JAVASCRIPT", "TYPESCRIPT", "ARKTS")
DECL_PATTERNS = {
    ("JAVA", "variable"): [
        re.compile(r"^\s*(?:(?:public|private|protected|static|final|volatile|transient)\s+)*"
                   r"(?:(?:final)\s+)*(?:List|Map|Set|Optional)?[<\w\[\],.?\s]*?\s+([a-z_$][\w$]*)\s*(?:=|;)"),
    ],
    ("JAVA", "method"): [
        re.compile(r"^\s*(?:@\w+\s+)*(?:(?:public|private|protected|static|final|abstract|"
                   r"synchronized|native|default|strictfp)\s+)+(?:<[^>]+>\s*)?[\w<>\[\],.?\s]+?\s+"
                   r"([A-Za-z_$][\w$]*)\s*\([^;{]*\)\s*(?:throws\s+[\w.,\s]+)?\{?$"),
    ],
    ("JAVA", "class"): [
        re.compile(r"^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*(class|interface|enum)\s+([\w$]+)"),
    ],
    ("JAVA", "constant"): [
        re.compile(r"^\s*(?:public|private|protected)?\s*static\s+final\s+[\w<>\[\],.?\s]+?\s+([A-Za-z_$][\w$]*)\s*="),
    ],
    ("JS", "variable"): [
        re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)"),
        re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s*[\{\[]\s*([A-Za-z_$][\w$]*)"),
    ],
    ("JS", "method"): [
        re.compile(r"^\s*(?:(?:public|private|protected|static|async|readonly|override)\s+)*"
                   r"(?:function\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::\s*[\w<>\[\]|,.\s]+)?\{\s*$"),
        re.compile(r"^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)"),
    ],
    ("JS", "class"): [
        re.compile(r"^\s*(?:export\s+)?(?:abstract\s+)?(class|interface|enum|type)\s+([A-Za-z_$][\w$]*)"),
    ],
    ("PYTHON", "variable"): [
        re.compile(r"^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*[^=]"),
    ],
    ("PYTHON", "method"): [
        re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)"),
    ],
    ("PYTHON", "class"): [
        re.compile(r"^\s*class\s+([A-Za-z_]\w*)"),
    ],
    ("C++", "class"): [
        re.compile(r"^\s*(?:class|struct|union)\s+([A-Za-z_]\w*)"),
    ],
}

# 小驼峰 / 大驼峰 / 蛇形 判定
LOWER_CAMEL_RE = re.compile(r"^[a-z][a-zA-Z0-9]*$")
UPPER_CAMEL_RE = re.compile(r"^[A-Z][a-zA-Z0-9]*$")
SNAKE_RE = re.compile(r"^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$")
UPPER_SNAKE_RE = re.compile(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$")

# 各语言默认命名约定（规则集未覆盖时的兜底，报告中会标注 fallback）
DEFAULT_CONVENTION = {
    "PYTHON": {"variable": "snake", "method": "snake", "class": "upper_camel"},
    "C++": {"class": "upper_camel"},
    "JAVA": {"variable": "lower_camel", "method": "lower_camel", "class": "upper_camel",
             "constant": "upper_snake"},
    "JAVASCRIPT": {"variable": "lower_camel", "method": "lower_camel", "class": "upper_camel"},
    "TYPESCRIPT": {"variable": "lower_camel", "method": "lower_camel", "class": "upper_camel"},
    "ARKTS": {"variable": "lower_camel", "method": "lower_camel", "class": "upper_camel"},
}

SKIP_IDENT = {"if", "for", "while", "switch", "catch", "else", "try", "do", "return", "new",
              "typeof", "delete", "await", "function", "super", "this", "constructor",
              "class", "interface", "enum", "type", "var", "let", "const", "import", "export",
              "static", "public", "private", "protected", "void", "int", "long", "float",
              "double", "boolean", "char", "byte", "short", "string", "String", "Object",
              "print", "self", "cls"}


def _naming_violated(name: str, style: str) -> bool:
    if style == "lower_camel":
        return not LOWER_CAMEL_RE.match(name)
    if style == "upper_camel":
        return not UPPER_CAMEL_RE.match(name)
    if style == "snake":
        return not SNAKE_RE.match(name)
    if style == "upper_snake":
        return not UPPER_SNAKE_RE.match(name)
    return False


STYLE_LABEL = {"lower_camel": "小驼峰(lowerCamelCase)", "upper_camel": "大驼峰(UpperCamelCase)",
               "snake": "蛇形小写(snake_case)", "upper_snake": "全大写下划线(UPPER_SNAKE)"}


def check_naming(sf: SourceFile, rule: Optional[Rule], kind: str, style: str) -> List[Finding]:
    family = "JS" if sf.lang in _GROUP_JS else sf.lang
    patterns = DECL_PATTERNS.get((family, kind)) or DECL_PATTERNS.get((sf.lang, kind))
    if not patterns:
        return []
    out = []
    in_block = [False]
    for i, raw in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(raw, sf.lang, in_block)
        st = s.strip()
        if not st or re.match(r"^(import|from|#include|using|package|require|@)", st):
            continue
        for pat in patterns:
            m = pat.match(s)
            if not m:
                continue
            if kind == "class" and m.lastindex and m.lastindex >= 2:
                name = m.group(2)
                name_span = m.start(2)
            else:
                name = m.group(1)
                name_span = m.start(1)
            if not name or name in SKIP_IDENT or name.startswith("__"):
                break
            if not _naming_violated(name, style):
                break
            message = f"{kind} 名称 {name} 不符合{STYLE_LABEL.get(style, style)}"
            if rule is not None:
                f = finding_from_rule(rule, sf.path, i, name_span + 1, message,
                                      snippet=st[:160], evidence=f"name={name}")
            else:
                # 规则集未覆盖该命名场景：标注为通用语言约定，供人工判断，不计入规则违规
                f = Finding(
                    rule_code="", rule_id=f"{sf.lang} {kind} 命名约定",
                    level="提示", file=sf.path, line=i, column=name_span + 1,
                    message=message, snippet=st[:160],
                    suggestion=f"{kind} 应使用{STYLE_LABEL.get(style, style)}",
                    evidence="语言通用约定（规则集未覆盖此项）",
                    in_ruleset=False,
                )
            out.append(f)
            break
    return out


def _is_ident_char(ch: str) -> bool:
    return ch.isalnum() or ch == "_" or ord(ch) > 127


def check_sensitive_words(sf: SourceFile, words: List[dict],
                          rule_by_id: Dict[str, Rule]) -> List[Finding]:
    """敏感词检查。

    - 纯 ASCII 词：按标识符边界匹配（避免 "if" 命中 apply）。
    - 含中文的词：中文无空格分词，直接子串匹配（否则几乎不可能命中），
      因此中文词误报率高，报告中标为需人工复核。
    """
    out = []
    for w in words:
        word = w["word"]
        if not word:
            continue
        rule = rule_by_id.get(w["rule_id"])
        ascii_word = bool(re.fullmatch(r"[\x00-\x7f]+", word))
        for i, line in enumerate(sf.lines, start=1):
            if ascii_word:
                if not re.search(r"(?<![A-Za-z0-9_])" + re.escape(word) + r"(?![A-Za-z0-9_])",
                                 line, re.IGNORECASE):
                    continue
                col = line.lower().find(word.lower()) + 1
            else:
                if word not in line:
                    continue
                col = line.find(word) + 1
            evidence = f"word={word}"
            if not ascii_word:
                evidence += "; 中文子串匹配，需人工复核"
            if rule is not None:
                f = finding_from_rule(rule, sf.path, i, col, f"出现敏感词「{word}」",
                                      snippet=line.strip()[:200], evidence=evidence)
                f.suggestion = f"删除或改写敏感词「{word}」，改用中性表述"
            else:
                f = Finding(
                    rule_code=w["rule_id"], rule_id=w["rule_id"],
                    level=w.get("level") or "一般",
                    file=sf.path, line=i, column=col,
                    message=f"出现敏感词「{word}」",
                    snippet=line.strip()[:200],
                    suggestion=f"删除或改写敏感词「{word}」，改用中性表述",
                    cwe=w.get("cwe") or "", evidence=evidence,
                )
            out.append(f)
    return out


PUBLIC_IP_RE = re.compile(
    r"(?<![0-9.])(?!10\.|127\.|0\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)"
    r"(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![0-9.])"
)
URL_RE = re.compile(r"https?://([A-Za-z0-9.-]+)")


def check_public_address(sf: SourceFile, rule: Rule) -> List[Finding]:
    out = []
    skip_hosts = ("localhost", "127.0.0.1", "example.com", "schemas.", "www.w3.org",
                  "json-schema.org", "opensource.org", "apache.org/licenses")
    for i, line in enumerate(sf.lines, start=1):
        hit = None
        m = PUBLIC_IP_RE.search(line)
        if m:
            hit = f"公网 IP {m.group(0)}"
        else:
            for um in URL_RE.finditer(line):
                host = um.group(1).lower()
                if any(h in host for h in skip_hosts) or host.startswith("127."):
                    continue
                hit = f"公网地址 {um.group(0)}"
                break
        if hit:
            out.append(finding_from_rule(
                rule, sf.path, i, 1, f"代码中包含{hit}",
                snippet=line.strip()[:200], evidence=hit,
            ))
    return out


EVAL_RE = re.compile(r"(?<![\w.])eval\s*\(|new\s+Function\s*\(")


def check_eval(sf: SourceFile, rule: Rule) -> List[Finding]:
    out = []
    for i, line in enumerate(sf.lines, start=1):
        if line.lstrip().startswith(("//", "*", "#")):
            continue
        m = EVAL_RE.search(line)
        if m:
            out.append(finding_from_rule(
                rule, sf.path, i, m.start() + 1, "使用 eval()/new Function() 动态执行字符串",
                snippet=line.strip()[:200], evidence=m.group(0),
            ))
    return out


def check_var_no_decl(sf: SourceFile, rule: Rule) -> List[Finding]:
    out = []
    pattern = re.compile(r"^\s*([A-Za-z_$][\w$]*)\s*=\s*[^=]")
    for i, raw in enumerate(sf.lines, start=1):
        s = raw.strip()
        if not s or s.startswith(("//", "/*", "*", "import", "export", "return")):
            continue
        if re.search(r"\b(const|let|var)\b", s) or re.search(r"[=!<>]=|\+=|-=|\*=|/=", s):
            continue
        if pattern.match(s) and not s.endswith((";",)) and "(" not in s.split("=")[0]:
            out.append(finding_from_rule(
                rule, sf.path, i, 1, "变量赋值前未使用 const/let/var 声明",
                snippet=s[:200], evidence=s[:80],
            ))
    return out


def check_trailing_semicolon(sf: SourceFile, rule: Rule) -> List[Finding]:
    """启发式：语句行末尾缺分号（误报较高，默认只报可确认的简单赋值/调用语句）。"""
    out = []
    stmt = re.compile(r"^\s*(?:const|let|var)\s+[\w${}\[\],\s]+=\s*.+[^;{}\s]$")
    for i, raw in enumerate(sf.lines, start=1):
        s = raw.rstrip()
        if not s or s.lstrip().startswith(("//", "/*", "*", "import", "export", "}")):
            continue
        if not stmt.match(s):
            continue
        if s.endswith((";", "{", "}", ",", "\\", "(", "+", "-", "&&", "||")):
            continue
        out.append(finding_from_rule(
            rule, sf.path, i, len(s), "语句末尾缺少分号（存在 ASI 歧义风险）",
            snippet=s.strip()[:200], evidence=s.strip()[:80],
        ))
    return out


def check_todo_comments(sf: SourceFile, rule: Rule) -> List[Finding]:
    words = "TODO|FIXME|TBD"
    for part in re.split(r"[;；]", rule.options or ""):
        if part.lower().startswith("todefself"):
            val = re.split(r"[:：]", part, maxsplit=1)[-1].strip()
            if val:
                words = val.replace(",", "|").replace(" ", "")
    pattern = re.compile(r"\b(" + words + r")\b")
    out = []
    for i, line in enumerate(sf.lines, start=1):
        m = pattern.search(line)
        if m:
            out.append(finding_from_rule(
                rule, sf.path, i, m.start() + 1, f"交付代码中存在 {m.group(1)} 注释",
                snippet=line.strip()[:200], evidence=m.group(1),
            ))
    return out


def check_empty_catch(sf: SourceFile, rule: Rule) -> List[Finding]:
    out = []
    in_block = [False]
    for i, raw in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(raw, sf.lang, in_block)
        m = re.search(r"catch\s*\([^)]*\)\s*\{\s*\}", s)
        if m:
            out.append(finding_from_rule(
                rule, sf.path, i, m.start() + 1, "空的 catch 块吞掉了异常",
                snippet=raw.strip()[:200], evidence="catch(){ }",
            ))
    return out


def check_binary_files(files: Sequence[SourceFile], workspace: str, rule: Rule,
                       targets: Sequence[str]) -> List[Finding]:
    """OAT.1 二进制文件：在目标路径中发现二进制文件即报。"""
    out = []
    for target in targets:
        ap = target if os.path.isabs(target) else os.path.join(workspace, target)
        if not os.path.isdir(ap):
            continue
        for root, dirs, names in os.walk(ap):
            dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
            for n in names:
                if os.path.splitext(n)[1].lower() in BINARY_EXTS:
                    rel = os.path.relpath(os.path.join(root, n), workspace).replace(os.sep, "/")
                    out.append(finding_from_rule(rule, rel, 1, 1, "仓库中包含二进制文件",
                                                 evidence=os.path.splitext(n)[1]))
    return out


# ---- C/C++ 专项 -----------------------------------------------------------

# 不安全内存/字符串函数（规则集 G.FUU.21 禁止使用内存操作类不安全函数）
UNSAFE_C_FUNCS = {
    "strcpy": "strcpy_s", "strcat": "strcat_s", "strncpy": "strncpy_s",
    "sprintf": "sprintf_s", "vsprintf": "vsprintf_s", "gets": "fgets",
    "scanf": "scanf_s", "alloca": "改为堆分配或静态缓冲",
    "gets_s": "fgets",
}
# 已被标准废弃/危险的函数（G.FUU.09 禁止 realloc、G.STD.17 禁止 kill 等）
DANGEROUS_C_FUNCS = {
    "realloc": "改用 New/Delete 或安全分配封装",
    "mktemp": "改用 mkstemp",
    "tmpnam": "改用 tmpfile",
    "atoi": "改用 strtol 并检查 errno",
    "atol": "改用 strtol 并检查 errno",
}


def check_c_unsafe_api(sf: SourceFile, rule: Optional[Rule],
                       mapping: Dict[str, str], title: str) -> List[Finding]:
    out = []
    pattern = re.compile(r"(?<![\w.:>])(" + "|".join(re.escape(k) for k in mapping) + r")\s*\(")
    in_block = [False]
    for i, raw in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(raw, sf.lang, in_block)
        if not s.strip():
            continue
        for m in pattern.finditer(s):
            fn = m.group(1)
            msg = f"使用了{title} {fn}()，建议{mapping[fn]}"
            if rule is not None:
                out.append(finding_from_rule(rule, sf.path, i, m.start() + 1, msg,
                                             snippet=raw.strip()[:160],
                                             evidence=f"{fn} -> {mapping[fn]}"))
            else:
                out.append(Finding(rule_code="", rule_id=f"{sf.lang} {title}",
                                   level="严重", file=sf.path, line=i, column=m.start() + 1,
                                   message=msg, snippet=raw.strip()[:160],
                                   suggestion=f"改用 {mapping[fn]}",
                                   evidence="语言安全编码约定（规则集未覆盖此项）",
                                   in_ruleset=False))
    return out


SENSITIVE_NAME_RE = re.compile(r"(?i)(password|passwd|pwd|psw|secret|passphrase)")


def check_sensitive_in_string(sf: SourceFile, rule: Rule) -> List[Finding]:
    """G.STD.07-CPP：禁止用 std::string 存储敏感信息（按变量名关键字启发式判断）。"""
    out = []
    in_block = [False]
    decl = re.compile(r"std::string\s+([A-Za-z_]\w*)")
    for i, raw in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(raw, sf.lang, in_block)
        for m in decl.finditer(s):
            name = m.group(1)
            if SENSITIVE_NAME_RE.search(name):
                out.append(finding_from_rule(
                    rule, sf.path, i, m.start() + 1,
                    f"敏感信息声明 {name} 使用了 std::string，内存中可能残留多份明文",
                    snippet=raw.strip()[:160], evidence=f"var={name}"))
    return out


def check_preprocessor_balance(sf: SourceFile, rule: Rule) -> List[Finding]:
    """G.PRE.13：同一文件内 #if/#ifdef/#ifndef 必须被 #endif 闭合。"""
    stack: List[int] = []
    for i, raw in enumerate(sf.lines, start=1):
        s = raw.strip()
        if re.match(r"^#\s*(if|ifdef|ifndef)\b", s):
            stack.append(i)
        elif re.match(r"^#\s*endif\b", s):
            if stack:
                stack.pop()
    if not stack:
        return []
    return [finding_from_rule(
        rule, sf.path, line, 1,
        "预处理指令未在该文件内闭合（缺少对应 #endif）",
        snippet=sf.lines[line - 1].strip()[:160], evidence=f"#if at line {line}")
        for line in stack]


VAR_DECL_C_RE = re.compile(r"^\s*(?:(?:static|const|volatile|unsigned|signed|struct|enum|union)\s+)*"
                           r"(?:char|short|int|long|float|double|bool|_Bool|void|size_t|"
                           r"[A-Za-z_]\w*(?:::\w+)*)\s*[*&\s]+([A-Za-z_]\w*)\s*(?:=|;|\[)")
GLOBAL_DECL_C_RE = re.compile(r"^\s*(?:(?:static|extern|const|volatile|unsigned|signed)\s+)+"
                              r"(?:char|short|int|long|float|double|bool|_Bool|size_t|"
                              r"[A-Za-z_]\w*(?:::\w+)*)\s*[*&\s]+([A-Za-z_]\w*)\s*(?:=|;|\[)")
CPP_FUNC_RE = re.compile(r"^\s*(?:[A-Za-z_][\w:<>,*&\s]*\s+)+[*&]?\s*([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const)?\s*(?:noexcept)?\s*\{?\s*$")


def check_cpp_naming(sf: SourceFile) -> List[Finding]:
    """C/C++ 命名约定（G.NAM.03-CPP 的选项里以 *Case 形式配置，规则集没有独立的行）。

    类/结构体/枚举 大驼峰；函数 小驼峰；局部变量 小驼峰；全局常量 全大写。
    结果标为通用约定（in_ruleset=False）。
    """
    out = []
    in_block = [False]
    for i, raw in enumerate(sf.lines, start=1):
        s = strip_comments_for_metrics(raw, sf.lang, in_block)
        st = s.strip()
        if not st or st.startswith(("#", "//", "/*", "*", "using ", "typedef ")):
            continue
        m = DECL_PATTERNS[("C++", "class")][0].match(s)
        kind, style = None, None
        if m:
            name, span, kind, style = m.group(1), m.start(1), "类/结构体", "upper_camel"
        else:
            m = CPP_FUNC_RE.match(s)
            if m and m.group(1) not in SKIP_IDENT:
                name, span, kind, style = m.group(1), m.start(1), "函数", "lower_camel"
            else:
                m = GLOBAL_DECL_C_RE.match(s)
                if m and "const" in s.split(m.group(1))[0]:
                    name, span, kind, style = m.group(1), m.start(1), "全局常量", "upper_snake"
                else:
                    m = VAR_DECL_C_RE.match(s)
                    if m:
                        name, span, kind, style = m.group(1), m.start(1), "变量", "lower_camel"
        if not kind or not name or name in SKIP_IDENT or name.startswith("__"):
            continue
        if not _naming_violated(name, style):
            continue
        out.append(Finding(
            rule_code="", rule_id=f"C/C++ {kind}命名约定", level="提示",
            file=sf.path, line=i, column=span + 1,
            message=f"{kind} 名称 {name} 不符合{STYLE_LABEL.get(style, style)}",
            snippet=st[:160],
            suggestion=f"{kind} 应使用{STYLE_LABEL.get(style, style)}",
            evidence="C 规则集 G.NAM.03-CPP 的 Option 约定（无独立规则行）",
            in_ruleset=False,
        ))
    return out


# --------------------------------------------------------------------------
# 调度
# --------------------------------------------------------------------------

def _threshold(rule: Optional[Rule], default: int) -> Optional[int]:
    if rule is None:
        return None
    return rule.size_threshold or default


def run_checks(files: Sequence[SourceFile], index: RulesetIndex,
               root_paths: Sequence[str], workspace: str,
               only: Sequence[str] = (), skip: Sequence[str] = (),
               allow_convention: bool = False) -> Tuple[List[Finding], List[str]]:
    """执行所有可用静态检查。返回 (findings, notes)。

    allow_convention=True 时，对规则集未覆盖的命名场景补充语言通用约定检查，
    这类结果 in_ruleset=False，报告单独成节，不计入规则违规数。
    """
    findings: List[Finding] = []
    notes: List[str] = []

    langs: Dict[str, List[SourceFile]] = {}
    for sf in files:
        langs.setdefault(sf.lang, []).append(sf)

    for lang, group in sorted(langs.items()):
        try:
            rules = index.load(lang)
        except RulesetError as exc:
            notes.append(f"[跳过 {lang}] {exc}")
            continue
        table = RuleTable(rules)
        words = load_words(rules)
        rule_by_id = {r.rule_id: r for r in rules}

        def enabled(code: str) -> bool:
            if skip and any(code.startswith(s) for s in skip):
                return False
            if only and not any(code.startswith(o) for o in only):
                return False
            return True

        for sf in group:
            # 行宽
            r = (table.by_title("行宽") or table.by_title("行长")
                 or table.first("G.FMT.02", "G.FMT.05-CPP"))
            if r and enabled(r.code):
                limit = 160
                for part in re.split(r"[;；]", r.options or ""):
                    if "column_width" in part:
                        try:
                            limit = int(re.split(r"[:：]", part)[-1])
                        except ValueError:
                            pass
                if lang in ("ARKTS",):
                    limit = 120
                findings += check_line_width(sf, r, limit)

            # 源文件大小
            r = table.size_rule("超大源文件")
            if r and enabled(r.code):
                findings += check_file_size(sf, r, r.size_threshold or 2000)

            # 函数大小
            r = table.size_rule("超大函数")
            if r and enabled(r.code):
                findings += check_function_size(sf, r, r.size_threshold or 50)

            # 函数嵌套深度
            r = table.size_rule("超大深度函数")
            if r and enabled(r.code):
                findings += check_nesting_depth(sf, r, r.size_threshold or 4)

            # 圈复杂度
            r = table.size_rule("超大圈复杂度")
            if r and enabled(r.code):
                findings += check_complexity(sf, r, r.size_threshold or 20)

            # 方法行数 / 参数个数（Java 的 G.MET.01）
            for r in table.get("G.MET.01"):
                if not enabled(r.code):
                    continue
                opt = r.options or ""
                if "maxMethodLength" in opt:
                    try:
                        limit = int(re.split(r"[:：]", opt.split("maxMethodLength")[1])[1])
                    except (IndexError, ValueError):
                        limit = 50
                    findings += check_method_length(sf, r, limit)
                elif "maxParameterNum" in opt:
                    try:
                        limit = int(re.split(r"[:：]", opt.split("maxParameterNum")[1])[1])
                    except (IndexError, ValueError):
                        limit = 5
                    findings += check_param_count(sf, r, limit)
                elif "maxMethodNestedDepth" in opt:
                    try:
                        limit = int(re.split(r"[:：]", opt.split("maxMethodNestedDepth")[1])[1])
                    except (IndexError, ValueError):
                        limit = 4
                    findings += check_nesting_depth(sf, r, limit)

            # 命名：变量 / 方法 / 类（按标题语义定位规则，缺失时可用语言默认约定兜底）
            for kind in ("class", "method", "variable"):
                r = table.naming_rule(kind)
                default_style = DEFAULT_CONVENTION.get(lang, {}).get(kind)
                if r:
                    style = {"variable": "lower_camel", "method": "lower_camel",
                             "class": "upper_camel"}[kind]
                    if lang == "PYTHON" and kind == "variable":
                        style = "snake"
                    if enabled(r.code):
                        findings += check_naming(sf, r, kind, style)
                elif default_style and allow_convention:
                    findings += check_naming(sf, None, kind, default_style)

            # 敏感词
            if words and not (skip and any("WordsTool".startswith(s) for s in skip)):
                if not only or any("WordsTool".startswith(o) for o in only):
                    findings += check_sensitive_words(sf, words, rule_by_id)

            # 公网地址
            r = table.by_title("公网地址") or table.by_title("公网") or table.first("G.OTH.05", "G.OTH.04")
            if r and enabled(r.code):
                findings += check_public_address(sf, r)

            # eval
            r = table.by_title("eval") or table.first("G.AOD.01")
            if r and enabled(r.code):
                findings += check_eval(sf, r)

            # 未声明变量
            r = (table.by_title("const", "let") or table.by_title("声明变量")
                 or table.first("G.DCL.01"))
            if r and enabled(r.code):
                findings += check_var_no_decl(sf, r)

            # 分号
            r = table.by_title("分号") or table.first("G.FMT.12")
            if r and enabled(r.code) and lang in ("JAVASCRIPT", "TYPESCRIPT", "ARKTS"):
                findings += check_trailing_semicolon(sf, r)

            # TODO/FIXME
            r = (table.by_title("TODO") or table.by_title("FIXME")
                 or table.first("G.CMT.05-CPP"))
            if r and enabled(r.code):
                findings += check_todo_comments(sf, r)

            # 空 catch
            r = table.by_title("空", "catch") or table.first("G.ERR.01")
            if r and enabled(r.code):
                findings += check_empty_catch(sf, r)

            # ---- C/C++ 专项 ----
            if lang == "C++":
                r = table.by_title("内存操作类") or table.first("G.FUU.21")
                findings += check_c_unsafe_api(sf, r, UNSAFE_C_FUNCS, "不安全函数")
                r = table.by_title("realloc") or table.first("G.FUU.09")
                findings += check_c_unsafe_api(sf, r, DANGEROUS_C_FUNCS, "危险函数")
                r = table.by_title("std::string", "敏感") or table.first("G.STD.07-CPP")
                if r and enabled(r.code):
                    findings += check_sensitive_in_string(sf, r)
                r = table.by_title("#endif") or table.first("G.PRE.13")
                if r and enabled(r.code):
                    findings += check_preprocessor_balance(sf, r)
                # 命名：函数/变量小驼峰、类大驼峰由规则选项里的 *Case 指定，规则集无独立条目时用通用约定
                if allow_convention:
                    findings += check_cpp_naming(sf)

        # 二进制文件（OAT.1，按语言规则集一次）
        r = table.by_title("二进制文件") or table.first("OAT.1")
        if r and enabled(r.code):
            findings += check_binary_files(files, workspace, r, root_paths)

    # 去重 + 排序
    seen: Set[Tuple] = set()
    uniq: List[Finding] = []
    for f in findings:
        k = f.key()
        if k in seen:
            continue
        seen.add(k)
        uniq.append(f)
    uniq.sort(key=lambda f: (f.level_rank, f.rule_code, f.file, f.line, f.column))
    return uniq, notes


def summarize(findings: Sequence[Finding], files: Sequence[SourceFile]) -> dict:
    by_level = {lv: 0 for lv in ("致命", "严重", "一般", "提示")}
    by_rule: Dict[str, int] = {}
    by_file: Dict[str, int] = {}
    for f in findings:
        by_level[f.level] = by_level.get(f.level, 0) + 1
        by_rule[f.rule_code] = by_rule.get(f.rule_code, 0) + 1
        by_file[f.file] = by_file.get(f.file, 0) + 1
    return {
        "total": len(findings),
        "by_level": by_level,
        "by_rule": dict(sorted(by_rule.items(), key=lambda kv: -kv[1])),
        "by_file": dict(sorted(by_file.items(), key=lambda kv: -kv[1])),
        "files_scanned": len(files),
        "languages": sorted({f.lang for f in files}),
    }


def _main(argv: List[str]) -> int:
    import argparse

    from ruleset import _ensure_utf8_stdio

    _ensure_utf8_stdio()
    ap = argparse.ArgumentParser(description="按规则集执行确定性静态扫描")
    ap.add_argument("--workspace", default=os.getcwd())
    ap.add_argument("--ruleset-dir", default=default_ruleset_dir())
    ap.add_argument("--json-output", default="")
    ap.add_argument("--only", nargs="*", default=[], help="只跑这些规则编号前缀")
    ap.add_argument("--skip", nargs="*", default=[], help="跳过这些规则编号前缀")
    ap.add_argument("paths", nargs="+")
    args = ap.parse_args(argv)

    workspace = os.path.abspath(args.workspace)
    try:
        files = collect_files(args.paths, workspace)
    except FileNotFoundError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    index = RulesetIndex(args.ruleset_dir)
    findings, notes = run_checks(files, index, args.paths, workspace,
                                 only=args.only, skip=args.skip)
    payload = {
        "summary": summarize(findings, files),
        "files": [{"path": f.path, "lang": f.lang, "lines": len(f.lines)} for f in files],
        "findings": [f.to_dict() for f in findings],
        "notes": notes,
    }
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    if args.json_output:
        with open(args.json_output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
        print(f"已写出 {len(findings)} 条结果 -> {args.json_output}")
    else:
        print(text)
    for n in notes:
        print(f"[提示] {n}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    sys.exit(_main(sys.argv[1:]))
