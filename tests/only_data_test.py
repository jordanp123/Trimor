#!/usr/bin/env python3
"""tools/only_data.py: the site's real data files pass. A file with anything that a browser
would run, however it is slipped in, is refused, and so are false figures, which a download
that was taken over could leave without its own checks ever running. The same goes for the
data that the site has already, which a run without a good download uses. No network."""
import json
import os
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILES = ("js/market-data.js", "js/cape-data.js", "data/market-data.json")
REAL = {}
for name in FILES:
    with open(os.path.join(ROOT, name), encoding="utf-8", newline="") as fh:
        REAL[name] = fh.read()
MARKET, CAPE, JSON = FILES
KEY = {MARKET: "market", CAPE: "cape", JSON: "json"}   # what case() calls them
START = {None: "\nFATAL: ", "repository": "\nFATAL: ", "site": "\nthe data that the site has now can't be used: "}
fails = 0


def case(label, accepted=False, says="", source=None, **changed):
    """only_data.py on the real files with some `changed` must accept or refuse them, and
    its message must contain `says`. A file changed to None isn't there."""
    global fails
    with tempfile.TemporaryDirectory() as folder:
        for name in FILES:
            path = os.path.join(folder, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            if changed.get(KEY[name], "") is None:
                continue
            with open(path, "w", encoding="utf-8", newline="") as fh:
                fh.write(changed.get(KEY[name], REAL[name]))
        run = subprocess.run([sys.executable, "-I", os.path.join(ROOT, "tools", "only_data.py"), folder, *([source] if source else [])],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    said = run.stderr.decode()
    good = run.returncode == 0 if accepted else run.returncode == 1 and START[source] in "\n" + said and "Traceback" not in said
    good = good and says in run.stdout.decode() + said
    print("  %s: %s%s" % ("ok" if good else "FAIL", label, "" if good else " -- " + run.stdout.decode()[-300:] + said[-300:]))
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
case("a great many comment lines don't keep it busy", accepted=True, market="//\n" * 600000 + REAL[MARKET])

# From here on the files are well-formed, and only what they say is wrong. The market data
# is changed in both its files alike, or that alone would be the reason to refuse it.
DATA = json.loads(REAL[JSON])
YEARS = DATA["years"]
DECADES = json.loads(REAL[CAPE].split("self.SWR_CAPE = ")[1].split(";\n")[0])


def market(change, text=None):
    """Both market files after change(data), or with its JSON text passed through text()."""
    data = json.loads(REAL[JSON])
    change(data)
    plain = json.dumps(data)
    if text:
        assert text(plain) != plain
        plain = text(plain)
    return {"market": "// made by a test\nself.SWR_DATA = " + plain + ";\n", "json": plain + "\n"}


def cape(change):
    data = json.loads(json.dumps(DECADES))
    change(data)
    return {"cape": "self.SWR_CAPE = " + json.dumps(data) + ";\n" + REAL[CAPE][REAL[CAPE].rindex("if (typeof"):]}


def put(key, year, value):
    """A change that sets one figure; a function is given the figure it replaces."""
    def change(data):
        i = data["years"].index(year)
        data[key][i] = value(data[key][i]) if callable(value) else value
    return change


def every_stock_year(data):
    for i, y in enumerate(data["years"]):
        if y >= 1929 and y not in (1931, 2008):       # the years the download's own checks name
            data["stocks"][i] += 0.05


def add_year(**figures):
    def change(data):
        data["years"].append(data["years"][-1] + 1)
        for key in data:
            if key not in ("meta", "years"):
                data[key].append(figures.get(key, 0.05))
    return change


NEWEST = YEARS[-1]
OTHER = "holds other figures than it should"
case("the same figures, written differently, pass", accepted=True, **market(lambda d: None))
case("5 points more on every stock year since 1929 are refused", says="already shipped came out different", **market(every_stock_year))
case("a single older figure that changed is refused", says="bonds 1982", **market(put("bonds", 1982, lambda v: v + 0.001)))
case("so is any figure of the newest year published", says="stocks %d" % NEWEST, **market(put("stocks", NEWEST, lambda v: v + 0.01)))
case("...except real estate's, which is an estimate at first: 1.5 points pass, and it says so", accepted=True,
     says="let through: reit %d: now" % NEWEST, **market(put("reit", NEWEST, lambda v: v + 0.015)))
case("2.5 points do not", says="reit %d" % NEWEST, **market(put("reit", NEWEST, lambda v: v + 0.025)))
case("a figure that went missing is refused", says=OTHER, **market(put("gold", 1975, None)))
case("a figure where there is none is refused", says=OTHER, **market(put("gold", 1900, 0.0)))
case("a year that went missing is refused", says=OTHER, **market(lambda d: [d[k].pop() for k in d if k != "meta"]))
case("a list that is one short is refused", says="not one figure a year", **market(lambda d: d["cash"].pop()))
case("one more series is refused", says="other names", **market(lambda d: d.update(more=[0] * len(YEARS))))
case("a word, a truth value or a list instead of a figure is refused", says="other than figures", **market(put("cash", 1950, "0.01")))
case("...", says="other than figures", **market(put("cash", 1950, True)))
case("...", says="other than figures", **market(put("cash", 1950, [0.01])))
case("years that aren't whole numbers are refused", says="whole numbers", **market(lambda d: d["years"].__setitem__(3, 1874.0)))
case("a number too big for a browser is refused", says="not a number", **market(lambda d: None, lambda t: t.replace("[1871", "[1e999", 1)))
case("__proto__ is refused", says="__proto__", **market(lambda d: None, lambda t: t.replace('"meta"', '"__proto__": {}, "meta"', 1)))
case("so is a name that comes twice", says="twice", **market(lambda d: None, lambda t: t.replace('"meta"', '"gold": [], "meta"', 1)))
case("two market files that differ are refused", says=JSON, json=market(put("reit", NEWEST, lambda v: v + 0.001))["json"])
case("deep nesting is refused, wherever it is", **market(lambda d: d["meta"].update(x=json.loads("[" * 900 + "]" * 900)), lambda t: t.replace("[" * 900, "[" * 90000)))

case("a CAPE that changed is refused", says="1950", **cape(put("capeAnnual", 1950, lambda v: v * 1.02)))
case("a year without its CAPE is refused", says="missing or out of range", **cape(put("capeAnnual", NEWEST, None)))
case("a CAPE of 500 is refused", says="missing or out of range", **cape(put("capeAnnual", NEWEST, 500)))
case("CAPE years that aren't the market's are refused", says="not those of the market data", **cape(lambda d: [d["years"].pop(), d["capeAnnual"].pop()]))
for label, new in (("of 2", {"betterCape": 2}), ("far from the standard one", {"betterCape": 15}), ("that is a word", {"betterCape": "33"}),
                   ("that is missing", {"betterCape": None}), ("from two sources that disagree", {"ernCape1": 20.0, "betterCape": 17.5})):
    case("a CAPE for today %s is refused" % label, says="today's", **cape(lambda d: d["latest"].update(new)))


# The date in the files. The page goes by it when it says that its data is old.
def dated(day):
    """All three files, as if made on `day` (a date, or whatever else stands there)."""
    change = lambda d: d["meta"].update(generated=day.isoformat() if isinstance(day, date) else day)
    return dict(market(change), **cape(change))


TODAY = datetime.now(timezone.utc).date()
case("today's date passes", accepted=True, **dated(TODAY))
case("a date in the future is refused, or the page would never call its data old", says="lies in the future", **dated(TODAY + timedelta(days=2)))
case("...in the CAPE file too", says="%s %s" % (CAPE, OTHER), cape=dated(TODAY + timedelta(days=400))["cape"])
for what in (None, 20270101, "soon", "2027-02-30", "20270101", ["2027-01-01"]):
    case("%r instead of a date is refused" % (what,), says=MARKET, market=dated(what)["market"], json=dated(what)["json"])

# What the site has already, on a day without a good download: only the two .js files.
HAD = dict(source="site", json=None)
AGE = "(%d days ago), " % (TODAY - date.fromisoformat(DATA["meta"]["generated"])).days
case("the data that the site has already passes, and its age is given", accepted=True, says=AGE + "which the site had already", **HAD)
case("...also if it is newer than the repository's", accepted=True, says="(0 days ago), ", **dict(dated(TODAY), **HAD))
case("...but not if it is older", says="and the repository has it from", **dict(dated(date(2026, 1, 1)), **HAD))
case("...not even one of the two files", says=CAPE, cape=dated(date(2026, 1, 1))["cape"], **HAD)
case("...nor if it is a program", says="other than data", market="alert(1)", **HAD)
case("...nor if the repository's figures have changed since", says="bonds 1982", **dict(market(put("bonds", 1982, lambda v: v + 0.001)), **HAD))
case("...nor if it is missing", cape=None, **HAD)
case("a download without its .json file is still refused", says=JSON, json=None)
case("the repository's own data passes, and its age is given", accepted=True, says=AGE + "from the repository", source="repository")


def next_year(**figures):
    """All three files with one more year, which is complete by the time this is run."""
    out = market(add_year(**figures))
    out.update(cape(lambda d: [d["years"].append(NEWEST + 1), d["capeAnnual"].append(30.0)]))
    return out


if NEWEST + 1 < date.today().year:
    case("the next year, with all its figures, passes", accepted=True, says="1871-%d" % (NEWEST + 1), **next_year())
    case("...but not with one missing", says="every series populated", **next_year(gold=None))
    case("...or with one that can't be", says="stocks within", **next_year(stocks=2.3))
else:
    case("a year that isn't over yet is refused", says="the years it should", **next_year())

print("ONLY DATA: %s" % ("%d FAILED" % fails if fails else "all checks passed"))
sys.exit(1 if fails else 0)
