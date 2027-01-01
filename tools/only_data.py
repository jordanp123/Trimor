#!/usr/bin/env python3
"""only_data.py DIR -- refuse the fetchers' output unless it is data, and the data expected.

The download checks its own figures, but a download that was taken over can skip that. So
the files it leaves are checked here, by the checkout's signed copy of the rules, after
the download has ended. Nothing in them is trusted:

- js/market-data.js and js/cape-data.js run as scripts in every visitor's browser. Each
  must be comment lines, one assignment of plain JSON, and (CAPE) one fixed last line.
- They must hold the expected lists of numbers and no others, every year must be there,
  and every figure already published must come out the same (fetch_data.py and
  fetch_cape.py say what "the same" is). The data in the checkout is what they are
  compared with.

What can't be known here: whether a figure is right that was never published before.
Those (the newest year, today's CAPE, the last few years' CAPE) only have to lie inside
the range of what is plausible. Nor are the texts in the files checked; the page shows
them as plain text.

Prints one line that sums up the check, and one for each figure that was let through
although it changed.
"""
import contextlib
import io
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True      # leave nothing behind in the checkout
sys.path.insert(0, HERE)            # (python3 -I doesn't look there by itself)
import fetch_cape  # noqa: E402  (both for their rules only: importing them fetches nothing)
import fetch_data  # noqa: E402

LIMIT = 2 * 1024 * 1024
MARKET, CAPE, PLAIN = "js/market-data.js", "js/cape-data.js", "data/market-data.json"
TAIL = ("if (typeof self !== 'undefined' && self.SWR_DATA) "
        "self.SWR_DATA.cape = self.SWR_CAPE.capeAnnual;\n")


def no_constant(name):
    raise ValueError("%s is not a number" % name)


def number(text):
    value = float(text)
    if not math.isfinite(value):    # 1e999
        no_constant(text)
    return value


def names(pairs):
    """An object. In a browser, "__proto__" isn't a name like any other."""
    value = dict(pairs)
    if len(value) != len(pairs) or "__proto__" in value:
        raise ValueError("a name is used twice, or is __proto__")
    return value


def plain_json(text):
    value = json.loads(text, parse_constant=no_constant, parse_float=number, object_pairs_hook=names)
    if not isinstance(value, dict):
        raise ValueError("not an object")
    return value


def read(path, name=None, tail=""):
    """The object in a data file, or ValueError if there is anything else in it."""
    with open(path, "rb") as fh:
        raw = fh.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError("too large")
    text = raw.decode("utf-8")
    if name is None:
        return plain_json(text)
    # JavaScript also ends a // comment at these three, Python's split("\n") doesn't.
    if any(c in text for c in "\r\u2028\u2029"):
        raise ValueError("unexpected line ending")
    at = 0
    while text.startswith("//", at):
        at = text.find("\n", at) + 1 or len(text)
    text = text[at:]
    start, end = "self.%s = " % name, ";\n" + tail
    if not (text.startswith(start) and text.endswith(end)):
        raise ValueError("not a single assignment to self." + name)
    return plain_json(text[len(start):-len(end)])


def need(good, problem):
    if not good:
        raise ValueError(problem)


def is_number(v, low, high):
    return type(v) in (int, float) and low < v < high    # (True is an int, but not of that type)


def check_shape(doc, lists, others=()):
    """Exactly these names; each list as long as the years, with only numbers and nulls."""
    need(set(doc) == {"meta", "years", *lists, *others}, "other names than expected")
    need(all(isinstance(doc[k], dict) for k in ("meta", *others)), "meta is not an object")
    years = doc["years"]
    need(isinstance(years, list) and all(type(y) is int for y in years), "the years are not whole numbers")
    for k in lists:
        need(isinstance(doc[k], list) and len(doc[k]) == len(years), "%s is not one figure a year" % k)
        need(all(v is None or is_number(v, -1000, 1000) for v in doc[k]), "%s holds something other than figures" % k)


def check_market(doc):
    """What the download checks in its own figures, once more. Returns what was let through."""
    check_shape(doc, ["inflation", *fetch_data.COLS])
    years, inflation, series = doc["years"], doc["inflation"], {k: doc[k] for k in fetch_data.COLS}
    need(all(good for _, good in fetch_data.span_checks(years)), "it doesn't cover the years it should")
    need(None not in inflation + series["stocks"] + series["bonds"], "a year is without stocks, bonds or inflation")
    fetch_data.sanity(years, series, inflation)
    fetch_data.cpi_anchors(years, inflation)
    return fetch_data.history_unchanged(years, series, inflation, path=published("market-data.json"))


def check_cape(doc, years):
    check_shape(doc, ["capeAnnual"], ["latest"])
    need(doc["years"] == years, "its years are not those of the market data")
    first = years.index(1881)
    cape, latest = doc["capeAnnual"], doc["latest"]
    need(all(v is None for v in cape[:first]) and all(is_number(v, 3, 80) for v in cape[first:]),
         "a year's CAPE is missing or out of range")
    standard, better, ern = (latest.get(k) for k in ("standardCape", "betterCape", "ernCape1"))
    need(is_number(standard, 5, 80) and is_number(better, 5, 80) and is_number(latest.get("ratio"), 0.7, 0.95),
         "today's CAPE is missing or out of range")
    if ern is not None:
        need(is_number(ern, standard * (0.99 - fetch_cape.ERN_MAX_LEVEL_GAP), standard * (1.01 + fetch_cape.ERN_MAX_LEVEL_GAP)),
             "the two figures for today's CAPE are too far apart")
    # (Both are rounded, hence the third decimal.)
    need(0.699 < better / (ern or standard) < 0.951, "today's adjusted CAPE doesn't fit the standard one")
    fetch_cape.cape_history_unchanged(years, cape, path=published("cape-data.json"))


def published(name):
    path = os.path.join(os.path.dirname(HERE), "data", name)
    need(os.path.isfile(path), "there is no %s in the checkout to compare it with" % path)
    return path


def main(folder):
    found = {}
    for file, *how in ((MARKET, "SWR_DATA"), (CAPE, "SWR_CAPE", TAIL), (PLAIN,)):
        try:
            found[file] = read(os.path.join(folder, file), *how)
        except (ValueError, OSError, RecursionError) as e:
            sys.exit("FATAL: %s holds something other than data: %s" % (file, e))
    said = io.StringIO()
    file = MARKET
    try:
        # What these print was printed before, by the download. It matters if they refuse.
        with contextlib.redirect_stdout(said):
            moved = check_market(found[MARKET])
            file = PLAIN
            need(found[PLAIN] == found[MARKET], "it is not the same data as in %s" % MARKET)
            file = CAPE
            check_cape(found[CAPE], found[MARKET]["years"])
    except (ValueError, SystemExit, RecursionError) as e:
        print("".join(line + "\n" for line in said.getvalue().splitlines() if "[FAIL]" in line), end="", file=sys.stderr)
        sys.exit("FATAL: %s holds other figures than it should: %s" % (file, e))
    years = found[MARKET]["years"]
    print("data: %d-%d, checked again after the download" % (years[0], years[-1]))
    for line in moved:
        print("data: revised by its source, and let through: %s" % line)


if __name__ == "__main__":
    main(sys.argv[1])
