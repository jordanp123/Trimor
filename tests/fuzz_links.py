#!/usr/bin/env python3
"""Share links are untrusted input: load the page with hostile ones.

Each case is one fresh page load with a planted share link, in the same
headless harness as the other UI tests (tests/dom_shim.js plus the real
modules, run by tests/runjs.sh). Every load must end one of three ways -- refused with a
message, results rendered, or "not enough historical data" -- and never with
a crash, a hang, NaN / Infinity / "undefined" on screen, or a dropdown holding
a value it doesn't offer.

The cases are fixed so a failure reproduces exactly: five hand-built worst
cases and a seeded batch of random ones. Random hostile links are how the
half-applied restore of 2026-12-12 was found: a value whose toString isn't a
function made String() throw partway through restoring a link, which left
dropdowns blank and silently dropped every income and expense row.

Pure stdlib + osascript (macOS) or Node. Run from anywhere: python3 tests/fuzz_links.py
"""
import json
import os
import random
import re
import subprocess
import sys
import tempfile
from urllib.parse import quote

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = open(os.path.join(ROOT, "js", "ui.js"), encoding="utf-8").read()
SEED, RANDOM_CASES = 20261212, 36
COMMON = ["tests/dom_shim.js", "js/market-data.js", "js/cape-data.js", "js/mortality-data.js", "js/stats.js",
          "js/core.js", "js/montecarlo.js", "js/mortality.js", "js/amortize.js", "js/compound.js",
          "js/charts.js", "js/qrcode.js", "js/ui.js"]

PERSIST = re.findall(r'"(\w+)"', re.search(r"const PERSIST = \[(.*?)\];", UI, re.S).group(1))
OPTIONS = {name: re.findall(r'"([^"]*)"', body) for name, body in
           re.findall(r"(\w+):\s*\[([^\]]*)\]", re.search(r"const SELECT_OPTIONS = \{(.*?)\};", UI, re.S).group(1))}
OPTIONS["longevity"] = re.findall(r'"([^"]*)"', re.search(r"const LONGEVITY_OPTIONS = \[([^\]]*)\]", UI).group(1))
MONEY = set(re.findall(r'"(\w+)"', re.search(r"const MONEY_IDS = \[(.*?)\];", UI, re.S).group(1)))
MAX_FLOWS = int(re.search(r"const MAX_FLOWS = (\d+);", UI).group(1))


def expected(payload):
    """What a complete restore must leave on the page: each plain value the link
    gives a field, and how many income/expense rows (every row that is a list).
    Money fields are left out (the page reformats them with commas) and so are
    choice fields (an unknown value is reset; checked separately). A restore that
    stops partway fails this however the fields happen to be ordered -- which is
    what the plain refuse-or-run outcome could not see: a link dropped entirely
    just runs the defaults."""
    plain = {k: v for k, v in payload.items()
             if k in PERSIST and k not in MONEY and k not in OPTIONS and isinstance(v, (str, int, float, bool))}
    rows = {key: sum(isinstance(r, list) for r in payload[key][:MAX_FLOWS]) if isinstance(payload.get(key), list) else 0
            for key in ("inc", "adj")}
    return plain, rows

POISON = {"toString": "x"}   # String() and unary + throw on this
JUNK = ["", " ", "NaN", "Infinity", "-Infinity", "1e999", "-1e999", "1e-320", "-0", "0x1F", "12abc", "abc",
        " 5 ", "5,000,000", "１２", " ", "<img src=x onerror=alert(1)>", "__proto__", "constructor",
        "toString", "9" * 400, "-" + "9" * 30, "1.5.5", "--5", "+5", ".5", "5.", "1e308", "-1e308", "%", "%E0%A4%A"]
CHOICES = ["constant", "percent", "cape", "guyton", "vpw", "fixed", "cpi", "monthly", "annual", "bootstrap",
           "block", "varblock", "parametric", "male", "female", "blended", "0", "2", "6"]


def value(rng):
    r = rng.random()
    if r < 0.30:
        return rng.choice(JUNK)
    if r < 0.55:
        return rng.choice([rng.uniform(-1e6, 1e6), rng.uniform(-5, 200), rng.randint(-10, 400),
                           1e308, -1e308, 0, 1, 2000, 2200])
    if r < 0.65:
        return str(rng.choice([rng.uniform(-100, 300), rng.randint(0, 3000000)]))
    if r < 0.77:
        return rng.choice([None, True, False, [], {}, [1, 2], {"a": 1}, {"valueOf": 1}, POISON])
    if r < 0.80:
        return "x" * rng.choice([50, 5000])
    return rng.choice(CHOICES)


def row(rng):
    r = rng.random()
    if r < 0.15:                                 # not a list at all
        return rng.choice([None, 7, "row", {"a": 1}, POISON])
    if r < 0.45:                                 # junk in every slot
        return [value(rng) for _ in range(rng.randint(0, 8))]
    # Plausible but odd: a row that may well pass validation and run, with the
    # occasional strange slot (a poisoned note, an unknown source code, ...).
    start = rng.randint(1, 40)
    r_ = [rng.choice([rng.randint(0, 120000), str(rng.randint(1, 90000)), 0.5]), start,
          rng.randint(start, 60), rng.choice([0, 1, True, "1"]), rng.choice(["", "SS", "roof", POISON, 7]),
          rng.choice([0, 1, 2, 3, -1, "1", None])]
    if rng.random() < 0.2:
        r_[rng.randrange(len(r_))] = value(rng)
    return r_


def cases():
    every = lambda v: {k: v for k in PERSIST}
    junk_rows = [[POISON] * 6, None, 7, "row", {"a": 1}, [30000, 1, 30, 1, "after", 1]]
    out = [
        ("every field poisoned, rows poisoned", dict(every(POISON), inc=junk_rows, adj=junk_rows)),
        ("every field null, rows not lists", dict(every(None), inc=None, adj={"length": 3})),
        ("every field 5,000 digits", dict(every("9" * 5000), inc=[["9" * 5000] * 6], adj=[["9" * 5000] * 6])),
        ("every field the wrong type", dict(every([1, 2]), inc=[[True] * 6], adj=[[[1]] * 6])),
        # The exact shape of the 2026-12-12 bug: an unknown dropdown value early,
        # a poisoned value in the LAST field restored, and a row after it all.
        ("unknown dropdowns, then a poisoned last field", {
            "years": "25", "strategy": "x", "sex": "unicorn", PERSIST[-1]: POISON,
            "inc": [[20000, 1, 25, 1, "pension", 1]], "adj": [[15000, 3, 3, 0, "roof"]]}),
    ]
    # Random cases change only a few fields each. Changing most of them at once
    # just trips the first check (the allocation) every time, and the run and
    # every renderer after it would never see an odd value.
    rng = random.Random(SEED)
    for i in range(RANDOM_CASES):
        o = {k: value(rng) for k in rng.sample(PERSIST, rng.randint(1, 4))}
        for key in ("inc", "adj"):
            if rng.random() < 0.6:
                o[key] = [row(rng) for _ in range(rng.randint(0, 6))] if rng.random() < 0.9 else value(rng)
        if rng.random() < 0.1:
            o["py"] = value(rng)
        out.append(("random #%d" % (i + 1), o))
    return out


def load_page(payload):
    """The RESULT line the page printed for this link, or why there wasn't one."""
    # A real link is base64(encodeURIComponent(JSON)). The shim's atob is the
    # identity, so the hash carries the encodeURIComponent form, which is what
    # lets values containing "%" reach the page intact.
    enc = quote(json.dumps(payload, ensure_ascii=False), safe="-_.!~*'()")
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "bundle.js")
        with open(path, "w", encoding="utf-8") as f:
            f.write("this.__SWR_TEST_HASH = \"#\" + %s;\n" % json.dumps(enc))
            for rel in COMMON:
                with open(os.path.join(ROOT, rel), encoding="utf-8") as src:
                    f.write(src.read() + "\n")
            plain, rows = expected(payload)
            f.write("var __FUZZ_OPTIONS = %s;\nvar __FUZZ_EXPECT = %s;\nvar __FUZZ_ROWS = %s;\n"
                    % (json.dumps(OPTIONS), json.dumps(plain), json.dumps(rows)))
            with open(os.path.join(ROOT, "tests", "fuzz_check.js"), encoding="utf-8") as src:
                f.write(src.read())
        try:
            r = subprocess.run(["sh", os.path.join(ROOT, "tests", "runjs.sh"), path], capture_output=True, text=True, timeout=120)
        except subprocess.TimeoutExpired:
            return None, "no result in 120 s (hung)"
    out = (r.stdout or "") + (r.stderr or "")
    lines = [l for l in out.splitlines() if l.startswith("RESULT ")]
    if not lines:
        tail = out.strip().splitlines()[-1][:160] if out.strip() else "no output"
        return None, "crashed: " + tail
    return lines[-1], ""


fails = []
all_cases = cases()
for label, payload in all_cases:
    line, why = load_page(payload)
    if line is None:
        ok, detail = False, why
    else:
        m = re.match(r"RESULT (\w+) bad=(\S*) badselect=(\S*) notapplied=(\S*) rows=(\S*) \| (.*)", line)
        outcome, bad, badsel, missing, rowcheck, shown = m.groups()
        problems = []
        if outcome == "neither":
            problems.append("neither refused nor rendered results")
        if bad:
            problems.append("shows " + bad)
        if badsel:
            problems.append("blank dropdown: " + badsel)
        if missing:
            problems.append("link values never reached: " + missing[:80])
        if "!=" in rowcheck:
            problems.append("income/expense rows restored (got != want): " + rowcheck)
        ok = not problems
        detail = "; ".join(problems) if problems else outcome + ": " + shown[:70]
    print(("  ok: " if ok else "  FAIL: ") + label + " -- " + detail)
    if not ok:
        fails.append(label)

print("\nFUZZ LINKS: " + ("all %d loads clean" % len(all_cases) if not fails else "%d of %d FAILED" % (len(fails), len(all_cases))))
sys.exit(1 if fails else 0)
