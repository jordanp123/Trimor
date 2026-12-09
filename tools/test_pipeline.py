#!/usr/bin/env python3
"""The data pipeline must survive the calendar, and its source.

Every January a new year of returns is published. The pipeline's sanity checks
once pinned the final year ("ends 2025", "year count == 155"), so the day the
2026 row appeared every nightly run -- and with it every deploy -- would have
aborted. Nothing in the suite could see that, because nothing ran the checks
against any date but today's. These do: the rules are exercised on the dates
that matter (late December, mid-January, March, years ahead), with no network.

The rules for reading Robert Shiller's workbook are exercised the same way, on
synthetic sheets: finding the current upload, refusing a changed layout,
keeping his provisional newest months out of the inflation series, refusing a
download that rewrites history already shipped, and computing the "better
CAPE" identically from nominal or real earnings.

Pure stdlib. Run from anywhere: python3 tools/test_pipeline.py
"""
import contextlib
import io
import json
import os
import sys
import tempfile
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fetch_data as fd  # noqa: E402  (after the path tweak, deliberately)
import fetch_cape as fc  # noqa: E402
import shiller  # noqa: E402

fails = []


def check(cond, msg):
    print(("  ok: " if cond else "  FAIL: ") + msg)
    if not cond:
        fails.append(msg)


def passes(years, today):
    return all(ok for _, ok in fd.span_checks(years, today))


def span(last, first=fd.EXT_FIRST):
    return list(range(first, last + 1))


print("== which years may ship ==")
check(passes(span(2025), date(2026, 11, 16)), "today's data (through 2025) passes today")
check(passes(span(2025), date(2027, 1, 5)), "early January, before the new year is published: last year's data still passes")
check(passes(span(2026), date(2027, 1, 20)), "mid-January, 2026 published: accepted with nobody editing the pipeline")
check(passes(span(2029), date(2030, 2, 1)) and passes(span(2030), date(2031, 2, 1)) and passes(span(2040), date(2041, 6, 1)),
      "and so on through 2030 and beyond")
check(not passes(span(2026), date(2026, 12, 31)), "a year still in progress is refused (its partial return would run as a full year)")
check(not passes(span(2027), date(2027, 6, 1)), "...at any point in that year")
check(not passes(span(2024), date(2026, 11, 16)), "a dataset that lost its newest year is refused")
check(not passes(span(2025, 1872), date(2026, 11, 16)), "a dataset that no longer starts in 1871 is refused")
check(not passes(span(1990) + span(2025, 1992), date(2026, 11, 16)), "a gap in the years is refused")
check(not passes([], date(2026, 11, 16)), "an empty dataset is refused")

print("== is the newest year the one we should have? (advisory) ==")
cur = lambda last, today: fd.currency_check(span(last), today)["status"]
check(cur(2025, date(2026, 11, 16)) == "ok", "2025 data is current in November 2026")
check(cur(2025, date(2027, 2, 10)) == "ok", "still acceptable in February 2027, while 2026 is being published")
check(cur(2026, date(2027, 2, 10)) == "ok", "2026 data is current as soon as it arrives")
check(cur(2025, date(2027, 3, 1)) == "stale", "from March 2027, still ending in 2025 is flagged for the site to show")
check("2026" in fd.currency_check(span(2025), date(2027, 6, 1))["detail"], "...and the message names the missing year")

print("== year labels are read past 2029 ==")
head = "<tr><th>Year</th><th>S&amp;P 500 (includes dividends)</th><th>US Small cap</th><th>3-month T.Bill</th>" \
       "<th>US T. Bond (10-year)</th><th>Baa Corporate Bond</th><th>Real Estate</th><th>Gold*</th></tr>"
rows = "".join("<tr><td>%d</td>%s</tr>" % (y, "<td>5.00%</td>" * 7) for y in range(1928, 2036))
years, series = fd.parse_damodaran("<table>" + head + rows + "</table>")
check(years[0] == 1928 and years[-1] == 2035 and len(years) == 108,
      "the returns table parses every row through 2035 (got %s-%s)" % (years[0], years[-1]))
check(all(len(v) == len(years) for v in series.values()), "...with every series the same length")


def raises(fn, *args):
    """The ShillerError message fn(*args) raises, or None if it returned."""
    try:
        fn(*args)
    except shiller.ShillerError as e:
        return str(e)
    return None


print("== Shiller's workbook: finding the current upload ==")
blob = "249997aa-1eef-4237-93ec-2d319f7881ab"
link = ('<a href="//img1.wsimg.com/blobby/go/e5e77e0b-59d1-44d9-ab25-4763ac982e53/downloads/%s/'
        'ie_data.xls?ver=1794837439406">ie_data.xls</a>')
url, got = shiller.workbook_url("<p>Data</p>" + link % blob + link % blob)
check(got == blob and url.startswith("https://img1.wsimg.com/") and url.endswith("/%s/ie_data.xls" % blob),
      "reads the upload's link from the page (the same link twice is fine)")
check(raises(shiller.workbook_url, link % blob + link % blob.replace("2499", "1111")) is not None,
      "two different uploads linked: refuses to guess")
for label, page in (("a page with no link", "<p>moved</p>"),
                    ("a link to another host", link.replace("img1.wsimg.com", "img1.example.com") % blob),
                    ("a link into another account", link.replace("e5e77e0b", "f5e77e0b") % blob),
                    ("a link to another file", link.replace("ie_data.xls", "Fig3-1.xls") % blob)):
    check(raises(shiller.workbook_url, page) is not None, "refuses %s" % label)


def sheet(last=(2026, 11), drop=None, swap=None, blank_cpi=None):
    """A synthetic Data sheet as {(row, col): number}: every month from January
    1871 to `last`, plausible values, and the real anchor values in place."""
    cells, row, ym = {}, 8, (1871, 1)
    while ym <= last:
        if ym != drop:
            y, m = ym
            i = row - 8
            vals = {0: y + m / 100.0, 1: 10 + i * 0.5, 2: 0.3 + i * 0.001, 3: 0.5 + i * 0.002,
                    4: 10 + i * 0.1, 5: y + (m - 0.5) / 12, 6: 4.0, 12: 15.0}
            vals.update({shiller.COLUMNS[k]: v for k, v in shiller.ANCHORS.get(ym, {}).items()})
            if ym == blank_cpi:
                del vals[4]
            if swap:
                a, b = (shiller.COLUMNS[k] for k in swap)
                vals[a], vals[b] = vals[b], vals[a]
            for c, v in vals.items():
                cells[(row, c)] = v
            row += 1
        ym = shiller._next(ym)
    return cells


print("== Shiller's workbook: reading it, and refusing a changed layout ==")
wb = shiller.from_cells(sheet())
check(wb["months"][0] == (1871, 1) and wb["months"][-1] == (2026, 11) and len(wb["months"]) == 1871,
      "a well-formed sheet reads as one monthly run, January 1871 to November 2026")
check(wb["months"][wb["months"].index((1871, 9)) + 1] == (1871, 10), "October (.1 in the date column) is month 10")
check(shiller.final_months(wb)[-1] == (2026, 8),
      "the newest %d months are provisional, so final data ends August 2026" % shiller.PROVISIONAL_ROWS)
check(wb["price"][(2000, 1)] == 1425.59 and wb["cape"][(1932, 6)] == 5.565059, "columns read by position")
z = sheet()
z[(20, 3)] = 0.0                     # the workbook writes 0 into cells it has no data for
check((1872, 1) not in shiller.from_cells(z)["earnings"], "a 0 reads as missing, not as zero earnings")
check("jump" in (raises(shiller.from_cells, sheet(drop=(1950, 6))) or ""), "a missing month is refused")
check("layout" in (raises(shiller.from_cells, sheet(swap=("dividend", "earnings"))) or ""),
      "two columns swapped: the anchors refuse it")
check("layout" in (raises(shiller.from_cells, sheet(swap=("cpi", "gs10"))) or ""), "...and CPI moved: refused")
check("lost" in (raises(shiller.from_cells, sheet(last=(2025, 6))) or ""), "a workbook that lost its newest rows is refused")
check("blank" in (raises(shiller.from_cells, sheet(blank_cpi=(1990, 3))) or ""), "a month with no CPI is refused")
check(raises(shiller.parse, b"not a workbook") is not None, "bytes that are not a workbook raise ShillerError")


print("== the newest CPI rows are provisional ==")
def wb_with(last, dec26):
    w = shiller.from_cells(sheet(last=last))
    w["cpi"][(2025, 12)], w["cpi"][(2026, 12)] = 324.054, dec26
    return w


w = wb_with((2027, 1), 333.0)        # December 2026 is the second-newest row: provisional
check(2026 not in fd.december_cpi(w), "January 2027: Shiller's December 2026 is provisional and is left out")
check(2025 in fd.december_cpi(w), "...while December 2025, long final, is kept")
check(2026 in fd.december_cpi(w, {(2026, 12): 333.0}), "...until the BLS's published figure confirms it")
check(2026 not in fd.december_cpi(w, {(2026, 12): 331.8}),
      "an estimate the BLS contradicts stays out (the year waits rather than ship a guessed inflation rate)")
check(2026 in fd.december_cpi(wb_with((2027, 3), 333.0)), "once three newer months exist it is final without the BLS")
infl = fd.dec_dec_inflation({2024: 100.0, 2025: 103.0, 2026: 104.03})
check(infl == {2025: 0.03, 2026: 0.01}, "Dec->Dec inflation from consecutive Decembers")

w = shiller.from_cells(sheet(last=(2027, 1)))     # December 2026 and January 2027 are provisional
w["price"][(1917, 1)], w["price"][(1917, 12)], w["dividend"][(1917, 12)] = 9.57, 6.80, 0.69
w["dividend"][(1917, 1)], w["cpi"][(1917, 1)], w["gs10"][(1917, 1)] = 0.57, 12.8, 4.05
price, dyield, cpi_jan, tnx = fd.extension_inputs(w)
check(price[1917] == 9.57 and cpi_jan[1917] == 12.8 and tnx[1917] == 4.05,
      "the reconstruction takes January price, CPI and 10-year yield")
check(abs(dyield[1917] - 0.69 / 6.80 * 100) < 1e-9,
      "...and the DECEMBER dividend yield of the same year (what multpl's yearly table held)")
check(2025 in dyield and 2026 not in dyield and 2026 in price and 2027 not in price,
      "...never from the provisional newest rows")


print("== history already shipped must come out the same ==")
yrs = list(range(fd.EXT_FIRST, 1931))
base = {"years": yrs, "stocks": [0.05] * len(yrs), "bonds": [0.03] * len(yrs),
        "inflation": [0.02] * len(yrs), "cash": [None] * 57 + [0.01] * 3}
ser = {k: list(base[k]) for k in ("stocks", "bonds", "cash")}
with tempfile.TemporaryDirectory() as tmp:
    path = os.path.join(tmp, "market-data.json")
    with open(path, "w") as fh:
        json.dump(base, fh)

    def guard(series, inflation, years=yrs, accept=False):
        # Quietly: the guard prints [FAIL] lines for the changes these cases make
        # on purpose, which would read as failures of the suite itself.
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                fd.history_unchanged(years, series, inflation, path=path, accept=accept)
            return True
        except SystemExit:
            return False
    check(guard(ser, list(base["inflation"])), "an identical rebuild passes")
    s2 = {k: list(v) for k, v in ser.items()}
    s2["stocks"][yrs.index(1900)] += 0.005
    check(not guard(s2, list(base["inflation"])), "a pre-1928 stock return 0.5pp off stops the run")
    check(guard(s2, list(base["inflation"]), accept=True), "...unless the change is accepted on purpose")
    i2 = list(base["inflation"])
    i2[yrs.index(1929)] += 0.004
    check(not guard(ser, i2), "inflation that changed in a shipped year stops the run")
    i3 = list(base["inflation"])
    i3[yrs.index(1909)] += 0.001
    check(guard(ser, i3), "a 0.10pp difference (multpl's rounding) passes")
    s3 = {k: list(v) for k, v in ser.items()}
    s3["cash"][yrs.index(1929)] = 0.02
    check(guard(s3, list(base["inflation"])), "Damodaran's own series are not held to it (he revises them)")
    check(guard({k: v + [0.07] for k, v in ser.items()}, list(base["inflation"]) + [0.03], years=yrs + [1931]),
          "a year that is new today has no baseline and passes")


print("== CAPE: nominal and real earnings give the same answer ==")
# The "better CAPE" math had an inverted inflation factor on its nominal-earnings
# branch, invisible while multpl supplied real earnings. Shiller's are nominal.
months = [(y, m) for y in range(1996, 2027) for m in range(1, 13)]
C = {ym: 150.0 * 1.0025 ** i for i, ym in enumerate(months)}
P = {ym: 600.0 * 1.006 ** i for i, ym in enumerate(months)}
En = {ym: 30.0 * 1.004 ** i for i, ym in enumerate(months)}
Yd = {ym: 1.8 for ym in months}
Er = {ym: En[ym] * C[months[-1]] / C[ym] for ym in months}   # the same earnings in present dollars
cn, _ = fc.standard_cape(months, P, En, C, False)
cr, _ = fc.standard_cape(months, P, Er, C, True)
Gn = fc.reinvestment_index(months, P, En, Yd, C, False)
Gr = fc.reinvestment_index(months, P, Er, Yd, C, True)
check(all(abs(cn[k] / cr[k] - 1) < 1e-9 for k in cn), "standard CAPE: identical either way")
check(all(abs(Gn[k] / Gr[k] - 1) < 1e-9 for k in months), "retained-earnings index: identical either way")
ti = len(months) - 1
bn, br = fc.better_cape(months, P, En, C, False, Gn, ti), fc.better_cape(months, P, Er, C, True, Gr, ti)
check(bn is not None and abs(bn / br - 1) < 1e-9, "better CAPE: identical either way (%.4f vs %.4f)" % (bn, br))
check(bn < cn[months[-1]], "...and below the standard CAPE, ERN's direction")


print("== CAPE: ERN's fresh figure against Shiller's older one ==")
# Shiller's newest row can be weeks older than ERN's sheet (multpl's figures were
# daily). Comparing his fresh value with Shiller's older one read every market
# move in between as disagreement -- and, past 0.95 on the shipped/standard
# ratio, stopped the deploy. November 2026 figures: ours 0.8776 = 34.55 / 39.37.
today = date(2026, 11, 30)
ratio, std_fresh, better_fresh, fym = 0.8776, 39.37, 34.55, (2026, 11)


def pick(ern):
    with contextlib.redirect_stdout(io.StringIO()):
        return fc.pick_current(ern, ratio, std_fresh, better_fresh, fym, today)


up = {"asOf": today, "cape1": 45.28, "cape2": 40.66}   # the market 15% higher than at Shiller's upload
used, src, as_of, std_ref = pick(up)
check(src.startswith("ERN") and used == 40.66 and std_ref == 45.28,
      "a 15% market move since Shiller's upload still takes ERN's fresh value")
check(used < std_ref and 0.7 < used / std_ref < 0.95,
      "...and the shipped checks compare it with his same-day standard (%.3f), not Shiller's older one (%.3f)"
      % (used / std_ref, used / std_fresh))
for label, ern in (("a typo in CAPE.2 (adjustment 0.63 vs ours 0.88)", {"asOf": today, "cape1": 37.3, "cape2": 23.48}),
                   ("both figures half again too high", {"asOf": today, "cape1": 55.95, "cape2": 50.22}),
                   ("a sheet 60 days old", {"asOf": date(2026, 10, 1), "cape1": 37.3, "cape2": 33.48}),
                   ("CAPE.2 above CAPE.1", {"asOf": today, "cape1": 33.0, "cape2": 34.0}),
                   ("no sheet at all", None)):
    used, src, _, std_ref = pick(ern)
    check(src.startswith("computed") and used == better_fresh and std_ref == std_fresh,
          "falls back to the computed value on %s" % label)
check(pick({"asOf": today, "cape1": 37.3, "cape2": 33.48})[1].startswith("ERN"),
      "and takes ERN's figure on the real November 2026 sheet (37.3 / 33.48)")

print("== a flaky source: an optional one degrades, a required one stops ==")
# Both fetchers, driven through a stand-in opener (no network): a response cut
# short mid-transfer (http.client.IncompleteRead is not an OSError, and used to
# escape the retry loop as a traceback), and an oversized response.
import http.client  # noqa: E402


class _Resp:
    def __init__(self, body=b"", exc=None):
        self.body, self.exc = body, exc

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self, n=-1):
        if self.exc:
            raise self.exc
        return self.body


class _Opener:
    def __init__(self, resp):
        self.resp, self.calls = resp, 0

    def open(self, req, timeout=None):
        self.calls += 1
        return self.resp


class _NoSleep:
    @staticmethod
    def sleep(s):
        pass


def fetch_with(mod, resp, optional):
    """(result, exited, opener calls) of mod.fetch against a canned response."""
    saved = mod._OPENER, mod.time
    mod._OPENER, mod.time = _Opener(resp), _NoSleep
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            got = mod.fetch("https://example.invalid/x", "never-written.tmp", True, optional=optional)
        return got, False, mod._OPENER.calls
    except SystemExit:
        return None, True, mod._OPENER.calls
    finally:
        mod._OPENER, mod.time = saved


cut = _Resp(exc=http.client.IncompleteRead(b"partial"))
for mod, name in ((fd, "fetch_data"), (fc, "fetch_cape")):
    res, exited, calls = fetch_with(mod, cut, optional=True)
    check(res is None and not exited and calls == mod.FETCH_RETRIES,
          "%s: a response cut short is retried (%d tries), then an optional source is skipped" % (name, calls))
    res, exited, _ = fetch_with(mod, cut, optional=False)
    check(exited, "%s: ...and a required one stops the run cleanly" % name)
huge = _Resp(body=b"x" * (fc.MAX_FETCH_BYTES + 1))
res, exited, _ = fetch_with(fc, huge, optional=True)
check(res is None and not exited, "fetch_cape: an oversized optional source (ERN's sheet) is skipped, not fatal")
res, exited, _ = fetch_with(fc, huge, optional=False)
check(exited, "fetch_cape: an oversized required source still stops the run")


print("== the committed dataset passes its own rules ==")
with open(os.path.join(os.path.dirname(HERE), "data", "market-data.json"), encoding="utf-8") as fh:
    doc = json.load(fh)
check(passes(doc["years"], date.today()), "data/market-data.json (%d-%d) passes today" % (doc["years"][0], doc["years"][-1]))
check(len(doc["years"]) == doc["years"][-1] - doc["years"][0] + 1, "...and has one entry per year")

print("\nRESULT: %s" % ("all passed" if not fails else "%d FAILED" % len(fails)))
sys.exit(1 if fails else 0)
