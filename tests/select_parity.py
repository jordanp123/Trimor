#!/usr/bin/env python3
"""The choice fields a share link can set must agree between index.html and ui.js,
and so must the strategies that a spending floor and ceiling count for, and the
measured figures that the Help text and a note under the results both quote.

ui.js resets any value outside SELECT_OPTIONS to the field's default, because a
value a <select> doesn't offer used to leave it blank while the run quietly used
a fallback (strategy "x" ran constant-dollar on a spending amount nobody could
see). That reset is only as good as the list: an <option> added to index.html
but not to SELECT_OPTIONS would be wiped from every share link, and one in the
list but not the page would let a link through to a blank dropdown again.

Pure stdlib. Run from anywhere: python3 tests/select_parity.py
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
html = open(os.path.join(ROOT, "index.html"), encoding="utf-8").read()
ui = open(os.path.join(ROOT, "js", "ui.js"), encoding="utf-8").read()
fails = []


def check(cond, msg):
    print(("  ok: " if cond else "  FAIL: ") + msg)
    if not cond:
        fails.append(msg)


block = re.search(r"const SELECT_OPTIONS = \{(.*?)\};", ui, re.S)
check(block is not None, "ui.js defines SELECT_OPTIONS")
lists = {}
if block:
    for name, body in re.findall(r"(\w+):\s*\[([^\]]*)\]", block.group(1)):
        lists[name] = re.findall(r'"([^"]*)"', body)

persist = re.search(r"const PERSIST = \[(.*?)\];", ui, re.S)
persisted = set(re.findall(r'"(\w+)"', persist.group(1))) if persist else set()

for name, values in sorted(lists.items()):
    check(name in persisted, "%s is a share-link field (in PERSIST)" % name)
    check(len(values) == len(set(values)) and values, "%s lists each value once" % name)
    sel = re.search(r'<select[^>]*\bid="%s"[^>]*>(.*?)</select>' % name, html, re.S)
    if sel:
        page = re.findall(r'<option[^>]*\bvalue="([^"]*)"', sel.group(1))
        check(sorted(page) == sorted(values),
              "%s: ui.js %s == index.html %s" % (name, values, page))
        default = [v for v, rest in re.findall(r'<option[^>]*\bvalue="([^"]*)"([^>]*)>', sel.group(1))
                   if "selected" in rest] or page[:1]
        check(default[0] in values, "%s: the page's default (%s) is an allowed value" % (name, default[0]))
    else:
        hidden = re.search(r'<input[^>]*\bid="%s"[^>]*\bvalue="([^"]*)"' % name, html)
        check(hidden is not None and hidden.group(1) in values,
              "%s: hidden input's default %s is an allowed value" % (name, hidden.group(1) if hidden else None))

# Every persisted <select> must be covered, or a link could still blank it.
for name in sorted(persisted):
    if re.search(r'<select[^>]*\bid="%s"' % name, html):
        check(name in lists or name == "longevity",
              "share-link dropdown %s is covered by SELECT_OPTIONS (or longevity's own list)" % name)

# A spending floor and ceiling count only while their fields are on show. hasBounds()
# says so for the run, the strat- classes on their row for the page.
used = re.search(r"const hasBounds = \(strategy\) => (\[[^\]]*\])\.indexOf\(strategy\) >= 0;", ui)
used = set(re.findall(r'"(\w+)"', used.group(1))) if used else set()
rows = re.split(r'(?=<div class="[^"]*\bstrat\b)', html)
shown = {name: [set(re.findall(r"\bstrat-(\w+)", re.match(r'<div class="([^"]*)"', row).group(1)))
                for row in rows[1:] if 'id="%s"' % name in row] for name in ("spendFloor", "spendCeiling")}
check(used and all(where == [used] for where in shown.values()),
      "the spending floor and ceiling count where they are on show (%s)" % ", ".join(sorted(used)))
check(used <= set(lists.get("strategy", [])), "and those are all strategies the page offers")

# How much one more year can raise a success rate is measured once (tests/test_core.js
# pins it) and quoted twice: in the note under the results and in the Help text.
note = {name: (safe, worst) for name, safe, worst in
        re.findall(r"^\s+(vpw|guyton): \{ why: .*, safe: (\d+), worst: (\d+) \},$", ui, re.M)}
said = re.search(r"up to about (\d+) points higher \(VPW with a floor\) or (\d+) \(Guyton-Klinger\) where success "
                 r"was 90% or more, and up to about (\d+) points \(VPW with a floor\) or (\d+) \(Guyton-Klinger\)", html)
check(said is not None and note == {"vpw": (said[1], said[3]), "guyton": (said[2], said[4])},
      "the note under the results and the Help text quote the same length effect (%s)" % note)

print("\nSELECT PARITY: " + ("all checks passed" if not fails else "%d FAILED" % len(fails)))
sys.exit(1 if fails else 0)
