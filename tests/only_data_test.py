#!/usr/bin/env python3
"""tools/only_data.py: the site's real data files pass, and a file with anything that
a browser would run, however it is slipped in, is refused. No network."""
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILES = ("js/market-data.js", "js/cape-data.js", "data/market-data.json")
REAL = {}
for name in FILES:
    with open(os.path.join(ROOT, name), encoding="utf-8", newline="") as fh:
        REAL[name] = fh.read()
MARKET, CAPE, JSON = FILES
KEY = {MARKET: "market", CAPE: "cape", JSON: "json"}   # what case() calls them
fails = 0


def case(label, accepted=False, **changed):
    global fails
    with tempfile.TemporaryDirectory() as folder:
        for name in FILES:
            path = os.path.join(folder, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8", newline="") as fh:
                fh.write(changed.get(KEY[name], REAL[name]))
        run = subprocess.run([sys.executable, "-I", os.path.join(ROOT, "tools", "only_data.py"), folder],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    said = run.stderr.decode()
    good = run.returncode == 0 if accepted else run.returncode == 1 and said.startswith("FATAL: ") and "Traceback" not in said
    print("  %s: %s" % ("ok" if good else "FAIL", label))
    fails += not good


def swap(name, old, new):
    assert REAL[name].count(old) >= 1, old
    return REAL[name].replace(old, new, 1)


case("the site's real files pass", accepted=True)
case("code after the data is refused", market=REAL[MARKET] + "alert(1)\n")
case("code before the data is refused", market="alert(1);\n" + REAL[MARKET])
case("a second statement is refused", market=swap(MARKET, "};", "};alert(1);"))
case("a call among the numbers is refused", market=swap(MARKET, "[1871", "[alert(1),1871"))
case("a getter is refused", market=swap(MARKET, '"meta"', 'get meta(){alert(1)},"meta"'))
for label, end in (("a carriage return", "\r"), ("U+2028", "\u2028"), ("U+2029", "\u2029")):
    case("a comment that %s ends early is refused" % label, market="// x" + end + "alert(1)\n" + REAL[MARKET])
case("NaN is refused", market=swap(MARKET, "[1871", "[NaN"))
case("another variable is refused", market=swap(MARKET, "self.SWR_DATA", "self.SWR_CAPE"))
case("a changed last line of the CAPE file is refused", cape=swap(CAPE, "capeAnnual;\n", "capeAnnual;alert(1)\n"))
case("a missing last line of the CAPE file is refused", cape=REAL[CAPE][:REAL[CAPE].rindex("if (typeof")])
case("a .json file that isn't JSON is refused", json="alert(1)")
case("endless nesting is refused", market="self.SWR_DATA = " + "[" * 200000 + ";\n")
case("a huge file is refused", market="//" + "x" * (3 * 1024 * 1024) + "\n" + REAL[MARKET])
case("an empty file is refused", market="")

print("ONLY DATA: %s" % ("%d FAILED" % fails if fails else "all checks passed"))
sys.exit(1 if fails else 0)
