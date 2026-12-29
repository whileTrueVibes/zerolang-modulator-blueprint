#!/usr/bin/env python3
"""16-case blind holdout grader for the `paren_depth_unquoted` ZeroLang benchmark."""

import json
import os
import shutil
import subprocess
import sys

CASES = [
    ("empty", b"", 0),
    ("no_parens", b"hello world 123\n", 0),
    ("single_pair", b"()", 1),
    ("nested_3", b"(((x)))", 3),
    ("sequential_peaks", b"()(())((()))(())", 3),
    ("unmatched_close_start", b")(", 0),
    ("unmatched_close_mid", b"(()))(", 0),
    ("unclosed_open_end", b"((())", 0),
    ("quoted_close_ignored", b'(")")', 1),
    ("quoted_deep_fake_ignored", b'("(((((")', 1),
    ("quoted_unbalanced_ignored", b'"((("(a())"))"', 2),
    ("unclosed_quote_only", b'"', 0),
    ("unclosed_quote_after_valid", b'(())"abc', 0),
    ("unclosed_quote_inside_open", b'(")', 0),
    ("empty_quotes_between_parens", b'(""(""))', 2),
    ("large_64_deep", b"(" * 64 + b")" * 64, 64),
]


def find_zero() -> str:
    found = shutil.which("zero")
    if found:
        return found
    fallback = os.path.expanduser("~/.zerolang/bin/zero")
    if os.path.exists(fallback):
        return fallback
    raise SystemExit("Error: `zero` binary not found on PATH or ~/.zerolang/bin/zero")


def grade_project(project_dir: str) -> int:
    zero_bin = find_zero()
    app_path = os.path.join(project_dir, "app")
    passed = 0
    print(f"Grading ZeroLang project: {project_dir}")
    for name, raw, expected in CASES:
        res = subprocess.run(
            [zero_bin, "run-elf", "--elf", app_path, "--project", project_dir, "--stdin-hex", raw.hex(), "--json"],
            capture_output=True,
            text=True,
        )
        try:
            payload = json.loads(res.stdout) if res.stdout.strip() else {}
        except json.JSONDecodeError:
            payload = {}

        if res.returncode == 0 and payload.get("ok") and payload.get("exit") == 0:
            actual = bytes.fromhex(payload.get("stdout", "")).decode("utf-8", "replace").strip()
            if actual == str(expected):
                passed += 1
                print(f"  [PASS] {name}: {actual}")
            else:
                print(f"  [FAIL] {name}: expected {expected}, got {actual!r}")
        else:
            print(f"  [FAIL] {name}: execution failed ({payload.get('code') or payload.get('error')})")

    print(f"\nResult: {passed}/{len(CASES)} passed")
    return 0 if passed == len(CASES) else 1


if __name__ == "__main__":
    target = sys.argv[1] if len(sys.argv) > 1 else "."
    raise SystemExit(grade_project(os.path.abspath(target)))
