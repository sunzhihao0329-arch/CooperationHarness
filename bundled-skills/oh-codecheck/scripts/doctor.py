#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""跨工具/跨平台的解释器探测与自检。

不同 AI 工具（DSH / Codex / OpenCode / Trae / Claude Code …）自带或继承的
Python 环境各不相同：有的没 pip、有的缺 openpyxl、有的在虚拟环境里。
本模块提供一个统一入口，供 SKILL.md 的说明和脚本自检使用：

  python scripts/doctor.py            # 打印当前环境诊断
  python scripts/doctor.py --find     # 列出本机可用的候选解释器（含能否跑 xlsx）

设计原则：脚本本身只依赖标准库，因此任何 Python 3.8+ 都能运行；
「哪个 Python 更适合跑报告」由 doctor 给出建议，不强制。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from typing import Dict, List, Optional

MIN_VERSION = (3, 8)


def _run(py: str, code: str, timeout: int = 20) -> Optional[str]:
    try:
        proc = subprocess.run([py, "-c", code], capture_output=True, text=True,
                              timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    return (proc.stdout or "").strip()


def probe(py: str) -> Dict:
    """探测一个解释器的关键能力。"""
    info = {
        "python": py,
        "exists": bool(shutil.which(py) or os.path.isfile(py)),
        "version": "",
        "ok_version": False,
        "has_pip": False,
        "has_openpyxl": False,
        "in_venv": False,
        "prefix": "",
    }
    if not info["exists"]:
        return info
    out = _run(py, "import sys,json;print(json.dumps({"
                    "'v':sys.version.split()[0],"
                    "'venv':sys.prefix!=sys.base_prefix,"
                    "'prefix':sys.prefix}))")
    if out:
        try:
            data = json.loads(out)
            info["version"] = data.get("v", "")
            info["in_venv"] = bool(data.get("venv"))
            info["prefix"] = data.get("prefix", "")
            parts = tuple(int(x) for x in info["version"].split(".")[:2] if x.isdigit())
            info["ok_version"] = parts >= MIN_VERSION
        except (ValueError, TypeError):
            pass
    info["has_pip"] = _run(py, "import pip") is not None
    info["has_openpyxl"] = _run(py, "import openpyxl") is not None
    return info


def candidates() -> List[str]:
    """收集本机可能可用的解释器路径（去重、保持优先级）。"""
    found: List[str] = [sys.executable]
    # 1. PATH 上的常见命令名
    for name in ("python3", "python", "py"):
        p = shutil.which(name)
        if p:
            found.append(p)
    # 2. 常见安装位置（Windows / Unix）
    home = os.path.expanduser("~")
    guesses = [
        os.path.join(home, ".dsh", "dsh-runtimes", "dsh-primary-runtime",
                     "dependencies", "python", "python.exe"),
        os.path.join(home, ".codex", "runtimes", "python", "bin", "python3"),
        "/usr/bin/python3",
        "/usr/local/bin/python3",
    ]
    for g in guesses:
        if os.path.isfile(g):
            found.append(g)
    # 3. 当前虚拟环境
    for key in ("VIRTUAL_ENV", "CONDA_PREFIX"):
        base = os.environ.get(key)
        if base:
            for rel in ("bin/python", "python.exe"):
                p = os.path.join(base, rel)
                if os.path.isfile(p):
                    found.append(p)
    # 去重：按 realpath 归一
    seen, out = set(), []
    for p in found:
        try:
            rp = os.path.realpath(p)
        except OSError:
            rp = p
        if rp in seen:
            continue
        seen.add(rp)
        out.append(p)
    return out


def find_best(need_openpyxl: bool = True) -> List[Dict]:
    """返回按「适配度」排序的解释器列表。

    适配度：能用 > 有 openpyxl > 版本达标 > PATH 顺序。
    """
    results = [probe(p) for p in candidates()]
    usable = [r for r in results if r["exists"] and r["ok_version"]]

    def score(r: Dict) -> tuple:
        return (0 if (r["has_openpyxl"] or not need_openpyxl) else 1,
                0 if r["has_pip"] else 1,
                0 if not r["in_venv"] else 1)
    usable.sort(key=score)
    return usable


def self_check() -> Dict:
    """当前解释器的自检信息（供脚本内部使用，不联网）。"""
    me = probe(sys.executable)
    me["me"] = True
    me["script_dir"] = os.path.dirname(os.path.abspath(__file__))
    return me


def _fmt(r: Dict) -> str:
    flags = []
    flags.append("openpyxl" if r["has_openpyxl"] else "无openpyxl")
    flags.append("pip" if r["has_pip"] else "无pip")
    if r["in_venv"]:
        flags.append("venv")
    mark = " ← 推荐" if False else ""
    return f"  {r['version']:<8} {','.join(flags):<28} {r['python']}"


def main(argv: Optional[List[str]] = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:  # noqa: BLE001
                pass

    if "--find" in argv:
        rows = find_best(need_openpyxl=True)
        if not rows:
            print("未找到可用的 Python 3.8+ 解释器。请先安装 Python。")
            return 1
        print("本机可用的 Python 解释器（按适配度排序）：")
        for i, r in enumerate(rows):
            line = _fmt(r)
            if i == 0:
                line += "   ← 推荐（可直接出 xlsx 报告）"
            print(line)
        print()
        print("提示：把推荐项设为 PY 即可，例如：")
        print(f'  PY="{rows[0]["python"]}"')
        return 0

    me = self_check()
    print("当前解释器自检：")
    print(f"  路径    : {me['python']}")
    print(f"  版本    : {me['version']} {'(OK)' if me['ok_version'] else '(需要 3.8+)'}")
    print(f"  pip     : {'有' if me['has_pip'] else '无（自动安装 openpyxl 将不可用）'}")
    print(f"  openpyxl: {'有' if me['has_openpyxl'] else '无（xlsx 报告会降级为 CSV）'}")
    print(f"  虚拟环境: {'是' if me['in_venv'] else '否'}")
    if not me["ok_version"]:
        print("\n[警告] Python 版本过低，请升级到 3.8+。")
        return 2
    if not me["has_openpyxl"]:
        print("\n[提示] 缺 openpyxl；report 会尝试自动安装，失败则降级为 CSV。")
        print("       如果想换一个更合适的解释器，运行：python scripts/doctor.py --find")
    return 0


if __name__ == "__main__":
    sys.exit(main())
