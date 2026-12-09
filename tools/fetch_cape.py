#!/usr/bin/env python3
"""
fetch_cape.py  --  Reproducible CAPE (Shiller PE) pipeline for WebSWR.

Builds the data the CAPE-based withdrawal strategy needs, from Robert Shiller's
monthly workbook (shillerdata.com; see shiller.py). Pure Python standard library
only -- no third-party packages, so there is nothing in the supply chain to
compromise. Re-run any time and `git diff` js/cape-data.js to audit exactly what
changed.

Two products
------------
1. capeAnnual[]  -- the STANDARD real Shiller CAPE at each year-end (Dec),
   aligned to js/market-data.js's year axis (1871 onward; null before the first
   full 10-year earnings window ~1881). This drives the HISTORICAL backtest --
   exactly what Big ERN's backtests use: each year's *actual* CAPE.

2. latest{}      -- today's valuation, computed BOTH as the standard Shiller CAPE
   and as Big ERN's "better CAPE" (earlyretirementnow.com/2022/10/05/building-a-
   better-cape-ratio/). The better CAPE applies, to the most recent 10-year
   window, (a) retained-earnings / total-return reinvestment scaling and (b) a
   corporate-tax normalization to the current statutory rate. It runs LOWER than
   the headline number, which is ERN's whole point: today's CAPE overstates, so
   today's safe withdrawal rate can be a bit higher. The app seeds the current-
   CAPE field with `betterCape` and ships `ratio = better/standard` so the in-app
   bookmarklet can convert a freshly-scraped standard CAPE without a redeploy.

The withdrawal rule itself (WR = a + b / CAPE) lives in js/core.js.

Sources
  Robert Shiller's workbook: monthly S&P price, dividends, earnings, CPI, and his
  own CAPE (a CROSS-CHECK target for our computation, and the freshest standard
  CAPE). Until November 2026 these came from multpl.com, which republished the
  workbook and then went offline.
  Big ERN's public toolbox sheet (optional): his own near-daily adjusted CAPE.

Usage
  python3 fetch_cape.py            # use cached downloads if present, else fetch
  python3 fetch_cape.py --refresh  # force re-download from the network
"""

import csv
import http.client
import io
import json
import math
import os
import re
import sys
import time
import urllib.request
from datetime import date, datetime, timedelta

import shiller  # local: finds, reads and checks Robert Shiller's workbook (via xls.py)

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CACHE = os.path.join(HERE, ".cache")

# Big ERN's own near-daily published numbers: the "Recent CAPE Estimates" block of
# his public SWR-toolbox Google Sheet (linked from SWR Series Part 28/54). CAPE.2
# is his adjusted "better CAPE" -- the exact number his spreadsheet shows -- built
# on S&P Global earnings estimates that Shiller's workbook doesn't carry. gviz+range
# serves ~150 BYTES of CSV, directly (no redirect), so the strict fetcher applies.
# This source is OPTIONAL: if it's unreachable, stale, malformed, or disagrees
# with our independent computation, we fall back to the computed value.
#
# "Disagrees" compares like with like. His figures are as of his sheet's date;
# Shiller's newest row can be weeks older (multpl's figures were daily, so this
# never mattered before). Set against the older figure, any market move since
# Shiller's last upload would read as disagreement. So the test compares the
# ADJUSTMENT -- his CAPE.2 / CAPE.1, both from the same day, against our better /
# standard, both from the same month -- which barely moves with the market. A
# check of his CAPE.1 against Shiller's own catches a level that is simply
# wrong. That gap has to allow for the market's move since Shiller's newest
# row, and a flat 30% allowance let a wrong (or tampered) sheet move today's
# CAPE by up to 30%: CAPE 33.5 shipped as 25 lifts the CAPE rule's current
# rate from 3.24% to 3.75%. So the allowance grows with how old that row is:
# 10% (his method runs ~4% from Shiller's, plus a few weeks of market) and 5%
# more per month, never past 30%.
ERN_SHEET = ("https://docs.google.com/spreadsheets/d/"
             "1QGrMm6XSGWBVLI8I_DOAeJV5whoCnSdmaR8toQB2Jz8"
             "/gviz/tq?tqx=out:csv&sheet=CAPE-based%20Rule&range=B1:D12")
ERN_MAX_AGE_DAYS = 45   # if his sheet stops updating, fall back rather than freeze
ERN_MAX_DIVERGENCE = 0.12  # his adjustment vs ours (they agree to ~±3%: 0.898 vs 0.878 in Nov 2026)
ERN_LEVEL_GAP_BASE = 0.10
ERN_LEVEL_GAP_PER_MONTH = 0.05
ERN_MAX_LEVEL_GAP = 0.30


def level_gap_allowed(fresh_ym, today):
    """How far ERN's CAPE.1 may sit from Shiller's newest CAPE (see ERN_SHEET)."""
    age = max(0, (today.year - fresh_ym[0]) * 12 + (today.month - fresh_ym[1]))
    return min(ERN_MAX_LEVEL_GAP, ERN_LEVEL_GAP_BASE + ERN_LEVEL_GAP_PER_MONTH * age)


# History does not change -- the CAPE series included (fetch_data.py's
# history_unchanged covers the market data). Shiller's workbook is checked only
# against itself (our computed CAPE vs his CAPE column, both from one file) and
# a few anchor years, so an edit made consistently to the whole file would pass
# those. Every January CAPE already shipped must come out within 0.5% of the
# shipped figure -- except the newest few years, whose 10-year windows end in
# quarters whose earnings Shiller revises as S&P finalizes them.
CAPE_HISTORY_TOL = 0.005
CAPE_REVISABLE_YEARS = 3
ACCEPT_FLAG = "--accept-history-change"


def cape_history_unchanged(years, cape_annual, path=None, accept=False):
    """Guard: the CAPE history already shipped must come out the same."""
    path = path or os.path.join(ROOT, "data", "cape-data.json")
    if not os.path.exists(path):
        print(f"  [SKIP] no previously shipped {os.path.basename(path)} to compare with")
        return
    try:
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
        old_idx = {y: i for i, y in enumerate(old["years"])}
        old_cape = old["capeAnnual"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        sys.exit(f"FATAL: cannot read the previously shipped {path} to compare CAPE history with ({e!r}).")
    cutoff = years[-1] - CAPE_REVISABLE_YEARS
    bad, compared, worst = [], 0, 0.0
    for i, y in enumerate(years):
        if y > cutoff or y not in old_idx or old_idx[y] >= len(old_cape):
            continue
        a, b = cape_annual[i], old_cape[old_idx[y]]
        if a is None and b is None:
            continue
        if a is None or b is None:
            bad.append(f"{y}: now {a}, shipped {b}")
            continue
        compared += 1
        rel = abs(a / b - 1)
        worst = max(worst, rel)
        if rel > CAPE_HISTORY_TOL:
            bad.append(f"{y}: now {a:.2f}, shipped {b:.2f} ({(a / b - 1) * 100:+.1f}%)")
    if not compared:
        sys.exit(f"FATAL: {path} shares no years with this run; CAPE history could not be compared.")
    if not bad:
        print(f"  [PASS] {compared} shipped January CAPEs reproduced (worst {worst * 100:.2f}%, "
              f"tolerance {CAPE_HISTORY_TOL * 100:.1f}%; {cutoff + 1}+ may still be revised)")
        return
    for line in bad[:8]:
        print(f"  [{'ACCEPTED' if accept else 'FAIL'}] CAPE {line}")
    if len(bad) > 8:
        print(f"  ... and {len(bad) - 8} more")
    if not accept:
        sys.exit(f"FATAL: {len(bad)} January CAPE value(s) already shipped came out different. If "
                 "Shiller genuinely revised them, or a method change is deliberate, review the changes "
                 f"above, re-run with {ACCEPT_FLAG} and commit the regenerated data.")
    print(f"  [ACCEPTED] {len(bad)} change(s) to shipped CAPE history ({ACCEPT_FLAG})")

# Top U.S. federal statutory corporate income-tax rate by year (step function).
# Used ONLY to normalize the recent 10-year earnings window to today's rate for
# the "better CAPE" (ERN adjustment b). Older entries are for completeness; only
# the last decade affects the shipped current value. Sources: IRS/Tax Foundation.
TAX_STEPS = [
    (2018, 0.21), (1993, 0.35), (1988, 0.34), (1987, 0.40), (1979, 0.46),
    (1971, 0.48), (1968, 0.528), (1965, 0.48), (1952, 0.52), (1950, 0.42),
    (1946, 0.38), (1942, 0.40), (1940, 0.24), (1936, 0.15), (1909, 0.10),
]
TAX_NOW = 0.21

WINDOW = 120  # trailing months (10 years) for the CAPE earnings average


def statutory_rate(year):
    for y0, r in TAX_STEPS:
        if year >= y0:
            return r
    return 0.10


# --- fetch hardening (this runs unattended from cron; treat the network and the
# --- local machine as hostile) -------------------------------------------------
MAX_FETCH_BYTES = 8 * 1024 * 1024  # largest is Shiller's ~1.7 MB workbook; refuse a streaming-DoS response

# Honest, non-browser User-Agent. Do NOT impersonate a browser ("Mozilla/..."):
# some CDN bot-managers (e.g. FRED's Akamai edge, used by the sibling fetch_data.py)
# TARPIT such requests -- accept the TLS connection, then never reply -- because the
# browser claim doesn't match a browser TLS fingerprint. A truthful tool UA works.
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
    pipeline would silently trust. `optional=True` sources return None on failure
    instead of aborting the pipeline (the caller must have a fallback).
    `binary=True` returns bytes and caches them verbatim (Shiller's .xls)."""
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
                # An optional source degrades like any other failure of it; only a
                # required one stops the run. (This exited for ERN's optional sheet
                # too, as fetch_data.py's twin of this function never did.)
                if optional:
                    print(f"  [warn]  {cache_name} sent more than {MAX_FETCH_BYTES} bytes; ignoring it.")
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
        # Transient, so retried: timeouts, resets, DNS (OSError), and a response
        # cut short mid-transfer (IncompleteRead, not an OSError: it used to end
        # the run with a traceback, even for an optional source).
        except (OSError, http.client.HTTPException) as e:
            last = e
            if attempt < FETCH_RETRIES:
                time.sleep(2 * attempt)
    if optional:
        print(f"  [warn]  optional source unavailable ({last!r}); continuing without it")
        return None
    sys.exit(f"FATAL: could not fetch {url} after {FETCH_RETRIES} attempts: {last!r}")


def parse_ern_sheet(text):
    """Parse the 'Recent CAPE Estimates' block of ERN's toolbox sheet: rows of
    label/value pairs ('As of:' 7/2/2026, 'CAPE.1' 39.83, 'CAPE.2' 35.39).
    Returns {asOf, cape1, cape2} or None if the layout isn't recognized."""
    got = {}
    for row in csv.reader(io.StringIO(text)):
        for i in range(len(row) - 1):
            label = row[i].strip().rstrip(":")
            val = row[i + 1].replace(",", "").strip()
            if label in ("As of", "CAPE.1", "CAPE.2") and val:
                got[label] = val
    try:
        as_of = datetime.strptime(got["As of"], "%m/%d/%Y").date()
        c1, c2 = float(got["CAPE.1"]), float(got["CAPE.2"])
    except (KeyError, ValueError):
        return None
    if not (math.isfinite(c1) and math.isfinite(c2)):
        return None
    return {"asOf": as_of, "cape1": c1, "cape2": c2}


def ordered_months(present):
    """Sorted oldest->newest list of (year, month) keys."""
    return sorted(present, key=lambda ym: (ym[0], ym[1]))


def ffill(series, months):
    """Forward-fill a {(y,m):v} series along `months` (recent gaps use last known)."""
    out, last = {}, None
    for ym in months:
        if ym in series:
            last = series[ym]
        if last is not None:
            out[ym] = last
    return out


def build(price, earn, dyield, cpi):
    """Return (months, arrays) where arrays hold aligned monthly values.

    Earnings are taken as they come; detect_earnings_basis() then works out
    whether they are nominal (Shiller's workbook) or already CPI-adjusted
    (multpl's were) and every function below takes that basis as a flag.
    """
    # Universe = months present in price AND cpi (the always-complete series).
    months = [ym for ym in ordered_months(set(price) & set(cpi))]
    ef = ffill(earn, months)
    yf = ffill(dyield, months)
    P = {ym: price[ym] for ym in months}
    C = {ym: cpi[ym] for ym in months}
    # Trim leading months until earnings + yield are available too.
    months = [ym for ym in months if ym in ef and ym in yf]
    return months, P, ef, yf, C


def standard_cape(months, P, E, C, earnings_are_real):
    """Standard real Shiller CAPE at each month with a full trailing window.

    CAPE_t = P_t / mean_{k=t-119..t}( E_k deflated to month-t dollars ).
    `earnings_are_real`: if True, E is already present-$ (undo it first).
    Returns {(y,m): cape}.
    """
    idx = {ym: i for i, ym in enumerate(months)}
    c_last = C[months[-1]]
    out = {}
    for i in range(WINDOW - 1, len(months)):
        t = months[i]
        num = P[t]
        s = 0.0
        for j in range(i - WINDOW + 1, i + 1):
            k = months[j]
            e_nom = E[k] * (C[k] / c_last) if earnings_are_real else E[k]
            s += e_nom * (C[t] / C[k])  # deflate to month-t dollars
        avg = s / WINDOW
        if avg > 0:
            out[t] = num / avg
    return out, idx


def reinvestment_index(months, P, E, yld, C, earnings_are_real):
    """Cumulative RETAINED-earnings reinvestment index G (monthly compounding of the
    earnings yield minus the dividend yield), per ERN. G_t/G_k grosses up month-k EPS
    for the retained earnings it would have reinvested between month k and month t."""
    c_last = C[months[-1]]
    G, g = {}, 1.0
    for ym in months:
        # Nominal -> present-$ multiplies by c_last / C. (This branch read C / c_last
        # until Shiller's nominal earnings first sent the pipeline down it; multpl's
        # were already real, so the inverted factor had never run.)
        e_real = E[ym] if earnings_are_real else E[ym] * (c_last / C[ym])
        ey = (e_real * C[ym] / c_last) / P[ym]         # nominal earnings yield E/P
        rey = max(ey - yld[ym] / 100.0, 0.0)           # retained = earnings yld - div yld
        g *= (1.0 + rey / 12.0)
        G[ym] = g
    return G


def better_cape(months, P, E, C, earnings_are_real, G, ti):
    """Big ERN 'better CAPE' at month position `ti`:

        better = realPrice_ti / mean_k( realEarnings_k * taxfac_k * G_ti/G_k )

    over the trailing 10-year window. Past EPS is grossed up by the RETAINED-earnings
    yield -- ERN's "earnings yield minus dividend yield" (see reinvestment_index) --
    which is far gentler than a full market-total-return gross-up (it excludes P/E
    expansion and paid-out dividends), and the tax factor renormalizes each year's
    earnings from its era's statutory rate to today's. Validated to reproduce ERN's
    published adjusted CAPE (Oct-2022 ~21, Mar-2026 ~32.4)."""
    if ti < WINDOW - 1:
        return None
    c_last = C[months[-1]]
    t = months[ti]
    realprice = P[t] * c_last / C[t]                    # present-$ price at ti
    win = months[ti - WINDOW + 1:ti + 1]
    s = 0.0
    for k in win:
        e_real = E[k] if earnings_are_real else E[k] * (c_last / C[k])   # see reinvestment_index
        taxfac = (1.0 - TAX_NOW) / (1.0 - statutory_rate(k[0]))
        s += e_real * taxfac * (G[t] / G[k])           # gross up for retained-earnings reinvestment
    avg = s / WINDOW
    return realprice / avg if avg > 0 else None


def pick_current(ern, ratio, std_fresh, better_fresh, fresh_ym, today=None):
    """Which current better CAPE to ship: (value, source, as-of date, standard).

    ERN's published CAPE.2 when his sheet is fresh, sane and agrees with our own
    computation (see ERN_SHEET for how "agrees" is measured), else our computed
    value. `standard` is the standard CAPE from the same date as the value
    chosen -- his CAPE.1, or Shiller's newest -- for the sanity checks to compare
    against.
    """
    today = today or date.today()
    why = None
    if ern is None:
        why = "ERN sheet unavailable or not recognized"
    elif not (5 < ern["cape2"] < 80 and ern["cape2"] < ern["cape1"]):
        why = f"ERN values implausible (CAPE.1={ern['cape1']}, CAPE.2={ern['cape2']})"
    elif today - ern["asOf"] > timedelta(days=ERN_MAX_AGE_DAYS):
        why = f"ERN sheet stale (as of {ern['asOf']})"
    elif abs((ern["cape2"] / ern["cape1"]) / ratio - 1) > ERN_MAX_DIVERGENCE:
        why = (f"ERN adjustment {ern['cape2'] / ern['cape1']:.3f} (CAPE.2/CAPE.1) is more than "
               f"{ERN_MAX_DIVERGENCE:.0%} from ours, {ratio:.3f}")
    elif abs(ern["cape1"] / std_fresh - 1) > level_gap_allowed(fresh_ym, today):
        why = (f"ERN CAPE.1 {ern['cape1']} is more than {level_gap_allowed(fresh_ym, today):.0%} from "
               f"Shiller's {std_fresh:.2f} ({fresh_ym[0]}-{fresh_ym[1]:02d})")
    if why:
        print(f"  [warn]  {why}; using computed value")
        return better_fresh, "computed (ERN method)", None, std_fresh
    return ern["cape2"], "ERN published (SWR toolbox sheet)", ern["asOf"], ern["cape1"]


def market_years():
    """Year axis to align capeAnnual to (from the existing market-data payload)."""
    for cand in (os.path.join(ROOT, "data", "market-data.json"),
                 os.path.join(ROOT, "js", "market-data.js")):
        if os.path.exists(cand):
            txt = open(cand, encoding="utf-8").read()
            m = re.search(r'"years"\s*:\s*\[([0-9,\s]+)\]', txt)
            if m:
                return [int(x) for x in m.group(1).split(",") if x.strip()]
    sys.exit("FATAL: could not read market-data years to align CAPE series.")


def detect_earnings_basis(months, P, earn, C, published):
    """Return True if the earnings look CPI-adjusted (real), else False, by
    whichever interpretation better matches the source's own published CAPE."""
    ef = ffill(earn, months)
    best = {}
    for real in (False, True):
        cape, _ = standard_cape(months, P, ef, C, real)
        errs = []
        for ym, cv in cape.items():
            # Only trust months with FINAL earnings (>=2 yrs old) for validation.
            if ym in published and ym[0] <= date.today().year - 2:
                errs.append(abs(cv - published[ym]) / published[ym])
        best[real] = sum(errs) / len(errs) if errs else 9.9
    real = best[True] < best[False]
    print(f"  earnings basis: {'REAL (CPI-adj)' if real else 'NOMINAL'} "
          f"(rel err nominal={best[False]*100:.2f}% real={best[True]*100:.2f}%)")
    if min(best.values()) > 0.05:
        sys.exit(f"FATAL: neither earnings interpretation matches Shiller's published CAPE "
                 f"(best rel err {min(best.values())*100:.1f}%). Source format changed.")
    return real, min(best.values())


def emit(payload):
    def g(v):
        return "null" if v is None else f"{v:.4g}"
    lines = ["{"]
    lines.append('"meta":' + json.dumps(payload["meta"], indent=0).replace("\n", " ") + ",")
    lines.append('"latest":' + json.dumps(payload["latest"], indent=0).replace("\n", " ") + ",")
    lines.append('"years":[' + ",".join(str(y) for y in payload["years"]) + "],")
    lines.append('"capeAnnual":[' + ",".join(g(v) for v in payload["capeAnnual"]) + "]")
    lines.append("}")
    pretty = "\n".join(lines)
    banner = (f"// AUTO-GENERATED by tools/fetch_cape.py on {payload['meta']['generated']}."
              "\n// Do NOT edit by hand. Source: Robert Shiller's monthly workbook (shillerdata.com)."
              "\n// capeAnnual = standard real Shiller CAPE at each year-START (January --"
              "\n// observable when that year's withdrawal is made; no look-ahead);"
              "\n// latest.betterCape = ERN total-return + tax-adjusted current valuation."
              "\n// Also attaches the annual series to SWR_DATA.cape for the engine.\n")
    js = (banner + "self.SWR_CAPE = " + pretty + ";\n"
          "if (typeof self !== 'undefined' && self.SWR_DATA) self.SWR_DATA.cape = self.SWR_CAPE.capeAnnual;\n")
    os.makedirs(os.path.join(ROOT, "js"), exist_ok=True)
    os.makedirs(os.path.join(ROOT, "data"), exist_ok=True)

    # Atomic replace: a docker build (or anything else) reading concurrently can
    # never observe a half-written, syntactically-broken file.
    def write_atomic(path, text):
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)

    jsp = os.path.join(ROOT, "js", "cape-data.js")
    write_atomic(jsp, js)
    jsonp = os.path.join(ROOT, "data", "cape-data.json")
    write_atomic(jsonp, pretty + "\n")
    return jsp, jsonp


def main():
    refresh = "--refresh" in sys.argv
    t0 = time.time()
    print("Fetching Robert Shiller's workbook...")
    try:
        wb = shiller.load(fetch, refresh)
    except shiller.ShillerError as e:
        sys.exit(f"FATAL: Robert Shiller's workbook: {e}")
    price, earn, cpi, published = wb["price"], wb["earnings"], wb["cpi"], wb["cape"]
    # Dividend YIELD (%), as the reinvestment math wants it. Blank for the newest
    # months, like earnings; build() carries the last known value forward.
    dyield = {ym: d / price[ym] * 100.0 for ym, d in wb["dividend"].items()}
    print(f"  {wb['url']}\n  rows: price={len(price)} earn={len(earn)} dyield={len(dyield)} "
          f"cpi={len(cpi)} cape={len(published)}")

    months, P, E, Y, C = build(price, earn, dyield, cpi)
    print(f"  aligned {len(months)} months: {months[0]} .. {months[-1]}")

    print("Cross-check our CAPE vs Shiller's own published CAPE:")
    real, relerr = detect_earnings_basis(months, P, earn, C, published)
    cape, pos = standard_cape(months, P, E, C, real)   # pos = {(y,m): month index}
    G = reinvestment_index(months, P, E, Y, C, real)

    # Annual CAPE aligned to the market-data axis, START-OF-YEAR convention:
    # capeAnnual[y] = the JANUARY CAPE of year y. The engine withdraws at the start
    # of each simulated year, so the valuation it acts on must be observable THEN.
    # (Sampling December would leak that year's crash into its own withdrawal
    # decision -- e.g. a 1929 retiree "seeing" the post-crash CAPE in January.)
    # Requiring month==1 also nulls 1880 naturally: the first full 10-yr window
    # lands at Dec-1880, so the series starts Jan-1881 -- exactly where Shiller's
    # own published CAPE begins.
    years = market_years()
    jan = {y: v for (y, m), v in cape.items() if m == 1}
    capeAnnual = [round(jan[y], 4) if y in jan else None for y in years]

    # Adjustment ratio (better/standard) at the last CPI-complete month.
    last = months[-1]
    std_last = cape[last]
    better_last = better_cape(months, P, E, C, real, G, len(months) - 1)
    ratio = better_last / std_last

    # Freshness (ERN adjustment #1): the shipped CURRENT value uses Shiller's most
    # recently PUBLISHED CAPE as the standard (his newest row folds in the latest
    # price and the earnings estimates our own computation only forward-fills),
    # then applies the slowly-moving adjustment ratio for the better CAPE. It is
    # as fresh as his last upload -- about monthly -- which latest.date states.
    fresh_ym = max(published)
    std_fresh = published[fresh_ym]
    better_fresh = std_fresh * ratio

    # ERN spreadsheet anchors: our method must reproduce his PUBLISHED adjusted CAPE.
    def better_at(y, m):
        return better_cape(months, P, E, C, real, G, pos[(y, m)]) if (y, m) in pos else None
    oct22, mar26 = better_at(2022, 10), better_at(2026, 3)

    # Prefer ERN's OWN published CAPE.2 (his toolbox sheet, near-daily) when it is
    # fresh, sane, and agrees with our independently computed value -- so the app
    # shows exactly what his spreadsheet shows. Our computed number stays as the
    # cross-validator and the fallback if his sheet is unreachable/stale/odd.
    raw_ern = fetch(ERN_SHEET, "ern_sheet.csv", refresh, optional=True)
    ern = parse_ern_sheet(raw_ern) if raw_ern is not None else None
    better_used, better_src, as_of, std_ref = pick_current(ern, ratio, std_fresh, better_fresh, fresh_ym)

    latest = {
        "date": as_of.isoformat() if as_of else f"{fresh_ym[0]}-{fresh_ym[1]:02d}",
        "standardCape": round(std_fresh, 2),
        "betterCape": round(better_used, 2),
        "source": better_src,
        "computedBetter": round(better_fresh, 2),
        "ernCape1": round(ern["cape1"], 2) if ern and better_src.startswith("ERN") else None,
        "ratio": round(ratio, 4),
        "computedFrom": f"{last[0]}-{last[1]:02d}",
        "taxRateNow": TAX_NOW,
    }

    # Loud sanity guards -- refuse to ship nonsense.
    checks = [
        ("cross-check rel err < 3%", relerr < 0.03),
        ("standard (fresh) CAPE in 5..80", 5 < std_fresh < 80),
        ("computed better CAPE in 5..80 (validator/fallback)", 5 < better_fresh < 80),
        ("SHIPPED better CAPE in 5..80", 5 < better_used < 80),
        ("better < standard (ERN direction)", better_used < std_ref),
        ("shipped/standard ratio in 0.7..0.95 (same-date standard)", 0.7 < better_used / std_ref < 0.95),
        ("computed-method ratio in 0.7..0.95", 0.7 < ratio < 0.95),
        ("ERN anchor: Oct-2022 adjusted ~21 (got %s)" % (round(oct22, 1) if oct22 else "n/a"),
         oct22 is None or 19.5 < oct22 < 23.0),
        ("ERN anchor: Mar-2026 adjusted ~32.4 (got %s)" % (round(mar26, 1) if mar26 else "n/a"),
         mar26 is None or 30.0 < mar26 < 34.5),
        ("annual series starts 1881 (Shiller's own start)",
         capeAnnual[years.index(1881)] is not None and
         all(capeAnnual[i] is None for i in range(len(years)) if years[i] < 1881)),
        ("annual series contiguous 1881+ (no interior gaps)",
         all(v is not None for v in capeAnnual[years.index(1881):])),
        # Start-of-year (January) anchors vs Shiller's published series -- these
        # FAIL if the sampling ever regresses to year-END values (look-ahead).
        ("Jan-1929 ~27 pre-crash (got %s)" % capeAnnual[years.index(1929)],
         24 < capeAnnual[years.index(1929)] < 30),
        ("Jan-2000 ~43.6 dot-com peak (got %s)" % capeAnnual[years.index(2000)],
         40 < capeAnnual[years.index(2000)] < 47),
        ("Jan-1921 all-time-low region (got %s)" % capeAnnual[years.index(1921)],
         capeAnnual[years.index(1921)] < 7),
        ("annual CAPEs all positive where present", all(v is None or v > 0 for v in capeAnnual)),
    ]
    ok = True
    for name, passed in checks:
        print(f"  [{'PASS' if passed else 'FAIL'}] {name}")
        ok = ok and passed
    if not ok:
        sys.exit("FATAL: CAPE sanity checks failed -- not writing data.")
    print("CAPE history already shipped must come out the same:")
    cape_history_unchanged(years, capeAnnual, accept=ACCEPT_FLAG in sys.argv)

    payload = {
        "meta": {
            "generated": date.today().isoformat(),
            "source": wb["url"] + "  (Robert Shiller's workbook: S&P 500 price, dividends, "
                                  "earnings, CPI and CAPE, monthly)",
            "method": ("capeAnnual = standard real Shiller CAPE at each year-START (January; "
                       "10-yr real earnings avg) so the backtest only uses information "
                       "observable at withdrawal time. latest.standardCape = "
                       "Shiller's most recent published CAPE; latest.betterCape = that times "
                       "the ERN adjustment ratio -- EPS grossed up by the retained-earnings "
                       "yield (earnings yield minus dividend yield) and tax-normalized to "
                       "today's %d%% statutory rate. Reproduces ERN's published adjusted CAPE "
                       "(Oct-2022 ~21, Mar-2026 ~32.4). See "
                       "earlyretirementnow.com/2022/10/05/building-a-better-cape-ratio/ and "
                       "his SWR-Series-Part-54 toolbox."
                       % int(TAX_NOW * 100)),
            "window_months": WINDOW,
            "earnings_basis": "real" if real else "nominal",
            "firstYear": years[0],
            "lastYear": years[-1],
        },
        "latest": latest,
        "years": years,
        "capeAnnual": capeAnnual,
    }
    jsp, jsonp = emit(payload)
    print("\nWrote:")
    print(" ", os.path.relpath(jsp, ROOT))
    print(" ", os.path.relpath(jsonp, ROOT))
    print(f"\nLatest ({latest['date']}): standard CAPE {latest['standardCape']} (Shiller), "
          f"better CAPE {latest['betterCape']}  [source: {latest['source']}; "
          f"computed-method value {latest['computedBetter']}].")
    print(f"ERN anchors: Oct-2022 adjusted={round(oct22,1) if oct22 else 'n/a'} (ERN ~21), "
          f"Mar-2026 adjusted={round(mar26,1) if mar26 else 'n/a'} (ERN 32.37).")
    ny = [i for i in range(len(years)) if capeAnnual[i] is not None]
    print("Annual sample:", ", ".join(f"{years[i]}={capeAnnual[i]}"
          for i in (ny[0], ny[len(ny)//2]) if True), f", {years[-1]}={capeAnnual[-1]}")
    print(f"\nDone in {time.time() - t0:.1f}s.")


if __name__ == "__main__":
    main()
