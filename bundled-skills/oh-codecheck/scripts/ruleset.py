#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""规则集加载与查询模块。

职责：
1. 在规则集目录中发现 xlsx 规则集文件（文件名可能带日期后缀）。
2. 解析 xlsx（openpyxl 优先，失败时降级为 zip+XML 解析，不依赖第三方库）。
3. 按代码语言选择规则集，输出结构化的规则对象。
4. 提供规则检索、敏感词提取等辅助能力。

xlsx 列序（14 列，1-based）：
  A 规则名称  B 问题级别  C 支持的工具版本  D 语言  E 适用范围
  F 延迟开始时间  G 延迟截止时间  H 选项  I 正确示例  J 错误示例
  K 修改建议  L 样例  M 链接  N CWE信息
"""

from __future__ import annotations

import json
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field, asdict
from typing import Dict, Iterable, List, Optional, Tuple

# 规则集文件关键字 -> 规范语言标识
FILE_KEY_TO_LANG = {
    "arkts": "ARKTS",
    "c语言": "C++",
    "json": "JSON",
    "js": "JAVASCRIPT",
    "java": "JAVA",
    "python": "PYTHON",
    "ts": "TYPESCRIPT",
    "仓颉": "CANGJIE",
    "敏感词规则集": "DOCS",
}

# 扩展名 -> (规范语言, 规则集关键字)
EXT_TO_LANG = {
    ".ets": ("ARKTS", "arkts"),
    ".ts": ("TYPESCRIPT", "ts"),
    ".mts": ("TYPESCRIPT", "ts"),
    ".cts": ("TYPESCRIPT", "ts"),
    ".js": ("JAVASCRIPT", "js"),
    ".mjs": ("JAVASCRIPT", "js"),
    ".cjs": ("JAVASCRIPT", "js"),
    ".jsx": ("JAVASCRIPT", "js"),
    ".java": ("JAVA", "java"),
    ".py": ("PYTHON", "python"),
    ".pyw": ("PYTHON", "python"),
    ".c": ("C++", "c语言"),
    ".h": ("C++", "c语言"),
    ".cc": ("C++", "c语言"),
    ".cpp": ("C++", "c语言"),
    ".cxx": ("C++", "c语言"),
    ".hpp": ("C++", "c语言"),
    ".hh": ("C++", "c语言"),
    ".hxx": ("C++", "c语言"),
    ".inl": ("C++", "c语言"),
    ".json": ("JSON", "json"),
    ".json5": ("JSON", "json"),
    ".cj": ("CANGJIE", "仓颉"),
    ".md": ("DOCS", "敏感词规则集"),
    ".markdown": ("DOCS", "敏感词规则集"),
}

LEVEL_ORDER = {"致命": 0, "严重": 1, "一般": 2, "提示": 3}
LEVEL_LABEL = {0: "致命", 1: "严重", 2: "一般", 3: "提示"}

COLUMNS = [
    "rule_name", "level", "tool_version", "language", "scope",
    "delay_start", "delay_end", "options", "good_sample", "bad_sample",
    "suggestion", "example", "link", "cwe",
]

# 尺寸类规则的阈值键（中文），用于把规则集里的阈值解析出来
THRESHOLD_KEYS = ("新增阈值", "修改阈值")

BINARY_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".svgz",
    ".zip", ".7z", ".rar", ".gz", ".bz2", ".xz", ".tar",
    ".xlsx", ".xls", ".doc", ".docx", ".ppt", ".pptx", ".pdf",
    ".so", ".a", ".dll", ".exe", ".bin", ".o", ".obj", ".jar", ".class",
    ".pyc", ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4", ".avi", ".mkv",
}


class RulesetError(RuntimeError):
    """规则集发现问题（缺失、无法解析等）。"""


@dataclass
class Rule:
    rule_id: str          # 规则名称列原文，例如 "G.FMT.05-CPP 行宽不超过120个字符"
    level: str            # 致命 / 严重 / 一般 / 提示
    tool_version: str
    language: str
    scope: str
    options: str
    good_sample: str
    bad_sample: str
    suggestion: str
    link: str
    cwe: str
    source: str = ""      # 来源规则集文件名
    row: int = 0          # xlsx 行号（含表头，1-based）
    duplicate_ordinal: int = 0  # 同语言内同编号的第几个（1-based），唯一编号时为 0

    @property
    def code(self) -> str:
        """规则编号，例如 G.FMT.05-CPP / WordsTool.doc1 / 超大函数[C++]."""
        name = (self.rule_id or "").strip()
        m = re.match(r"^([A-Za-z][\w.]*(?:-[A-Za-z]+)?)\s+", name)
        if m:
            return m.group(1)
        m = re.match(r"^([^\s\[（(]+)", name)
        return m.group(1) if m else name

    @property
    def ref(self) -> str:
        """报告用的唯一规则引用。

        规则编号在同一语言内可能重复（如 Java 的 G.CON.01 有 5 个场景），
        此时引用改为 `编号#序号`，确保每条违规都能唯一追溯到规则集行，
        并在 trace 中给出 xlsx 行号。
        """
        if self.duplicate_ordinal:
            return f"{self.code}#{self.duplicate_ordinal}"
        return self.code

    @property
    def trace(self) -> str:
        return f"{self.source} 第{self.row}行 · {self.ref}"

    @property
    def title(self) -> str:
        name = (self.rule_id or "").strip()
        code = self.code
        rest = name[len(code):].strip()
        if not rest:
            rest = name
        return rest

    @property
    def level_rank(self) -> int:
        return LEVEL_ORDER.get(self.level, 2)

    @property
    def is_sensitive_word(self) -> bool:
        return self.code.lower().startswith("wordstool")

    @property
    def keywords(self) -> List[str]:
        """敏感词规则（WordsTool.*）的待检词表，来源为「选项」列的 敏感词配置: a,b,c。"""
        if not self.is_sensitive_word:
            return []
        opt = self.options or ""
        m = re.search(r"敏感词配置\s*[:：]\s*(.*)$", opt, re.S)
        if not m:
            # 兼容：规则名形如 "WordsTool.160 quick application"，取后半段作为词
            tail = self.title.strip()
            return [tail] if tail else []
        raw = m.group(1)
        words = [w.strip() for w in re.split(r"[,，;；|\n]+", raw) if w.strip()]
        # 去重但保持原顺序
        seen, out = set(), []
        for w in words:
            lw = w.lower()
            if lw not in seen:
                seen.add(lw)
                out.append(w)
        return out

    @property
    def thresholds(self) -> Dict[str, int]:
        """尺寸类规则的阈值，例如 超大函数[JAVA] 的 {新增阈值:50}。"""
        out: Dict[str, int] = {}
        for part in re.split(r"[;；]", self.options or ""):
            if ":" not in part and "：" not in part:
                continue
            k, _, v = re.split(r"[:：]", part, maxsplit=1)
            k, v = k.strip(), v.strip()
            if k in THRESHOLD_KEYS and re.fullmatch(r"-?\d+", v):
                out[k] = int(v)
        return out

    @property
    def size_threshold(self) -> Optional[int]:
        th = self.thresholds
        if not th:
            return None
        return th.get("新增阈值", th.get("修改阈值"))

    def to_dict(self, include_samples: bool = False) -> dict:
        d = asdict(self)
        d["code"] = self.code
        d["ref"] = self.ref
        d["trace"] = self.trace
        d["title"] = self.title
        d["level_rank"] = self.level_rank
        if not include_samples:
            for k in ("good_sample", "bad_sample", "suggestion"):
                d.pop(k, None)
        return d


def _norm(cell) -> str:
    if cell is None:
        return ""
    return str(cell).strip()


def _read_xlsx_openpyxl(path: str) -> List[List[str]]:
    import warnings

    import openpyxl  # type: ignore

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        ws = wb.worksheets[0]
        rows = [[_norm(c) for c in r] for r in ws.iter_rows(values_only=True)]
    finally:
        wb.close()
    return rows


def _ensure_utf8_stdio() -> None:
    """Windows 控制台可能不是 UTF-8，统一改为 UTF-8 输出，避免中文乱码/编码异常。"""
    for stream in (sys.stdout, sys.stderr):
        enc = (getattr(stream, "encoding", "") or "").lower().replace("-", "")
        if enc != "utf8" and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:  # noqa: BLE001 - 只影响输出编码，失败可忽略
                pass


def _dump_json(obj, output: str = "") -> None:
    text = json.dumps(obj, ensure_ascii=False, indent=2)
    if output:
        with open(output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
        print(f"已写出 -> {output}")
    else:
        print(text)


def _col_letters_to_index(ref: str) -> int:
    letters = re.match(r"([A-Z]+)", ref or "")
    if not letters:
        return 0
    idx = 0
    for ch in letters.group(1):
        idx = idx * 26 + (ord(ch) - 64)
    return idx - 1


def _read_xlsx_stdlib(path: str) -> List[List[str]]:
    """无 openpyxl 时的降级解析：直接读 sheet1.xml（兼容 inlineStr / sharedStrings）。"""
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with zipfile.ZipFile(path) as zf:
        names = zf.namelist()
        shared: List[str] = []
        if "xl/sharedStrings.xml" in names:
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.findall("m:si", ns):
                shared.append("".join(t.text or "" for t in si.iter(
                    "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
        sheets = sorted(n for n in names if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n))
        if not sheets:
            raise RulesetError(f"{path}: 未找到工作表 XML")
        root = ET.fromstring(zf.read(sheets[0]))
    rows: List[List[str]] = []
    for row in root.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row"):
        cells: Dict[int, str] = {}
        for c in row.findall("m:c", ns):
            ref = c.get("r", "")
            col = _col_letters_to_index(ref)
            t = c.get("t")
            if t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter(
                    "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
            elif t == "s":
                v = c.find("m:v", ns)
                try:
                    val = shared[int(v.text)] if v is not None and v.text else ""
                except (ValueError, IndexError):
                    val = ""
            else:
                v = c.find("m:v", ns)
                val = v.text if v is not None and v.text else ""
            cells[col] = _norm(val)
        if cells:
            width = max(cells) + 1
            rows.append([cells.get(i, "") for i in range(width)])
    return rows


def read_xlsx_rows(path: str) -> List[List[str]]:
    try:
        return _read_xlsx_openpyxl(path)
    except ImportError:
        return _read_xlsx_stdlib(path)
    except Exception:  # noqa: BLE001 - 损坏/异常文件降级再试一次
        try:
            return _read_xlsx_stdlib(path)
        except Exception as exc:  # noqa: BLE001
            raise RulesetError(f"{path}: 无法解析 xlsx（{exc}）") from exc


def _date_suffix(fname: str) -> int:
    m = re.findall(r"(20\d{6})", fname)
    return int(m[-1]) if m else 0


def discover_rulesets(directory: str) -> List[str]:
    if not os.path.isdir(directory):
        raise RulesetError(f"规则集目录不存在：{directory}")
    files = [f for f in os.listdir(directory)
             if f.lower().endswith(".xlsx") and not f.startswith("~$")]
    return [os.path.join(directory, f) for f in sorted(files)]


def match_ruleset_file(files: Iterable[str], key: str) -> Optional[str]:
    """按文件名关键字挑选规则集；多候选时取日期后缀最新的。"""
    hits = []
    k = key.lower()
    for f in files:
        base = os.path.basename(f).lower()
        if k == "ts" and ("arkts" in base or not re.search(r"(^|[^a-z])ts[^a-z]|^ts", base)):
            continue
        if k not in base:
            continue
        hits.append(f)
    if not hits:
        return None
    return max(hits, key=lambda f: (_date_suffix(os.path.basename(f)), f))


# 表头中文名 -> 字段名（用于按表头定位列，而不是按固定列序）
HEADER_ALIASES = {
    "规则名称": "rule_name",
    "问题级别": "level",
    "支持的工具版本": "tool_version",
    "语言": "language",
    "适用范围": "scope",
    "延迟开始时间": "delay_start",
    "延迟截止时间": "delay_end",
    "选项": "options",
    "正确示例": "good_sample",
    "错误示例": "bad_sample",
    "修改建议": "suggestion",
    "样例": "example",
    "链接": "link",
    "CWE信息": "cwe",
}

REQUIRED_FIELDS = ("rule_name", "level")


def _resolve_header(row: List[str]) -> Dict[str, int]:
    """按表头文字解析出「字段名 -> 列下标」。

    这样在规则集里插列、调列序都不会导致静默错位；
    认不出的表头被忽略，缺失必需列时由调用方报错。
    """
    mapping: Dict[str, int] = {}
    for idx, cell in enumerate(row):
        key = (cell or "").strip().replace(" ", "")
        field = HEADER_ALIASES.get(key)
        if field and field not in mapping:
            mapping[field] = idx
    return mapping


def load_ruleset(path: str) -> List[Rule]:
    rows = read_xlsx_rows(path)
    if not rows:
        raise RulesetError(f"{path}: 规则集为空")

    header = rows[0]
    mapping = _resolve_header(header)
    missing = [f for f in REQUIRED_FIELDS if f not in mapping]
    if missing:
        raise RulesetError(
            f"{path}: 表头缺少必需列 {missing}。"
            f"实际表头前 6 列为 {[str(c)[:12] for c in header[:6]]}；"
            f"请确认第一行是表头，且包含「规则名称」「问题级别」。"
        )
    # 若按表头找不到「选项」列，退化为按固定位置（兼容老格式）
    if "options" not in mapping:
        mapping["options"] = 7

    def cell(row: List[str], field: str) -> str:
        idx = mapping.get(field)
        if idx is None or idx >= len(row):
            return ""
        return row[idx]

    rules: List[Rule] = []
    for i, row in enumerate(rows[1:], start=2):
        rule_name = cell(row, "rule_name")
        if not rule_name:
            continue
        rules.append(Rule(
            rule_id=rule_name,
            level=cell(row, "level") or "一般",
            tool_version=cell(row, "tool_version"),
            language=cell(row, "language"),
            scope=cell(row, "scope"),
            options=cell(row, "options"),
            good_sample=cell(row, "good_sample"),
            bad_sample=cell(row, "bad_sample"),
            suggestion=cell(row, "suggestion"),
            link=cell(row, "link"),
            cwe=cell(row, "cwe"),
            source=os.path.basename(path),
            row=i,
        ))
    if not rules:
        raise RulesetError(
            f"{path}: 未解析出任何规则（表头 = {str(header[:3])}）。"
            f"请确认第一行是表头、A 列起为「规则名称」。"
        )
    _mark_duplicates(rules)
    return rules


def _mark_duplicates(rules: List[Rule]) -> None:
    """同一规则集内同编号出现多次时，给每个实例编号，保证引用唯一。"""
    groups: Dict[Tuple[str, str], List[Rule]] = {}
    for r in rules:
        groups.setdefault((r.language.upper(), r.code), []).append(r)
    for _, group in groups.items():
        if len(group) < 2:
            for r in group:
                r.duplicate_ordinal = 0
            continue
        group.sort(key=lambda r: r.row)
        for n, r in enumerate(group, start=1):
            r.duplicate_ordinal = n


class RulesetIndex:
    """规则集目录索引：按语言定位规则集并按需加载。"""

    def __init__(self, directory: str):
        self.directory = directory
        self.files = discover_rulesets(directory)
        self._cache: Dict[str, List[Rule]] = {}

    def find_file(self, lang: str) -> Optional[str]:
        lang = (lang or "").upper()
        key = {"C++": "c语言", "C": "c语言"}.get(lang, lang)
        for k, v in FILE_KEY_TO_LANG.items():
            if v == lang:
                key = k
                break
        else:
            key = key.lower()
        return match_ruleset_file(self.files, key)

    def languages(self) -> List[str]:
        out = []
        for k, v in FILE_KEY_TO_LANG.items():
            if match_ruleset_file(self.files, k):
                out.append(v)
        return out

    def load(self, lang: str) -> List[Rule]:
        path = self.find_file(lang)
        if not path:
            raise RulesetError(
                f"缺少语言 {lang} 对应的规则集（目录：{self.directory}）。"
                f"现有规则集：{[os.path.basename(f) for f in self.files]}"
            )
        if path not in self._cache:
            self._cache[path] = load_ruleset(path)
        return self._cache[path]

    def summary(self) -> List[dict]:
        out = []
        for f in self.files:
            try:
                rules = self._cache.setdefault(f, load_ruleset(f))
            except RulesetError as exc:
                out.append({"file": os.path.basename(f), "error": str(exc)})
                continue
            words = sum(1 for r in rules if r.is_sensitive_word)
            out.append({
                "file": os.path.basename(f),
                "rules": len(rules),
                "sensitive_word_rules": words,
                "substantive_rules": len(rules) - words,
                "with_suggestion": sum(1 for r in rules if r.suggestion),
            })
        return out


def search_rules(rules: Iterable[Rule], query: str, limit: int = 10) -> List[Rule]:
    q = (query or "").strip().lower()
    if not q:
        return []
    scored = []
    for r in rules:
        hay = f"{r.rule_id} {r.suggestion} {r.cwe}".lower()
        if q in hay:
            score = 0 if q in r.rule_id.lower() else 1
            scored.append((score, r.level_rank, r))
    scored.sort(key=lambda x: (x[0], x[1], x[2].rule_id))
    return [r for _, _, r in scored[:limit]]


def load_words(rules: Iterable[Rule]) -> List[dict]:
    """汇总规则集中的敏感词：{word, level, cwe, rule_id}。"""
    out: List[dict] = []
    for r in rules:
        if not r.is_sensitive_word:
            continue
        for w in r.keywords:
            out.append({"word": w, "level": r.level, "cwe": r.cwe, "rule_id": r.rule_id})
    return out


def lang_for_ext(ext: str) -> Optional[str]:
    info = EXT_TO_LANG.get((ext or "").lower())
    return info[0] if info else None


def default_ruleset_dir() -> str:
    """规则集目录：环境变量 CODESCAN_RULESET_DIR > skill 内置 <skill>/规则集 > 仓库根 规则集。"""
    env = os.environ.get("CODESCAN_RULESET_DIR")
    if env:
        return env
    here = os.path.dirname(os.path.abspath(__file__))
    skill_dir = os.path.normpath(os.path.join(here, ".."))
    for cand in (
        os.path.join(skill_dir, "规则集"),
        os.path.normpath(os.path.join(skill_dir, "..", "规则集")),
    ):
        if os.path.isdir(cand):
            return cand
    return os.path.join(skill_dir, "规则集")


def _main(argv: List[str]) -> int:
    import argparse
    import json

    _ensure_utf8_stdio()
    ap = argparse.ArgumentParser(description="规则集解析与查询")
    ap.add_argument("--ruleset-dir", default=default_ruleset_dir())
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_sum = sub.add_parser("summary", help="列出所有规则集及其规则数量")
    p_sum.add_argument("--output", default="")

    p_list = sub.add_parser("list", help="列出某语言的规则")
    p_list.add_argument("--lang", required=True)
    p_list.add_argument("--kind", choices=["all", "substantive", "sensitive"], default="all")
    p_list.add_argument("--limit", type=int, default=0)
    p_list.add_argument("--with-samples", action="store_true")
    p_list.add_argument("--output", default="")

    p_search = sub.add_parser("search", help="按关键字检索规则")
    p_search.add_argument("--lang", required=True)
    p_search.add_argument("--query", required=True)
    p_search.add_argument("--limit", type=int, default=10)
    p_search.add_argument("--with-samples", action="store_true")
    p_search.add_argument("--output", default="")

    p_words = sub.add_parser("words", help="导出某语言的敏感词表")
    p_words.add_argument("--lang", required=True)
    p_words.add_argument("--output", default="")

    args = ap.parse_args(argv)
    try:
        index = RulesetIndex(args.ruleset_dir)
    except RulesetError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2

    if args.cmd == "summary":
        _dump_json(index.summary(), args.output)
        return 0

    try:
        rules = index.load(args.lang)
    except RulesetError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2

    if args.cmd == "words":
        _dump_json(load_words(rules), args.output)
        return 0

    if args.cmd == "list":
        if args.kind == "substantive":
            rules = [r for r in rules if not r.is_sensitive_word]
        elif args.kind == "sensitive":
            rules = [r for r in rules if r.is_sensitive_word]
        if args.limit:
            rules = rules[:args.limit]
        payload = [r.to_dict(include_samples=args.with_samples) for r in rules]
    else:  # search
        found = search_rules(rules, args.query, limit=args.limit or 10)
        payload = [r.to_dict(include_samples=args.with_samples) for r in found]
    _dump_json(payload, args.output)
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
