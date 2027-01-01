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


print("== a new year waits until every series has its figure ==")
check([fd.parse_pct(t) for t in ("5.00%", "", "-", "NA", "N/A", "#N/A", "TBD", "1e999", "nan")] == [0.05] + [None] * 8,
      "a cell without a number is a missing figure, whatever it says instead")


def usable(gaps=(), no_cpi=(), first=2023, last=2026, published_to=2025):
    """usable_years() on a full table for first..last, minus gaps {(series, year)} and CPI years."""
    ys = list(range(first, last + 1))
    table = {k: [None if (k, y) in gaps else 0.05 for y in ys] for k in fd.COLS}
    use, waits = fd.usable_years(ys, table, {y: 0.03 for y in ys if y not in no_cpi}, published_to)
    return [ys[i] for i in use], waits


check(usable() == ([2023, 2024, 2025, 2026], {}), "a complete new year is used")
check(all(usable({(k, 2026)}) == ([2023, 2024, 2025], {2026: k}) for k in fd.COLS), "2026 without any one of the %d series is left out" % len(fd.COLS))
check(usable({("cash", 2026), ("reit", 2026)})[1] == {2026: "cash, reit"}, "...and the log can say what it waits for")
check(usable(no_cpi={2026}) == ([2023, 2024, 2025], {2026: "a final December CPI"}), "2026 without a final December CPI waits as before")
check(usable({("gold", 2026)}, last=2027) == ([2023, 2024, 2025], {2026: "gold", 2027: "the year before it"}),
      "a later year can't be used before it, which would leave a gap")
check(usable({("gold", 2025)})[0] == [2023, 2024, 2025, 2026],
      "a year the site already has is NOT left out when it loses a figure (so the history check stops the run)")
check(passes(span(2025), date(2027, 1, 20)) and cur(2025, date(2027, 1, 20)) == "ok",
      "while 2026 waits in January, the data through 2025 is accepted, and the site shows no notice about it")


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
w["price"][(1917, 1)], w["price"][(1917, 12)], w["price"][(1918, 1)] = 9.57, 6.80, 7.21
w["dividend"][(1917, 1)], w["dividend"][(1917, 12)] = 0.57, 0.69
w["cpi"][(1917, 1)], w["gs10"][(1917, 1)] = 12.8, 4.05
price, dividend, cpi_jan, tnx = fd.extension_inputs(w)
check(price[1917] == 9.57 and cpi_jan[1917] == 12.8 and tnx[1917] == 4.05,
      "the reconstruction takes January price, CPI and 10-year yield")
check(dividend[1917] == 0.69, "...and what the index paid in that year: the 12-month total in DECEMBER's row")
check(2025 in dividend and 2026 not in dividend and 2026 in price and 2027 not in price,
      "...never from the provisional newest rows")


print("== a year's stock return is measured against the money put in ==")
# Until December 2026 the dividend was divided by the price at the END of the year,
# which made bad years look better than they were: 1917 came out at -14.5%.
check(abs(fd.stock_total_return(100.0, 50.0, 5.0) - -0.45) < 1e-12,
      "a share that halves and pays 5 on 100 lost 45% (dividing by the year-end price made it 40%)")
check(abs(fd.stock_total_return(100.0, 200.0, 5.0) - 1.05) < 1e-12, "...one that doubles and pays 5 made 105%")
check(fd.build_extension(price, dividend, cpi_jan, tnx)["stocks"][1917] == -0.174504,
      "1917 by hand: bought at 9.57, paid 0.69, worth 7.21 a year later: 7.90 / 9.57 = -17.4504%")
with open(os.path.join(os.path.dirname(HERE), "data", "market-data.json"), encoding="utf-8") as fh:
    doc_s = json.load(fh)
check(doc_s["stocks"][doc_s["years"].index(1917)] == -0.174504, "...and that is what the committed data carries for 1917")


print("== history already shipped must come out the same ==")
yrs = list(range(fd.EXT_FIRST, 1931))
n_pre = 1928 - fd.EXT_FIRST                       # years before Damodaran's series begin
dam_only = lambda v: [None] * n_pre + [v] * (len(yrs) - n_pre)
base = {"years": yrs, "stocks": [0.05] * len(yrs), "bonds": [0.03] * len(yrs), "inflation": [0.02] * len(yrs),
        "cash": dam_only(0.01), "gold": dam_only(0.04), "corp": dam_only(0.035),
        "reit": dam_only(0.06), "smallcap": dam_only(0.08)}
ser = {k: list(base[k]) for k in fd.COLS}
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
    i3[yrs.index(1909)] += 0.0003
    check(guard(ser, i3), "a 0.03pp difference (a source printing more decimals) passes")
    i4 = list(base["inflation"])
    i4[yrs.index(1909)] += 0.001
    check(not guard(ser, i4), "0.10pp now stops it: the shipped data is Shiller's own, so multpl's rounding allowance is gone")
    s3 = {k: list(v) for k, v in ser.items()}
    s3["cash"][yrs.index(1929)] = 0.02
    check(not guard(s3, list(base["inflation"])),
          "a Damodaran series changed in a shipped year stops the run too (a revision is accepted by a person)")
    s4 = {k: list(v) for k, v in ser.items()}
    for y in (1929, 1930):                        # the review's attack: +1.5pp, sparing the pinned 1928
        s4["stocks"][yrs.index(y)] += 0.015
    check(not guard(s4, list(base["inflation"])), "+1.5pp on Damodaran's stock years (the attack the review ran) stops it")
    check(guard({k: v + [0.07] for k, v in ser.items()}, list(base["inflation"]) + [0.03], years=yrs + [1931]),
          "a year that is new today has no baseline and passes")
    check(fd.last_published(path) == 1930 and fd.last_published(path + ".none") == fd.BASELINE_LAST,
          "the last published year is read from the shipped data")

    # Real estate in the newest shipped year is an estimate when it first appears.
    def moved(key, year, by, years=yrs):
        """What history_unchanged() reports as let through, or None if it stops the run."""
        bent = {k: v + [0.07] * (len(years) - len(yrs)) for k, v in ser.items()}
        bent[key][yrs.index(year)] += by
        said = io.StringIO()
        try:
            with contextlib.redirect_stdout(said):
                got = fd.history_unchanged(years, bent, base["inflation"] + [0.03] * (len(years) - len(yrs)), path=path)
        except SystemExit:
            return None
        return got if said.getvalue().count("[REVISED]") == len(got) else "not in the log"
    newer = yrs + [1931]                               # the update that brings the next year, too
    check(moved("reit", 1930, -0.0164, newer) == ["reit 1930: now +4.36%, shipped +6.00%"],
          "real estate's newest year 1.64pp lower (2022's revision, the largest seen) passes, and the log says so")
    check(moved("reit", 1930, 0.0199) and moved("reit", 1930, 0.0201) is None and moved("reit", 1930, -0.0201) is None,
          "...up to 2pp either way, and no further")
    check(moved("reit", 1929, 0.005) is None and moved("reit", 1929, 0.005, newer) is None, "...not in an older year")
    check(all(moved(k, 1930, 0.001, newer) is None for k in fd.COLS if k != "reit"), "...and not in any other series")
    check(moved("reit", 1930, 0.0004) == [], "a difference within the usual tolerance is not called a revision")
    both = {k: list(v) for k, v in ser.items()}
    both["reit"][-1] += 0.01
    both["cash"][yrs.index(1929)] += 0.01
    check(not guard(both, list(base["inflation"])), "a revision that is let through doesn't hide another change")


print("== every year inside a plausible range ==")
# The newest year has no shipped value for history_unchanged to hold it to, so a
# slipped decimal there is caught by the per-series ranges in sanity().
with open(os.path.join(os.path.dirname(HERE), "data", "market-data.json"), encoding="utf-8") as fh:
    doc_r = json.load(fh)
yrs_r, infl_r = doc_r["years"], list(doc_r["inflation"])
ser_r = {k: list(doc_r[k]) for k in fd.COLS}


def sane(series, inflation):
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            fd.sanity(yrs_r, series, inflation, date(2026, 12, 9))
        return True
    except SystemExit:
        return False


check(sane(ser_r, infl_r), "the committed dataset sits inside every range (record years included)")
for label, key, year, value in (("stocks +230% in the newest year (a slipped decimal)", "stocks", yrs_r[-1], 2.3),
                                ("gold's 1979 +126.55% read as +1,266%", "gold", 1979, 12.655),
                                ("a -95% bond year", "bonds", 1990, -0.95)):
    bent = {k: list(v) for k, v in ser_r.items()}
    bent[key][yrs_r.index(year)] = value
    check(not sane(bent, infl_r), "stops the run: %s" % label)
without = lambda k: {n: v[:-1] + [None] if n == k else list(v) for n, v in ser_r.items()}
check(not any(sane(without(k), infl_r) for k in fd.COLS), "stops the run: the newest year without any one of its figures")
bent = {n: list(v) for n, v in ser_r.items()}
bent["gold"][yrs_r.index(1900)] = 0.0
check(not sane(bent, infl_r), "stops the run: a gold figure for 1900, where there is none")
bent_i = list(infl_r)
bent_i[-1] = 2.68
check(not sane(ser_r, bent_i), "stops the run: the newest inflation read as +268%")


print("== CAPE history already shipped must come out the same ==")
cyrs = list(range(1871, 2026))
cbase = {"years": cyrs, "capeAnnual": [None] * 10 + [15.0 + (i % 20) for i in range(len(cyrs) - 10)]}
cser = list(cbase["capeAnnual"])
with tempfile.TemporaryDirectory() as tmp:
    cpath = os.path.join(tmp, "cape-data.json")
    with open(cpath, "w") as fh:
        json.dump(cbase, fh)

    def cguard(vals, accept=False):
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                fc.cape_history_unchanged(cyrs, vals, path=cpath, accept=accept)
            return True
        except SystemExit:
            return False
    check(cguard(cser), "an identical CAPE series passes")
    c2 = list(cser)
    c2[cyrs.index(1950)] *= 1.02
    check(not cguard(c2), "a 1950 CAPE 2% off stops the run")
    check(cguard(c2, accept=True), "...unless the change is accepted on purpose")
    c3 = list(cser)
    c3[cyrs.index(2024)] *= 1.02
    check(cguard(c3), "the newest %d years may still move (Shiller revises recent earnings)" % fc.CAPE_REVISABLE_YEARS)
    c4 = list(cser)
    c4[cyrs.index(1885)] *= 1.004
    check(cguard(c4), "a 0.4% difference (rounding) passes")
    c5 = [v * 0.93 if v is not None and y < 2010 else v for y, v in zip(cyrs, cser)]
    check(not cguard(c5), "every pre-2010 CAPE lowered 7% -- inside the anchors' slack -- stops it")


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
ratio, std_fresh, better_fresh = 0.8776, 39.37, 34.55


def pick(ern, fym=(2026, 11)):
    with contextlib.redirect_stdout(io.StringIO()):
        return fc.pick_current(ern, ratio, std_fresh, better_fresh, fym, today)


up = {"asOf": today, "cape1": 45.28, "cape2": 40.66}   # the market 15% above Shiller's figure
used, src, as_of, std_ref = pick(up, fym=(2026, 9))    # ...whose newest row is two months old
check(src.startswith("ERN") and used == 40.66 and std_ref == 45.28,
      "a 15% market move over the two months since Shiller's newest row still takes ERN's fresh value")
check(used < std_ref and 0.7 < used / std_ref < 0.95,
      "...and the shipped checks compare it with his same-day standard (%.3f), not Shiller's older one (%.3f)"
      % (used / std_ref, used / std_fresh))
# How far ERN's level may sit from Shiller's grows with the age of Shiller's
# newest row. A flat 30% let a wrong (or tampered) sheet move today's CAPE that
# far even when Shiller's figure was current.
check(pick(up)[1].startswith("computed"),
      "but 15% away from Shiller's figure for the same month falls back (allowance 10%)")
check(pick({"asOf": today, "cape1": 29.5, "cape2": 26.48})[1].startswith("computed"),
      "a sheet moved 25% lower, adjustment intact, falls back while Shiller's figure is current")
allow = [fc.level_gap_allowed(f, today) for f in ((2026, 11), (2026, 9), (2025, 1))]
check(abs(allow[0] - 0.10) < 1e-12 and abs(allow[1] - 0.20) < 1e-12 and abs(allow[2] - 0.30) < 1e-12,
      "the allowance is 10%%, plus 5 points a month, at most 30%% (%s)" % ", ".join("%.0f%%" % (a * 100) for a in allow))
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
