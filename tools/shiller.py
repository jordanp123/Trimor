"""shiller.py -- Robert Shiller's monthly U.S. stock-market workbook.

The source of record for WebSWR's CPI, its 1871-1927 stock and bond
reconstruction, and its CAPE series. Shared by fetch_data.py and fetch_cape.py.

Until November 2026 the pipeline read these series from multpl.com, which
republished this workbook. multpl went offline (its server refuses connections),
so the pipeline now reads the primary source directly. Checked against multpl's
last downloads: the January prices and 10-year yields are identical, and the
dividend yields and CPI agree to multpl's two-decimal rounding.

Where the file lives
--------------------
Shiller publishes it on shillerdata.com, a GoDaddy site-builder page. Every
upload gets a NEW download URL (the old one keeps serving the old file), so the
link is read from the page on each run. Only a link on the site's file host,
under Shiller's own account and named ie_data.xls, is accepted: a changed or
tampered page can at most name another ie_data.xls in his account, and that file
must still pass every check here and in the callers.

What is read
------------
The "Data" sheet, by column position. (The header text lives in a string table
the stdlib reader deliberately skips.)
    0  date, YYYY.MM (.1 means October)     1  S&P Composite price
    2  dividend, nominal, 12-month          3  earnings, nominal, 12-month
    4  CPI-U                                6  10-year Treasury yield, %
   12  CAPE, Shiller's own
ANCHORS pins every column to months that are long final, so a column that moves
or changes meaning stops the run instead of being read as something else.

The newest rows are provisional
-------------------------------
Shiller extrapolates CPI for months the BLS has not published yet and replaces
it later: his July 2026 upload had June CPI at 336.17, and the BLS published
333.95. His November 2026 upload put October's CPI in the September row.
Dividends and earnings are blank for the latest months. Anything that has to be
final -- the annual inflation series -- uses final_months(), or a value the BLS
itself confirms.

Pure standard library (plus the local xls.py reader).
"""

import math
import re

import xls

PAGE_URL = "https://shillerdata.com/"
_ACCOUNT = "e5e77e0b-59d1-44d9-ab25-4763ac982e53"   # Shiller's site's file area on GoDaddy's CDN
_LINK = re.compile(r"//img1\.wsimg\.com/blobby/go/" + _ACCOUNT + r"/downloads/"
                   r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/ie_data\.xls")
FILE_URL = "https://img1.wsimg.com/blobby/go/" + _ACCOUNT + "/downloads/{}/ie_data.xls"

COLUMNS = {"price": 1, "dividend": 2, "earnings": 3, "cpi": 4, "gs10": 6, "cape": 12}
FIRST_MONTH = (1871, 1)
# The dataset has shipped through 2025, so a workbook ending earlier has lost rows.
MIN_LAST_MONTH = (2025, 12)
# Values from months that are long final. The July and November 2026 uploads agree
# on every digit. A tolerance of 0.5% passes float noise and a tiny revision, and
# fails any column that has moved: these series differ by far more than that.
ANCHORS = {
    (1871, 1):  {"price": 4.44, "dividend": 0.26, "earnings": 0.40, "cpi": 12.464061, "gs10": 5.32},
    (1929, 9):  {"price": 31.30, "dividend": 0.94, "earnings": 1.552, "cpi": 17.3,
                 "gs10": 3.393333, "cape": 32.563789},
    (1932, 6):  {"price": 4.77, "dividend": 0.66, "earnings": 0.51, "cpi": 13.6,
                 "gs10": 3.525833, "cape": 5.565059},
    (2000, 1):  {"price": 1425.59, "dividend": 16.713333, "earnings": 49.096667, "cpi": 168.8,
                 "gs10": 6.66, "cape": 43.772578},
    (2008, 12): {"price": 877.56, "dividend": 28.39, "earnings": 14.88, "cpi": 210.228,
                 "gs10": 2.42, "cape": 15.376081},
}
ANCHOR_TOL = 0.005
# How many of the newest rows may still hold estimates. Two were estimates in both
# uploads examined; the November one also had a wrong figure three rows back.
PROVISIONAL_ROWS = 3


class ShillerError(Exception):
    """The page or the workbook is not what this module knows how to read."""


def workbook_url(page_html):
    """(url, blob id) of the one ie_data.xls the page links to."""
    ids = sorted(set(_LINK.findall(page_html)))
    if not ids:
        raise ShillerError(f"{PAGE_URL} no longer links an ie_data.xls in Shiller's account")
    if len(ids) > 1:
        raise ShillerError(f"{PAGE_URL} links {len(ids)} different ie_data.xls files; refusing to guess")
    return FILE_URL.format(ids[0]), ids[0]


def _month(value):
    year = int(value)
    month = round((value - year) * 100)
    return (year, month) if 1 <= month <= 12 else None


def _next(ym):
    y, m = ym
    return (y + 1, 1) if m == 12 else (y, m + 1)


def from_cells(cells):
    """{(row, col): number} of the Data sheet -> {"months": [(y, m), ...], name: {(y, m): value}}.

    Raises ShillerError unless the dates are one unbroken monthly run from January
    1871, price, CPI and the 10-year yield are filled for every month, and every
    column reads its anchor values.
    """
    rows = sorted(r for (r, c), v in cells.items() if c == 0 and 1871.0 <= v < 2101.0)
    months = [_month(cells[(r, 0)]) for r in rows]
    if not months or None in months:
        raise ShillerError("the date column is not recognisable")
    if months[0] != FIRST_MONTH:
        raise ShillerError(f"the data starts {months[0][0]}-{months[0][1]:02d}, not January 1871")
    for a, b in zip(months, months[1:]):
        if b != _next(a):
            raise ShillerError(f"the dates jump from {a[0]}-{a[1]:02d} to {b[0]}-{b[1]:02d}")
    if months[-1] < MIN_LAST_MONTH:
        raise ShillerError(f"the data ends {months[-1][0]}-{months[-1][1]:02d}, before "
                           f"{MIN_LAST_MONTH[0]}-{MIN_LAST_MONTH[1]:02d}; rows have been lost")

    out = {"months": months}
    for name, col in COLUMNS.items():
        series = {}
        for r, ym in zip(rows, months):
            v = cells.get((r, col))
            # Blank is missing, and so is 0 or less: none of these series can be,
            # and the workbook writes 0 into some derived cells it has no data for.
            if v is not None and math.isfinite(v) and v > 0:
                series[ym] = v
        out[name] = series
    for name in ("price", "cpi", "gs10"):
        missing = [ym for ym in months if ym not in out[name]]
        if missing:
            raise ShillerError(f"{name} (column {COLUMNS[name]}) is blank for {len(missing)} month(s), "
                               f"first {missing[0][0]}-{missing[0][1]:02d}")
    for ym, want in ANCHORS.items():
        for name, w in want.items():
            got = out[name].get(ym)
            if got is None or abs(got / w - 1) > ANCHOR_TOL:
                raise ShillerError(f"column {COLUMNS[name]} ({name}) reads {got} for {ym[0]}-{ym[1]:02d}, "
                                   f"expected {w}: the workbook's layout has changed")
    return out


def parse(data):
    """Workbook bytes -> the dict from_cells() returns."""
    try:
        cells = xls.read_sheet(data, "Data")
    except xls.XlsError as e:
        raise ShillerError(f"the workbook could not be read ({e})") from e
    return from_cells(cells)


def final_months(wb):
    """The months whose figures are final: all but the newest PROVISIONAL_ROWS."""
    return wb["months"][:-PROVISIONAL_ROWS]


def load(fetch, refresh):
    """Find, download and parse the current workbook with the caller's fetch(),
    which applies that script's network rules (no redirects, a size cap, retries)
    and exits on failure. Raises ShillerError for a page or file it cannot use."""
    page = fetch(PAGE_URL, "shillerdata.html", refresh)
    url, blob = workbook_url(page)
    # Cached under the upload's own id: a new upload can never be served from an
    # older file's cache entry.
    wb = parse(fetch(url, f"ie_data-{blob}.xls", refresh, binary=True))
    wb["url"] = url
    return wb
