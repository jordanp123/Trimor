#!/usr/bin/env python3
"""
fetch_data.py  --  Reproducible market-data pipeline for WebSWR.

Downloads two AUTHORITATIVE, public sources and compiles them into a single
bundled data file the browser app loads. Pure Python standard library only
(urllib, html.parser, csv, json) -- no third-party packages, so there is no
dependency that could be compromised. Re-run any time and `git diff` the output
to audit exactly what changed.

Sources
-------
1. Aswath Damodaran (NYU Stern) -- annual TOTAL returns, 1928-present:
   S&P 500 (w/ dividends), US small cap, 3-mo T-Bill, 10-yr T-Bond,
   Baa corporate bond, real estate, gold.
   https://pages.stern.nyu.edu/~adamodar/New_Home_Page/datafile/histretSP.html

2. Robert Shiller's monthly workbook (shillerdata.com, ie_data.xls; see
   shiller.py) -- CPI-U (all items, NSA, as published by the BLS), monthly, for
   calendar-year (Dec->Dec) inflation; and January prices, each year's dividends
   and January 10-year yields for the 1871-1927 reconstruction. Until November
   2026 these came from multpl.com, which republished this workbook and then went
   offline.

3. The BLS's own API -- the newest CPI-U months, to confirm Shiller's newest
   December and to cross-check recent inflation (optional; never blocks).

Outputs
-------
  ../js/market-data.js    classic <script> that sets self.SWR_DATA (loads under
                          file:// AND http://, and via importScripts in a Worker)
  ../data/market-data.json  same payload as plain JSON, for diffing/auditing

Usage
-----
  python3 fetch_data.py            # use cached downloads if present, else fetch
  python3 fetch_data.py --refresh  # force re-download from the network
  python3 fetch_data.py --refresh --accept-history-change
                                   # a deliberate method change: let already-shipped
                                   # years change (commit the regenerated data with it)
"""

import http.client
import json
import math
import os
import re
import sys
import time
import urllib.request
from datetime import date
from html.parser import HTMLParser

import shiller  # local: finds, reads and checks Robert Shiller's workbook (via xls.py)

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CACHE = os.path.join(HERE, ".cache")

DAM_URL = "https://pages.stern.nyu.edu/~adamodar/New_Home_Page/datafile/histretSP.html"
# Inflation and the pre-1928 history come from Robert Shiller's workbook, read by
# shiller.py. (FRED carries the same CPI-U series, but its Akamai edge TARPITS
# non-browser TLS clients: it accepts the connection, then never replies.)

# Pre-1928 extension: annual nominal total returns reconstructed from Shiller's
# long monthly history (see extension_inputs for exactly which months).
EXT_FIRST = 1871           # earliest reconstructed year
EXT_LAST = 1927            # Damodaran takes over at 1928

# Map the Damodaran return columns we keep -> their column index + a header
# substring we assert against, so a silent layout change fails loudly.
COLS = {
    "stocks":   (1, "S&P 500"),
    "smallcap": (2, "Small cap"),
    "cash":     (3, "T.Bill"),
    "bonds":    (4, "T. Bond"),
    "corp":     (5, "Baa Corporate"),
    "reit":     (6, "Real Estate"),
    "gold":     (7, "Gold"),
}

# --- fetch hardening (may run unattended from cron; treat the network and the
# --- local machine as hostile) -------------------------------------------------
MAX_FETCH_BYTES = 8 * 1024 * 1024  # largest source is Shiller's ~1.7 MB workbook; refuse a streaming-DoS response

# Honest, non-browser User-Agent. Do NOT impersonate a browser ("Mozilla/..."):
# FRED's Akamai edge TARPITS such requests (accepts the TLS connection, then never
# replies -> read timeout) because the browser claim doesn't match a browser TLS
# fingerprint. A truthful tool UA (like curl's) is served instantly by every source.
USER_AGENT = "WebSWR-data-pipeline/1.0 (Python-urllib; reproducible market-data build)"
FETCH_RETRIES = 3


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse ALL redirects, loudly. None of our sources redirect today, so a new
    one means the source moved or is being tampered with (e.g. an https->http
    downgrade or a bounce to an internal address). Re-point the URL deliberately."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        sys.exit(f"FATAL: {req.full_url} redirected ({code}) to {newurl}; refusing to follow.")


_OPENER = urllib.request.build_opener(_NoRedirect())


def fetch(url, cache_name, refresh, optional=False, binary=False):
    """Return text of url, caching under tools/.cache ONLY (repo-local). Never a
    world-writable dir like /tmp, where any local process could plant a file the
    pipeline would silently trust.

    optional=True returns None instead of aborting: for a cross-check source,
    an outage must not block a deploy of otherwise-good data -- it downgrades
    the run to "unverified", which the site then says out loud.

    binary=True returns bytes and caches them verbatim -- decoding a .xls as
    UTF-8 would corrupt it."""
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, cache_name)
    if not refresh and os.path.exists(path):
        print(f"  [cache] {cache_name} <- {path}")
        if binary:
            with open(path, "rb") as f:
                return f.read()
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    last = None
    for attempt in range(1, FETCH_RETRIES + 1):
        print(f"  [http]  {cache_name} <- {url}" + (f"  (attempt {attempt})" if attempt > 1 else ""))
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with _OPENER.open(req, timeout=60) as r:  # TLS verified by default; keep it that way
                data = r.read(MAX_FETCH_BYTES + 1)
            if len(data) > MAX_FETCH_BYTES:
                if optional:
                    print(f"  [warn]  {cache_name} sent more than {MAX_FETCH_BYTES} bytes; ignoring.")
                    return None
                sys.exit(f"FATAL: {url} sent more than {MAX_FETCH_BYTES} bytes; refusing.")
            if binary:
                with open(path, "wb") as f:
                    f.write(data)
                return data
            raw = data.decode("utf-8", errors="replace")
            with open(path, "w", encoding="utf-8") as f:
                f.write(raw)
            return raw
        # Transient, so retried: a timeout, reset or DNS failure (OSError), and a
        # response cut short mid-transfer (http.client.IncompleteRead, which is
        # NOT an OSError and used to escape this loop as a traceback -- stopping
        # the run even when the source was an optional cross-check).
        except (OSError, http.client.HTTPException) as e:
            last = e
            if attempt < FETCH_RETRIES:
                time.sleep(2 * attempt)
    if optional:
        print(f"  [warn]  could not fetch {url}: {last!r}")
        return None
    sys.exit(f"FATAL: could not fetch {url} after {FETCH_RETRIES} attempts: {last!r}")


class TableParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows, self.cur, self.cell = [], None, None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.cur = []
        elif tag in ("td", "th"):
            self.cell = []

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            self.cur.append(re.sub(r"\s+", " ", "".join(self.cell)).strip())
            self.cell = None
        elif tag == "tr" and self.cur is not None:
            self.rows.append(self.cur)
            self.cur = None

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def parse_pct(s):
    """A percentage as a fraction; None if the cell holds no number.

    A word where a number belongs ("TBD", "#N/A") counts as missing. usable_years()
    then lets a new year wait for it, and history_unchanged() refuses it in a year that
    has been published. (It used to end the run with a traceback.)"""
    s = s.replace("%", "").replace(",", "").replace("$", "").strip()
    try:
        v = float(s)
    except ValueError:
        return None
    # float() accepts "Infinity"/"NaN"/"1e999" -- non-finite values would emit as
    # bare `inf`/`nan`, which is INVALID JS and would break the served data file.
    return round(v / 100.0, 6) if math.isfinite(v) else None


def parse_damodaran(html):
    p = TableParser()
    p.feed(html)
    # Any 1920-2099 year label. This used to stop at 2029, which would have made
    # the 2030 row vanish without an error; span_checks() below is what decides
    # which years may actually ship.
    year_re = re.compile(r"^(19[2-9]\d|20\d\d)$")

    header = next((r for r in p.rows if "S&P 500" in " ".join(r) and len(r) >= 8), None)
    if not header:
        sys.exit("FATAL: could not locate Damodaran header row")
    for key, (idx, needle) in COLS.items():
        if needle.lower() not in header[idx].lower():
            sys.exit(f"FATAL: column {idx} expected '{needle}', got '{header[idx]}' "
                     f"-- source layout changed, refusing to emit data.")

    years, series = [], {k: [] for k in COLS}
    for r in p.rows:
        if not r or not year_re.match(r[0].strip()):
            continue
        if len(r) <= max(i for i, _ in COLS.values()):
            continue
        years.append(int(r[0]))
        for key, (idx, _) in COLS.items():
            series[key].append(parse_pct(r[idx]))
    return years, series


# A December CPI-U level is one published number. Shiller copies the BLS's
# figure to three decimals, so a final value matches it to about 0.0003%.
CPI_CONFIRM_TOL = 0.0001   # 0.01%


def december_cpi(wb, bls=None):
    """{year: December CPI-U level}, final values only.

    A December counts once it is older than Shiller's provisional rows (see
    shiller.PROVISIONAL_ROWS), or as soon as the BLS's own published figure
    confirms it. The second route lets a new year in each January -- once the
    BLS has published December and Shiller's next upload carries it -- instead
    of waiting three months for the row to age. A December that is neither is
    left out, and the year it closes waits; currency_check() says so on the
    site if that runs past February.
    """
    final = set(shiller.final_months(wb))
    dec = {}
    for (y, m), v in wb["cpi"].items():
        if m != 12:
            continue
        if (y, m) in final:
            dec[y] = v
        elif bls and (y, 12) in bls and abs(v / bls[(y, 12)] - 1) <= CPI_CONFIRM_TOL:
            dec[y] = v
    return dec


def usable_years(years, series, infl, published_to):
    """(positions in `years` to use, {year: what it waits for}).

    A year needs its inflation and a figure for EVERY series. If one is missing, the
    engine leaves that asset out for the year and spreads its share over the others, so
    in a bad year 60% stocks and 40% cash would lose what 100% stocks lose. A new year
    may come out with a figure still to follow; then it waits, as does any after it.

    That goes for years after `published_to`, the last one the site already has. If
    one of those loses a figure, something is wrong: it stays in, and
    history_unchanged() stops the run.
    """
    use, waits = [], {}
    for i, y in enumerate(years):
        missing = [k for k in COLS if series[k][i] is None] + ([] if y in infl else ["a final December CPI"])
        if waits and y > published_to:
            waits[y] = "the year before it"
        elif missing and y > published_to:
            waits[y] = ", ".join(missing)
        elif y in infl:
            use.append(i)
    return use, waits


def dec_dec_inflation(dec):
    """{year: Dec->Dec inflation} for each year whose December and the one before are known."""
    return {y: round(dec[y] / dec[y - 1] - 1.0, 6) for y in dec if y - 1 in dec}


def extension_inputs(wb):
    """The yearly inputs build_extension() and crosscheck() take:
      price, cpi, tnx -- JANUARY of each year, where the year's holding starts;
      dividend        -- what the index paid during the year, in the same units as
                         its price. Shiller's column is a 12-month total, so the
                         calendar year's is the one in DECEMBER.
    Only final months are used; the reconstruction never reaches the newest rows.
    """
    final = set(shiller.final_months(wb))
    of = lambda s, month: {y: v for (y, m), v in s.items() if m == month and (y, m) in final}
    return of(wb["price"], 1), of(wb["dividend"], 12), of(wb["cpi"], 1), of(wb["gs10"], 1)


def stock_total_return(p0, p1, dividend):
    """1-year total return of a share bought at p0, worth p1 a year later, that paid
    `dividend` on the way: the definition behind Damodaran's figures too.

    The dividend is measured against p0, the money put in. Until December 2026 this
    added the December dividend YIELD, which is measured against the price at the
    END of the year. After a fall the same dividend is a bigger share of that price,
    so bad years looked better than they were (1917: -14.5% instead of -17.5%) and
    good ones worse, and the period grew by 7.9% a year instead of 7.8%.
    """
    return (p1 + dividend) / p0 - 1


def bond_total_return(y0, y1, maturity=10):
    """1-year total return of a par `maturity`-yr bond bought at yield y0 and
    repriced a year later as a (maturity-1)-yr bond at yield y1 (decimals)."""
    n = maturity - 1
    if y1 == 0:
        price_end = 1 + y0 * n
    else:
        price_end = y0 * (1 - (1 + y1) ** (-n)) / y1 + (1 + y1) ** (-n)
    return price_end + y0 - 1  # bought at par(1), received coupon y0, sold at price_end


def build_extension(price, dividend, cpi, tnx):
    """Nominal annual stock/bond returns + inflation for EXT_FIRST..EXT_LAST."""
    ext = {"stocks": {}, "bonds": {}, "inflation": {}}
    for y in range(EXT_FIRST, EXT_LAST + 1):
        if any(d.get(y) is None or d.get(y + 1) is None for d in (price, cpi, tnx)) or dividend.get(y) is None:
            sys.exit(f"FATAL: missing extension data near {y}")
        ext["stocks"][y] = round(stock_total_return(price[y], price[y + 1], dividend[y]), 6)
        ext["bonds"][y] = round(bond_total_return(tnx[y] / 100.0, tnx[y + 1] / 100.0), 6)
        ext["inflation"][y] = round(cpi[y + 1] / cpi[y] - 1, 6)
    return ext


def crosscheck(price, dividend, cpi, tnx, years, series, infl):
    """Guard: the SAME reconstruction must approximate Damodaran on overlap years.
    If the workbook ever changes units or meaning, this fails loudly instead of
    shipping junk. (Loosely: it compares January-to-January approximations with
    calendar-year totals. history_unchanged() is the tight check.)"""
    errs = {"stocks": [], "bonds": [], "inflation": []}
    for y in (1928, 1955, 1974, 1990, 2000, 2008, 2019, 2024):
        if y not in years or y + 1 not in price:
            continue
        i = years.index(y)
        errs["stocks"].append(abs(stock_total_return(price[y], price[y + 1], dividend[y]) - series["stocks"][i]))
        errs["bonds"].append(abs(bond_total_return(tnx[y] / 100.0, tnx[y + 1] / 100.0) - series["bonds"][i]))
        errs["inflation"].append(abs(cpi[y + 1] / cpi[y] - 1 - infl[y]))
    bounds = {"stocks": 0.05, "bonds": 0.04, "inflation": 0.01}  # mean-abs-error tolerances
    ok = True
    for k in errs:
        m = sum(errs[k]) / len(errs[k]) if errs[k] else 1
        passed = m <= bounds[k]
        ok = ok and passed
        print(f"  [{'PASS' if passed else 'FAIL'}] overlap {k} mean err {m * 100:.2f}pp (<= {bounds[k] * 100:.0f}pp)")
    if not ok:
        sys.exit("FATAL: extension methodology no longer matches Damodaran -- source format may have changed.")


# Published Dec-to-Dec CPI-U (all items, NSA) as released by the BLS, hand
# transcribed. These are ground truth this pipeline does NOT download.
#
# Why they matter: crosscheck() compares January CPI against December CPI, but
# BOTH come from the same workbook -- if it carried a wrong or rebased series,
# the two would agree with each other and the check would pass while we
# shipped bad inflation. Inflation is load-bearing here (every "today's
# dollars" figure divides by it), so it gets an anchor that is independent of
# the source. Tolerance is 0.15pp because the published rates are rounded to
# 0.1pp and our value comes from dividing index levels.
CPI_ANCHORS = {
    1974: 0.123,   # oil shock
    1979: 0.133,   # peak of the Great Inflation
    1980: 0.125,
    2008: 0.001,   # GFC, essentially flat
    2009: 0.027,
    2021: 0.070,
    2022: 0.065,
}
CPI_ANCHOR_TOL = 0.0015


# The BLS's own public API for CUUR0000SA0 -- CPI-U, all items, NSA: the exact
# series Shiller's workbook carries, straight from the agency that computes it.
# v1 needs no key and ignores date ranges, returning roughly the last three
# years; that is the right window anyway, since the workbook's provisional rows,
# a rebase, or a format break upstream all show up in the newest data first.
# Verified reachable with plain urllib (FRED, which we abandoned, tarpits it).
BLS_URL = "https://api.bls.gov/publicAPI/v1/timeseries/data/CUUR0000SA0"
# 0.05pp. A final CPI-U level is the same published number in both sources (the
# Dec->Dec rates agree to about 0.0001pp), so anything bigger is a wrong value,
# such as the September 2026 row of Shiller's November upload, which held
# October's figure: 0.17% off. (This was 0.2pp, which would have let that through.)
BLS_TOL = 0.0005


def fetch_bls(refresh):
    """The BLS's published CPI-U months as ({(year, month): level}, None), or
    (None, why) when the API cannot be reached or read. Never aborts: the BLS
    confirms and cross-checks; Shiller's workbook stays the source of record, and
    a BLS outage must not block an otherwise-good deploy."""
    raw = fetch(BLS_URL, "bls_cpi.json", refresh, optional=True)
    if raw is None:
        return None, ("The BLS API could not be reached, so this run's inflation figures "
                      "come from a single source and were not independently verified.")
    try:
        doc = json.loads(raw)
        if doc.get("status") != "REQUEST_SUCCEEDED":
            raise ValueError(doc.get("status", "unknown status"))
        months = {}
        for s in doc["Results"]["series"]:
            for row in s["data"]:
                period = row["period"]
                if not (period.startswith("M") and period != "M13"):   # M13 = annual average
                    continue
                try:
                    v = float(row["value"])
                except ValueError:       # "-": never published (October 2025, the shutdown)
                    continue
                if math.isfinite(v) and v > 0:
                    months[(int(row["year"]), int(period[1:]))] = v
    except (ValueError, KeyError, TypeError) as e:
        return None, (f"The BLS API response could not be read ({e}); inflation was not "
                      "independently verified this run.")
    return months, None


def bls_crosscheck(years, inflation, bls, problem=None):
    """Soft cross-check of recent inflation against the BLS itself.

    Returns a status dict recorded into the emitted data so the SITE can say
    when its figures are unverified -- a check that only ever whispers into a
    log is not a check anyone acts on.
    """
    if bls is None:
        return {"name": "BLS CPI cross-check", "status": "unavailable", "detail": problem}
    dec = {y: v for (y, m), v in bls.items() if m == 12}
    idx = {y: i for i, y in enumerate(years)}
    worst_y, worst_d, compared = None, 0.0, 0
    for y in sorted(dec):
        if y - 1 not in dec or y not in idx or inflation[idx[y]] is None:
            continue
        d = abs((dec[y] / dec[y - 1] - 1) - inflation[idx[y]])
        compared += 1
        if d > worst_d:
            worst_d, worst_y = d, y
    if not compared:
        return {"name": "BLS CPI cross-check", "status": "unavailable",
                "detail": "The BLS API returned no overlapping December values to compare."}
    if worst_d > BLS_TOL:
        return {"name": "BLS CPI cross-check", "status": "diverged",
                "detail": f"Our {worst_y} inflation differs from the BLS by "
                          f"{worst_d * 100:.2f} percentage points. Inflation-adjusted "
                          "(today's-dollar) figures may be off until this is resolved."}
    return {"name": "BLS CPI cross-check", "status": "ok",
            "detail": f"{compared} recent year(s) matched the BLS within {worst_d * 100:.2f}pp."}


def cpi_anchors(years, inflation):
    """Guard: the inflation series must match published BLS CPI-U rates."""
    idx = {y: i for i, y in enumerate(years)}
    ok, worst = True, 0.0
    for y, want in sorted(CPI_ANCHORS.items()):
        if y not in idx:
            continue
        got = inflation[idx[y]]
        d = abs(got - want)
        worst = max(worst, d)
        if d > CPI_ANCHOR_TOL:
            ok = False
            print(f"  [FAIL] CPI {y}: {got * 100:.2f}% vs published {want * 100:.1f}% "
                  f"(off by {d * 100:.2f}pp, tolerance {CPI_ANCHOR_TOL * 100:.2f}pp)")
    if not ok:
        sys.exit("FATAL: inflation disagrees with published BLS CPI-U anchors -- the upstream "
                 "CPI source may have changed, rebased or broken; refusing to ship it.")
    print(f"  [PASS] {len(CPI_ANCHORS)} published CPI-U anchors matched "
          f"(worst {worst * 100:.2f}pp, tolerance {CPI_ANCHOR_TOL * 100:.2f}pp)")


# The last year the dataset has ever shipped with. It may grow past this; it
# must never shrink below it (that would mean a source lost rows).
BASELINE_LAST = 2025


def span_checks(years, today=None):
    """Which years the dataset may cover, as (name, passed) pairs.

    The dataset GROWS: every January a new calendar year is published and must
    be accepted without anyone editing this file. These checks used to pin the
    final year ("ends 2025", "year count == 155"), which would have aborted
    every nightly run -- and with it every deploy -- from the day the 2026 row
    appeared. They now state the actual rules:
      * never fewer years than have already shipped;
      * never a year that is still in progress -- a partial year's return
        would be simulated as a full one. (main() only keeps a year once its
        DECEMBER CPI exists, so this is a second line of defence.)
    """
    today = today or date.today()
    last = years[-1] if years else None
    return [
        ("starts %d" % EXT_FIRST, bool(years) and years[0] == EXT_FIRST),
        ("contiguous years", bool(years) and years == list(range(years[0], years[-1] + 1))),
        ("ends no earlier than %d (got %s)" % (BASELINE_LAST, last), last is not None and last >= BASELINE_LAST),
        ("ends with a COMPLETE year, %d or earlier (got %s)" % (today.year - 1, last),
         last is not None and last <= today.year - 1),
    ]


def currency_check(years, today=None):
    """Advisory, never blocking: is the newest year the one we should have by now?

    The previous year's figures appear in January; by March they should be in.
    Older data is still CORRECT, just short, so this does not stop a deploy --
    it ships with the data and the site says so (see renderDataHealth in ui.js).
    """
    today = today or date.today()
    expected = today.year - 1 if (today.month, today.day) >= (3, 1) else today.year - 2
    if years[-1] >= expected:
        return {"name": "Data currency", "status": "ok",
                "detail": f"Market data runs through {years[-1]}, the latest year expected."}
    return {"name": "Data currency", "status": "stale",
            "detail": f"Market data ends in {years[-1]}, but {expected} should be available by now. "
                      "Results are still correct for the years covered; the newest year is missing."}


# Every year of every series must sit inside a range history has never come
# near the edge of (extremes since 1871: stocks -43.8%..+52.6%, small-cap up to
# +146.6%, gold up to +126.6%, inflation -15.7%..+20.7%). A new record year
# still passes; a slipped decimal (23% read as 230% or 2,300%) or a broken parse
# does not. history_unchanged() cannot see the NEWEST year -- it has no shipped
# value yet -- and one absurd year would sit in every Monte Carlo draw that
# happens to pick it.
PLAUSIBLE = {
    "stocks": (-0.80, 1.00), "smallcap": (-0.85, 2.50), "bonds": (-0.40, 0.60),
    "corp": (-0.40, 0.60), "reit": (-0.60, 0.80), "gold": (-0.70, 2.50),
    "cash": (-0.05, 0.25), "inflation": (-0.30, 0.40),
}


def sanity(years, series, inflation, today=None):
    """Loud assertions so a corrupted download cannot silently ship."""
    idx = {y: i for i, y in enumerate(years)}
    S = lambda k, y: series[k][idx[y]]
    I = lambda y: inflation[idx[y]]
    n_ext = EXT_LAST - EXT_FIRST + 1  # reconstructed (pre-1928) span

    checks = span_checks(years, today) + [
        ("1871 stocks present & sane", S("stocks", 1871) is not None and -0.6 < S("stocks", 1871) < 0.7),
        ("1928 stocks ~ +43.8% (Damodaran)", abs(S("stocks", 1928) - 0.4381) < 0.003),
        ("1931 Depression stocks < -40%", S("stocks", 1931) < -0.40),
        ("2008 stocks crash", S("stocks", 2008) < -0.30),
        ("2008 bonds flight-to-safety > +10%", S("bonds", 2008) > 0.10),
        ("stocks & bonds populated every year",
         all(series[k][i] is not None for k in ("stocks", "bonds") for i in range(len(years)))),
        ("nothing but stocks, bonds and inflation before %d" % (EXT_LAST + 1),
         all(v is None for k in COLS if k not in ("stocks", "bonds") for v in series[k][:n_ext])),
        ("every series populated from %d" % (EXT_LAST + 1),
         all(v is not None for k in COLS for v in series[k][n_ext:])),
    ] + [
        ("%s within %+.0f%%..%+.0f%% every year (got %s)" % (
            k, lo * 100, hi * 100,
            ", ".join("%d: %+.1f%%" % (y, v * 100) for y, v in zip(years, arr) if v is not None and not lo < v < hi)
            or "ok"),
         all(v is None or lo < v < hi for v in arr))
        for k, (lo, hi) in PLAUSIBLE.items()
        for arr in [inflation if k == "inflation" else series[k]]
    ] + [
        ("1921 post-war deflation < -4%", I(1921) < -0.04),
        ("1932 Depression deflation < -8%", I(1932) < -0.08),
        ("2022 high inflation 5-9%", 0.05 < I(2022) < 0.09),
        ("inflation populated every year", all(v is not None for v in inflation)),
    ]
    ok = True
    for name, passed in checks:
        print(f"  [{'PASS' if passed else 'FAIL'}] {name}")
        ok = ok and passed
    if not ok:
        sys.exit("FATAL: sanity checks failed -- not writing data.")


# History does not change. Every value already shipped -- every series, every
# year -- is a baseline today's run must reproduce. The nightly job puts
# whatever passes its checks in front of every visitor with no person in the
# loop, so a source that rewrote the past (a slip, a broken export, or someone
# who got into it) must be refused rather than ship.
#
# The other checks cannot do this job. crosscheck() allows several points a
# year, because it compares a January-to-January approximation with calendar-
# year totals, and sanity() pins a handful of values. Adding 1.5pp to every
# Damodaran stock year except the three sanity() pins passed both -- the
# overlap error even improved -- and lifted the 4% rule from 96.8% to 100%.
# Pairing the wrong months of Shiller's data, for another, moves pre-1928 stock
# returns by 0.8pp a year and passes crosscheck() too.
#
# Damodaran does revise his own tables now and then. The nightly run then goes
# on without new data until a person has looked at the change: re-run with
# --accept-history-change and commit the regenerated data, and the run after
# compares like with like again. 0.05pp leaves room for a source printing more
# decimals than before, and for nothing else.
HISTORY_TOL = 0.0005
ACCEPT_FLAG = "--accept-history-change"
# One figure has changed in every update since 2023: real estate in the newest year. The
# index behind it comes out months late, so he first publishes an estimate. In the yearly
# tables that he keeps (pc/archives/histretSP22.xlsx and on), 2022 went from 7.30% to
# 5.67% a year later, 2023 from 6.29% to 5.68% and 2024 from 4.24% to 3.96%; after that
# they stayed. So that one figure may move this far, and the log says that it did. It is
# measured against the committed data, so small moves can't add up.
# No other series gets this. Whenever another one's newest year moved, older years of it
# moved too: he had changed how he works it out, and a person should see that.
ESTIMATED = {"reit": 0.02}


def last_published(path=None):
    """The last year in the data already shipped."""
    try:
        with open(path or os.path.join(ROOT, "data", "market-data.json"), encoding="utf-8") as f:
            return json.load(f)["years"][-1]
    except FileNotFoundError:
        return BASELINE_LAST
    except (OSError, ValueError, KeyError, IndexError, TypeError) as e:
        sys.exit(f"FATAL: cannot read the previously shipped data to see where it ends ({e!r}).")


def history_unchanged(years, series, inflation, path=None, accept=False):
    """Guard: the history already shipped must come out the same. Returns what was let
    through under ESTIMATED, a line for each figure.

    `path` is the previously shipped data/market-data.json (the deploy scripts
    stage the committed copy next to the fetchers). A deliberate method change
    runs with --accept-history-change and commits the regenerated data with it,
    so the nightly run compares like with like again.
    """
    path = path or os.path.join(ROOT, "data", "market-data.json")
    if not os.path.exists(path):
        print(f"  [SKIP] no previously shipped {os.path.basename(path)} to compare with")
        return []
    keys = ["inflation"] + list(COLS)          # every series the file carries
    try:
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
        old_idx = {y: i for i, y in enumerate(old["years"])}
        old_series = {k: old[k] for k in keys}
    except (OSError, ValueError, KeyError, TypeError) as e:
        sys.exit(f"FATAL: cannot read the previously shipped {path} to compare history with ({e!r}).")

    idx = {y: i for i, y in enumerate(years)}
    new_series = dict(series, inflation=inflation)
    bad, moved, compared, worst = [], [], 0, 0.0
    for k in keys:
        for y in years:
            if y not in old_idx:
                continue                   # a year that is new today has no baseline yet
            a = new_series[k][idx[y]]
            b = old_series[k][old_idx[y]] if old_idx[y] < len(old_series[k]) else None
            if a is None and b is None:
                continue                   # e.g. gold before 1928, in both
            if a is None or b is None:
                bad.append(f"{k} {y}: now {a}, shipped {b}")
                continue
            compared += 1
            line = f"{k} {y}: now {a * 100:+.2f}%, shipped {b * 100:+.2f}%"
            if abs(a - b) > HISTORY_TOL and y == max(old_idx) and abs(a - b) <= ESTIMATED.get(k, 0):
                moved.append(line)
                continue
            worst = max(worst, abs(a - b))
            if abs(a - b) > HISTORY_TOL:
                bad.append(line)
    if not compared:
        sys.exit(f"FATAL: {path} shares no years with this run; history could not be compared.")
    for line in moved:
        print(f"  [REVISED] {line} (an estimate until the next January; up to "
              f"{ESTIMATED[line.split()[0]] * 100:.0f}pp is let through)")
    if not bad:
        print(f"  [PASS] {compared - len(moved)} shipped values reproduced (worst {worst * 100:.3f}pp, "
              f"tolerance {HISTORY_TOL * 100:.2f}pp)")
        return moved
    for line in bad[:8]:
        print(f"  [{'ACCEPTED' if accept else 'FAIL'}] {line}")
    if len(bad) > 8:
        print(f"  ... and {len(bad) - 8} more")
    if not accept:
        sys.exit(f"FATAL: {len(bad)} value(s) already shipped came out different. History should "
                 "not change, so a source or the way it is read has. If a source genuinely revised "
                 "past figures (Damodaran does now and then), or a method change is deliberate, "
                 f"review the changes above, re-run with {ACCEPT_FLAG} and commit the regenerated data.")
    print(f"  [ACCEPTED] {len(bad)} change(s) to shipped history ({ACCEPT_FLAG})")
    return moved


def emit(years, series, inflation, validation=None, shiller_url=None):
    payload = {
        "meta": {
            "generated": date.today().isoformat(),
            # Cross-check results travel WITH the data so the app can tell the
            # reader when a figure is unverified or disputed, instead of that
            # only existing in a server log.
            "validation": validation or [],
            "sources": {
                "returns_1928+": DAM_URL + "  (Aswath Damodaran, NYU Stern; authoritative annual totals)",
                "inflation_1928+": (shiller_url or shiller.PAGE_URL) + "  (Robert Shiller's monthly "
                                   "workbook; BLS CPI-U, all items, NSA; Dec->Dec; recent years "
                                   "cross-checked against the BLS API)",
                "pre_1928": (shiller_url or shiller.PAGE_URL) + "  (Robert Shiller's monthly workbook; "
                            "stocks = January price change plus the year's dividends, both over the "
                            "January price; bonds from the January 10-yr yield, inflation from January CPI)",
            },
            "note": ("Annual nominal TOTAL returns (decimals; 0.10 = +10%). "
                     f"{EXT_FIRST}-{EXT_LAST} reconstructed from Shiller data (annual approximation, "
                     "stocks/bonds/inflation only); 1928+ are Damodaran totals + CPI-U from Shiller's workbook. "
                     "Gold pre-1971 reflects the official/fixed-price era. "
                     "Re-create + audit with tools/fetch_data.py."),
            "firstYear": years[0],
            "lastYear": years[-1],
            "extendedFrom": EXT_FIRST,
            "preciseFrom": EXT_LAST + 1,
            "assets": ["stocks", "bonds", "cash", "gold", "corp", "reit", "smallcap"],
        },
        "years": years,
        "inflation": inflation,
    }
    for k in COLS:
        payload[k] = series[k]

    # Compact, one-array-per-line so diffs are readable.
    def fmt_array(arr):
        return "[" + ",".join("null" if v is None else f"{v:g}" for v in arr) + "]"

    lines = ["{"]
    lines.append('"meta":' + json.dumps(payload["meta"], indent=0).replace("\n", " ") + ",")
    lines.append('"years":' + fmt_array(years) + ",")
    body_keys = ["inflation"] + list(COLS)
    for i, k in enumerate(body_keys):
        comma = "," if i < len(body_keys) - 1 else ""
        lines.append(f'"{k}":' + fmt_array(payload[k]) + comma)
    lines.append("}")
    pretty = "\n".join(lines)

    os.makedirs(os.path.join(ROOT, "js"), exist_ok=True)
    os.makedirs(os.path.join(ROOT, "data"), exist_ok=True)

    banner = (f"// AUTO-GENERATED by tools/fetch_data.py on {payload['meta']['generated']}."
              f"\n// Do NOT edit by hand. Sources: Damodaran (NYU Stern) + CPI-U from Shiller's workbook (1928+),"
              f"\n// Shiller reconstruction ({EXT_FIRST}-{EXT_LAST}). Nominal total returns, decimals."
              f"\n// Years {years[0]}-{years[-1]}; gold/cash/corp/reit/smallcap are null before 1928.\n")
    # Atomic replace: a docker build (or anything else) reading concurrently can
    # never observe a half-written, syntactically-broken file.
    def write_atomic(path, text):
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)

    js_path = os.path.join(ROOT, "js", "market-data.js")
    write_atomic(js_path, banner + "self.SWR_DATA = " + pretty + ";\n")
    json_path = os.path.join(ROOT, "data", "market-data.json")
    write_atomic(json_path, pretty + "\n")
    return js_path, json_path, payload


def main():
    refresh = "--refresh" in sys.argv
    t0 = time.time()
    print("Fetching sources...")
    dam = fetch(DAM_URL, "dam.html", refresh)
    try:
        wb = shiller.load(fetch, refresh)
    except shiller.ShillerError as e:
        sys.exit(f"FATAL: Robert Shiller's workbook: {e}")
    m0, m1 = wb["months"][0], wb["months"][-1]
    print(f"  workbook: {wb['url']}\n            {m0[0]}-{m0[1]:02d} .. {m1[0]}-{m1[1]:02d} "
          f"(newest {shiller.PROVISIONAL_ROWS} months treated as provisional)")
    bls, bls_problem = fetch_bls(refresh)

    print("Parsing Damodaran (1928+) + CPI-U from Shiller's workbook...")
    years28, series28 = parse_damodaran(dam)
    infl_cpi = dec_dec_inflation(december_cpi(wb, bls))
    keep, waits = usable_years(years28, series28, infl_cpi, last_published())
    for y, what in waits.items():
        print(f"  leaving {y} out for now: it waits for {what}")
    years28 = [years28[i] for i in keep]
    for k in series28:
        series28[k] = [series28[k][i] for i in keep]

    print(f"Pre-1928 extension ({EXT_FIRST}-{EXT_LAST}) from the same workbook...")
    price, dividend, cpi_jan, tnx = extension_inputs(wb)

    print("Cross-check (reconstruction vs Damodaran on overlap years):")
    crosscheck(price, dividend, cpi_jan, tnx, years28, series28, infl_cpi)
    ext = build_extension(price, dividend, cpi_jan, tnx)

    # Merge eras into full 1871-onward arrays (null pre-1928 for assets we can't reconstruct).
    ext_yrs = list(range(EXT_FIRST, EXT_LAST + 1))
    pad = [None] * len(ext_yrs)
    years = ext_yrs + years28
    series = {}
    for k in COLS:
        series[k] = ([ext[k][y] for y in ext_yrs] if k in ("stocks", "bonds") else pad) + series28[k]
    inflation = [ext["inflation"][y] for y in ext_yrs] + [infl_cpi[y] for y in years28]

    print(f"Merged {len(years)} years: {years[0]}-{years[-1]}")
    print("Independent CPI check (published BLS rates, not a downloaded source):")
    cpi_anchors(years, inflation)
    print("Sanity checks:")
    sanity(years, series, inflation)
    print("History already shipped must come out the same:")
    history_unchanged(years, series, inflation, accept=ACCEPT_FLAG in sys.argv)

    # Soft cross-check LAST: it never blocks a deploy, it annotates one. The
    # result ships with the data and the site surfaces anything but "ok".
    print("Live cross-checks against independent sources (advisory -- never block):")
    validation = [bls_crosscheck(years, inflation, bls, bls_problem),
                  currency_check(years)]
    for v in validation:
        print(f"  [{v['status'].upper()}] {v['name']}: {v['detail']}")

    js_path, json_path, _ = emit(years, series, inflation, validation, wb["url"])
    print("\nWrote:")
    print(" ", os.path.relpath(js_path, ROOT))
    print(" ", os.path.relpath(json_path, ROOT))
    print("\nSample (year: stocks/bonds/cash/gold | infl):")
    idx = {y: i for i, y in enumerate(years)}
    fmt = lambda v: "  null" if v is None else f"{v:+.4f}"
    for y in (1871, 1921, 1929, 1932, 2008, 2022, years[-1]):
        i = idx[y]
        print(f"  {y}: {fmt(series['stocks'][i])}/{fmt(series['bonds'][i])}/"
              f"{fmt(series['cash'][i])}/{fmt(series['gold'][i])} | {fmt(inflation[i])}")
    print(f"\nDone in {time.time() - t0:.1f}s.")


if __name__ == "__main__":
    main()
