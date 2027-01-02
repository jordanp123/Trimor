# WebSWR — Safe Withdrawal Rate & Monte Carlo Simulator

A self-contained, **client-side** retirement calculator in the spirit of cFIREsim.
It runs your portfolio through every historical sequence of returns since **1871**
and through **Monte Carlo** simulation, entirely in your browser — no account, no
server, no tracking, and **zero runtime dependencies**.

## Features

- **Historical engine** — replays every N-year retirement that fits the dataset
  (e.g. with data through 2025, a 30-year plan is tested starting 1871, 1872, … 1996).
- **Monte Carlo** — four methods, run off the UI thread in a Web Worker:
  *block bootstrap* (resample runs of consecutive years) with runs of varying
  length, the default, or of a fixed one, *bootstrap* (resample single years), and
  *parametric* (normal distribution fit to history).
- **Withdrawal strategies** — Constant dollar (the “4% rule”), Percentage of
  portfolio, CAPE-based (Big ERN's dynamic rule), Guyton-Klinger guardrails, and VPW
  (variable percentage).
- **Asset classes** — stocks, 10-yr Treasuries, cash (T-bills), gold, plus
  corporate bonds, real estate and US small-cap. Annual rebalancing.
- **Cash flows** — Social Security / pensions and one-off or recurring
  expenses/income, each with an optional inflation (COLA) toggle.
- **Inflation** — historical CPI or a fixed rate. Fees and a simplified tax rate.
- **Max-spending solver** — finds the highest constant spending that meets a
  target success rate, against **history or Monte Carlo**.
- **Real or nominal** balance chart, ending-value distribution, and the
  worst / median / best cycles highlighted.
- **"Rich, broke, or dead?"** — overlays SSA life-table survival odds on your
  outcomes, so you can see whether you're more likely to outlive your money or to
  pass away with a surplus.
- **Loan calculator** — a separate tab amortizes any fixed-rate loan (mortgage,
  car, student loan): payment, total interest, payoff time, balance/interest
  chart, yearly schedule, and how extra payments cut both.
- **Shareable links** — your whole scenario is encoded in the URL hash (no server).
- Light / dark theme, responsive, and an in-app **Help** panel.

## Run it

It’s a static site. The recommended way (enables the Web Worker) is any static
file server:

```sh
cd WebSWR
python3 -m http.server 8000
# open http://localhost:8000
```

You can also just open `index.html` from disk (`file://`). Everything works; the
only difference is that browsers block Web Workers on `file://`, so Monte Carlo
and the solver automatically run on the main thread instead.

A local copy will also show a notice that its data hasn't been refreshed, once
the committed data is more than three days old. That's accurate, not a fault:
the data files in the repo are a snapshot until you re-run the pipeline (see
[How the data is built](#how-the-data-is-built)); a deployed copy refreshes
nightly and never shows it unless that refresh stops.

There is **no build step** — the scripts are plain classic `<script>` files.

## Host it yourself

The repo ships the production deployment two equivalent ways — a hardened
`nginx/nginx-unprivileged` container behind a `cloudflared` tunnel, refreshed
daily (fetch → verify every new commit is signed by a key you listed → regenerate
market/CAPE data → rebuild → restart → check that both containers work, or go back
to what did):

- **[`deploy/`](deploy/) — rootless Podman + systemd Quadlets.** What this
  project's own server runs: no root-owned daemon, the daily job runs
  unprivileged, and the tunnel token lives in a podman secret. One command to
  set up: `./deploy/install.sh`.
- **Docker Compose** (below) — `docker-compose.yaml` + `update.sh`.

Both read the same `config.webswr`, and `tests/deploy_parity.py` fails the test
suite if their hardening, UIDs, limits, network rules or deploy-script
invariants ever drift apart. In both, each container may make only the system
calls its program needs
([how, and how to try it on your host](deploy/README.md#the-system-call-filters)).

### Docker Compose

Every deploy-specific value (repo URL, checkout dir, container UIDs/names, URL
path) lives in **one file**:

1. `mkdir -p /root/webswr && cd /root/webswr` (any base directory works)
2. Copy [`config.webswr.example`](config.webswr.example) to `config.webswr` and edit it
3. Create `.env` with your tunnel secret: `TUNNEL_TOKEN=...` (`chmod 600 .env`) —
   make the tunnel in the Cloudflare Zero Trust dashboard and route your
   hostname/path to `http://<STACK_NAME>:8080`
4. List the key(s) allowed to deploy in `/root/.config/webswr/allowed_signers` —
   `update.sh` takes over no commit that isn't signed by one of them (see
   [Signed commits](deploy/README.md#signed-commits-the-deploy-gate))
5. `curl -fsSLO https://raw.githubusercontent.com/jordanp123/Trimor/main/update.sh`
   (or your fork) and run `bash update.sh` — it clones, fetches fresh data,
   builds and starts everything
6. Root crontab for the daily refresh: `0 5 * * * cd /root/webswr/Trimor && bash update.sh`

`config.webswr` is gitignored and sits in the webroot next to `.env`, so the
nightly update can never overwrite your settings. It contains no secrets.

See [`deploy/`](deploy/) for the Podman path, including a step-by-step guide for
**converting an existing Docker deployment** — it runs both stacks side by side
so the cutover has no downtime and rolls back with one command.
(`podman-compose up -d` on the compose file usually works too.)

## Tests

All tests run headlessly on macOS or Linux, with no browser and no packages to
install from npm or PyPI:

```sh
sh tests/run.sh
```

The JavaScript ones run in macOS's own **JavaScriptCore** (`osascript`), or in
**Node** where that doesn't exist. Besides that, the suite needs Python 3, Git and
`ssh-keygen`. On Debian or Ubuntu:
`sudo apt install nodejs python3 git openssh-client`.

Three suites run: the engine + Monte Carlo math (validated against known results
like the 4% rule ≈ 97% and SAFEMAX ≈ 3.8%), a UI smoke/integration test that
drives the real form-to-render path through a tiny DOM shim, and a **security
suite** that loads the app with a hostile share-link and asserts the input
bounds hold (see `SECURITY.md`). A **fuzz test** then loads the page with 41
hostile share links (hand-built worst cases plus a seeded random batch, so a
failure reproduces exactly) and checks that each is refused or runs cleanly, and
that the link was restored in full: every row, and every value the page doesn't
deliberately reformat (money fields) or reset (an unknown dropdown choice). One
more runs the page beside a stand-in for its background worker that answers
late, or not at all, and checks that every result stays with the plan it was
made for. Alongside them, Python checks keep the Docker and Podman deployments
in step, a deploy-gate test runs the update scripts' signature check against
real signed, unsigned and foreign-signed commits, and another checks that those
scripts warn when the nginx image they build on has stopped being updated, and a
third that their log starts a new file each week without losing a line. Two more
cover the containers themselves: one works out what the system-call filters
would answer, for calls that must be refused and for calls the programs need;
the other runs both update scripts from start to finish through more than 70
situations, such as a new image that crashes, one that tries to forge the log,
a new filter that gets in a program's way, a download that is refused, or a hostile
commit (none of which may reach the site). No test needs Podman or Docker, so they can't show how
the real ones behave: `deploy/seccomp/try.sh` does that for the filters, on the
server. (One uses Podman where it is installed: whether the
nightly download really is cut off, and ends when the script does, can't be tried
without extra user IDs.)

## How the data is built

`js/market-data.js` (and `data/market-data.json` for auditing) are generated by a
reproducible, **standard-library-only** Python pipeline:

```sh
python3 tools/fetch_data.py            # uses cached downloads if present
python3 tools/fetch_data.py --refresh  # force re-download
python3 tools/fetch_cape.py --refresh  # CAPE -> js/cape-data.js (after fetch_data: it uses its years)
python3 tools/fetch_mortality.py       # SSA life table -> js/mortality-data.js
```

Mortality data comes from the **U.S. Social Security Administration** period life
table (public domain). SSA blocks scripted requests, so `fetch_mortality.py`
parses a browser-saved copy at `tools/.cache/ssa_life_table.html` (refresh by
opening the page in a browser and saving it there).

Sources (all public):

- **1928–present** — Aswath Damodaran (NYU Stern) annual total returns for
  stocks, bonds, bills, corporates, real estate, gold and small-cap; inflation
  from **BLS** CPI-U (Dec→Dec), read from Robert Shiller's monthly workbook
  and cross-checked against the BLS's own API.
- **1871–1927** — reconstructed from **Robert Shiller’s** monthly workbook (the
  January-to-January S&P price change plus the dividends paid during the year,
  both measured against the starting price → stock total return; the January
  10-yr yield → a par-bond total return; January CPI → inflation). This
  pre-1928 span is an **annual approximation** and covers stocks, bonds and
  inflation only — gold/cash/corporates/real-estate/small-cap begin in 1928, so
  an allocation that uses them limits cycles to 1928+.
- **CAPE** — Shiller's monthly price, earnings and CPI, checked against his
  own published CAPE (`tools/fetch_cape.py`), plus Big ERN's published
  adjusted CAPE when it is fresh and agrees.

Shiller's workbook ([shillerdata.com](https://shillerdata.com/)) gets a new
download address with every upload, so `tools/shiller.py` reads the link from his
page on each run and checks the file's layout against fixed historical values.
Until November 2026 these series came from multpl.com, which republished the
same workbook and then went offline; the switch reproduced every shipped value
to within multpl's two-decimal rounding. His newest few months are provisional
(CPI he has estimated before the BLS publishes it), so a December counts toward
inflation only once three newer months exist or the BLS confirms the figure.

The 1871–1927 stock returns were corrected in December 2026. They used to add the
December dividend *yield*, which measures the dividends against the price at the
end of the year instead of the money put in at its start. That made bad years
look better than they were (1917: −14.5% instead of −17.5%) and good years a
little worse; over the whole period stocks now grow by 7.8% a year instead of
7.9%.

The pipeline re-validates the reconstruction against Damodaran on overlapping
years on every run and refuses to emit data if a source’s format drifts, so you
can re-run it and `git diff` the JSON to see exactly what changed. It also
refuses a run in which any figure it has already shipped comes out different:
every year of Damodaran's returns, Shiller's CPI and pre-1928 series, and the
CAPE history (all but its newest three years, which Shiller still revises).
History does not change, so a change means a source, or the way it is read, has
-- and nothing reaches the site until a person has looked. One figure is exempt,
within limits: real estate in the newest year is an estimate that Damodaran corrects
in his next update, so it may move by up to two percentage points from the committed
value (the largest correction so far was 1.6), and the run's log says so. Every series
must also stay inside a generous plausible range each year, which is what vets a
newly published year. That year is used only once every series has a figure for it.
When a source genuinely revises past figures, or a method change is deliberate, review
the changes the run lists, re-run `fetch_data.py --refresh --accept-history-change` (and
`fetch_cape.py` with the same flag), and commit the regenerated data.

### Once a year

The data grows by one year every January. A deployed site takes that in its
stride; a few things with a date on them still need a person:

- **January: look at the log once Damodaran has published the new year.** The nightly
  pipeline accepts that year by itself, as soon as he has a figure for every series
  and Shiller's workbook carries a final December CPI for it (confirmed by the BLS,
  or three months old). Until then it leaves the year out, logs what it waits for,
  and refreshes the rest as usual. It still refuses a year that is in progress, and a
  dataset that has lost years. But his January update often revises earlier years as
  well (four of the seven past updates that could be compared did). Then the nightly
  run keeps the data it has, lists what changed and ends in `DATA NOT UPDATED`: review
  it, then regenerate with `--accept-history-change` as described above.
  The Help text's year range and cycle counts are filled in from the data. If
  the newest year has not arrived by March, the site says so in its data notice.
  (`tools/test_pipeline.py` runs these rules against the dates that matter.)
- **When you regenerate the committed data files** (the `fetch_*.py --refresh`
  commands above), tests that quote exact cycle counts or start years need
  re-pinning to the new final year. That is deliberate: the figures get looked
  at once a year.
- **June: the Social Security Trustees Report.** The default benefit cut (share
  paid, and from which year) lives in `index.html`; the hint and the Help text
  cite the report's year.
- **When SSA publishes a new period life table**, save the page from a browser
  and run `fetch_mortality.py` as described above. The Help text also quotes two
  figures from the Trustees' cohort table.
- **If the US corporate tax rate changes**, update `TAX_STEPS` and `TAX_NOW` in
  `tools/fetch_cape.py` (they feed the adjusted CAPE used as a cross-check).
- **The containers' system-call filters** are made from Podman's own list, which
  changes now and then. Make them again from the current one
  ([how](deploy/README.md#once-a-year-make-them-again)).

The pipeline is deliberately strict: if a source changes its format, or a value falls
outside its sanity range, nothing of that download is used and the site keeps its last
good data. Everything else is updated as usual, so a problem with the data never puts
off a security update for nginx or the tunnel. Nor does a commit that is refused, or GitHub
being offline: then the site's code stays as it is, and the log ends in `CODE NOT UPDATED`
([more](deploy/README.md#the-daily-refresh)). The page announces old data itself:
once its data is more than three days old (the job runs nightly, so at least three
runs in a row have brought none), it shows a notice beside the results that its
automatic update has probably stopped. The page can't ask the server anything, so the
notice comes from the data's own generation date, the same one the "Updated" stamp
shows. When it appears, the reason is in `update.log` (Docker Compose) or
`journalctl --user -u webswr-update` (Podman).

## Project layout

```
index.html            app shell, strict Content-Security-Policy, Help modal
css/styles.css        all styles (system fonts only — no web fonts)
js/market-data.js     GENERATED: returns + inflation, 1871 to the last complete year (self.SWR_DATA)
js/stats.js           RNG, percentiles, covariance, Cholesky
js/core.js            simulation engine, withdrawal strategies, solver
js/montecarlo.js      bootstrap / block / parametric Monte Carlo
js/charts.js          dependency-free <canvas> charts
js/ui.js              form + results controller
js/worker.js          Web Worker (heavy Monte Carlo / solver)
data/market-data.json GENERATED: same data as JSON, for diffing/audit
tools/fetch_data.py   reproducible data pipeline (Python stdlib only)
tools/fetch_cape.py   CAPE series + current valuation, same rules
tools/only_data.py    refuses downloaded data files that hold anything but data
tools/set_apart.py    gives the nightly download a process space of its own
tools/shiller.py      finds, reads and checks Robert Shiller's workbook (via tools/xls.py)
tests/                headless tests (engine, UI smoke, security, deployment)
deploy/               the rootless Podman deployment, and both containers' system-call filters
SECURITY.md           threat model and hardening
```

## Disclaimer

Educational tool — **not financial advice**. Past performance does not predict
future results. Data is provided as-is; verify against primary sources before
relying on it for real decisions.
