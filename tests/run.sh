#!/bin/sh
# All headless tests, on macOS or Linux (no browser, no packages).
#   tests/run.sh           run engine tests + UI smoke test
# Concatenates the relevant modules into a bundle and runs each with tests/runjs.sh:
# in macOS's JavaScriptCore, or in Node where that doesn't exist.
DIR=$(cd "$(dirname "$0")/.." && pwd)
fail=0

runbundle() {
  label=$1; shift
  BUNDLE=$(mktemp /tmp/swr_test.XXXXXX.js)
  cat "$@" > "$BUNDLE"
  echo "== $label =="
  sh "$DIR/tests/runjs.sh" "$BUNDLE"; rc=$?
  rm -f "$BUNDLE"
  [ $rc -ne 0 ] && fail=1
  echo ""
}

runbundle "engine + Monte Carlo" \
  "$DIR/tests/_shim.js" "$DIR/js/market-data.js" "$DIR/js/cape-data.js" "$DIR/js/mortality-data.js" "$DIR/js/stats.js" \
  "$DIR/js/core.js" "$DIR/js/montecarlo.js" "$DIR/js/mortality.js" "$DIR/js/amortize.js" "$DIR/js/compound.js" "$DIR/js/qrcode.js" "$DIR/tests/test_core.js"

runbundle "UI smoke (headless DOM)" \
  "$DIR/tests/dom_shim.js" "$DIR/js/market-data.js" "$DIR/js/cape-data.js" "$DIR/js/mortality-data.js" "$DIR/js/stats.js" \
  "$DIR/js/core.js" "$DIR/js/montecarlo.js" "$DIR/js/mortality.js" "$DIR/js/amortize.js" "$DIR/js/compound.js" "$DIR/js/charts.js" "$DIR/js/qrcode.js" \
  "$DIR/js/ui.js" "$DIR/tests/smoke_ui.js"

runbundle "security (hostile hash + input caps)" \
  "$DIR/tests/_hostile_hash.js" "$DIR/tests/dom_shim.js" "$DIR/js/market-data.js" "$DIR/js/cape-data.js" "$DIR/js/mortality-data.js" "$DIR/js/stats.js" \
  "$DIR/js/core.js" "$DIR/js/montecarlo.js" "$DIR/js/mortality.js" "$DIR/js/amortize.js" "$DIR/js/compound.js" "$DIR/js/charts.js" "$DIR/js/qrcode.js" \
  "$DIR/js/ui.js" "$DIR/tests/security_test.js"

# Late answers: Monte Carlo runs and solvers finish after the user has moved on to
# another plan, a print or a search. The bundles above have no Worker, so there everything
# is answered at once; this one has a stand-in that does the real js/worker.js's work
# when the test says so.
runbundle "late answers (Monte Carlo results stay with their plan)" \
  "$DIR/tests/dom_shim.js" "$DIR/tests/fake_worker.js" "$DIR/js/market-data.js" "$DIR/js/cape-data.js" "$DIR/js/mortality-data.js" "$DIR/js/stats.js" \
  "$DIR/js/core.js" "$DIR/js/montecarlo.js" "$DIR/js/mortality.js" "$DIR/js/amortize.js" "$DIR/js/compound.js" "$DIR/js/charts.js" "$DIR/js/qrcode.js" \
  "$DIR/js/worker.js" "$DIR/js/ui.js" "$DIR/tests/late_answers.js"

# The data pipeline against the calendar: a newly published year must be
# accepted with nobody editing the pipeline (it once pinned "ends 2025", which
# would have stopped every deploy in January), and a year still in progress or
# a dataset that lost years must be refused. Also the rules for reading Robert
# Shiller's workbook (finding the upload, refusing a changed layout, keeping
# provisional CPI out, refusing changed history). No network.
echo "== data pipeline (year rollover, Shiller workbook rules) =="
if python3 "$DIR/tools/test_pipeline.py"; then :; else fail=1; fi
echo ""

# The data files run as scripts in every visitor's browser, so the nightly job may
# publish them only if they hold data and nothing else, and no figure that the site
# already has may have changed.
echo "== data files hold nothing but data, and the figures they should =="
if python3 "$DIR/tests/only_data_test.py"; then :; else fail=1; fi
echo ""

# The download that makes those files must leave nothing running, also when update.sh is
# ended half-way, and be unable to make namespaces. Tries that for real as root or with
# podman; without either, only that the download is then refused.
echo "== the data download's own process space =="
if python3 "$DIR/tests/set_apart_test.py"; then :; else fail=1; fi
echo ""

# The stdlib .xls reader the data pipeline uses for its Shiller cross-check.
echo "== xls reader (OLE2 + BIFF8) =="
if python3 "$DIR/tools/test_xls.py"; then :; else fail=1; fi
echo ""

# Deployment parity: the Docker and Podman stacks must stay equivalent.
echo "== deployment parity (docker compose vs podman quadlets) =="
if python3 "$DIR/tests/deploy_parity.py"; then :; else fail=1; fi
echo ""

# Signed-commit gate: the nightly deploy must refuse unsigned and foreign-signed
# commits, and come to an end whatever GitHub sends. Runs the gate's exact text from both
# update scripts against real throwaway repositories (needs git and ssh-keygen: both stock on macOS, and in the
# packages git and openssh-client on Linux).
echo "== signed-commit gate (only commits signed by a trusted key deploy) =="
if bash "$DIR/tests/signed_deploy_test.sh"; then :; else fail=1; fi
echo ""

# Base-image age: pulling an image its publisher has retired succeeds every
# night, so the update scripts must say when the nginx they build on has stopped
# being rebuilt. Runs that check's exact text from both scripts against a
# stand-in for podman/docker (neither is needed here).
echo "== base-image age check (an image nobody rebuilds is reported) =="
if bash "$DIR/tests/base_image_age_test.sh"; then :; else fail=1; fi
echo ""

# The nightly job's log: a new file each week (or day, or month), and never a lost
# line. Runs the code that both update scripts carry on chosen dates.
echo "== update logs (a new file each week, nothing lost) =="
if bash "$DIR/tests/update_log_test.sh"; then :; else fail=1; fi
echo ""

# System-call filters: each container may make only the calls its program needs.
# Works out what the kernel would answer from the real filter files, for calls
# that must be refused (this year's kernel break-outs among them) and for calls
# nginx and cloudflared can't do without.
echo "== system-call filters (what each container may ask of the kernel) =="
if python3 "$DIR/tests/seccomp_test.py"; then :; else fail=1; fi
echo ""

# Nightly runs, start to finish: a new image or filter that makes a container crash,
# never answer or never connect must be replaced by the last one that worked, and the
# log must say so. Whatever goes wrong with nginx or its image, the tunnel still gets its
# update, and the other way round. And whatever goes wrong with the data, nothing of it may reach the
# site, while nginx and the tunnel still get their updates. The same goes for the code: of a
# commit that is refused, hostile ones here, nothing may be built, published or run. Runs
# both update scripts as they are, with stand-ins for podman and docker.
echo "== nightly update runs (what doesn't work is taken back, what is refused is never used) =="
if bash "$DIR/tests/update_run_test.sh"; then :; else fail=1; fi
echo ""

# Worker parity: Monte Carlo options must survive every hop from the page
# to the engine. The engine tests call mc.run directly, so nothing else in
# this suite ever crosses the postMessage boundary where a field can be
# silently dropped (blockMin/blockMax shipped inert for two commits that way).
echo "== worker parity (page options reach the Monte Carlo engine) =="
if python3 "$DIR/tests/worker_parity.py"; then :; else fail=1; fi
echo ""

# Info toggles: the markup and ui.js's INFO table must agree, and no warning or
# live status line may ever sit behind a toggle (the conservative rule).
echo "== info toggles (index.html vs ui.js; warnings stay visible) =="
if python3 "$DIR/tests/info_parity.py"; then :; else fail=1; fi
echo ""

# Share links are untrusted input: a fixed set of hostile links (hand-built worst
# cases plus a seeded random batch), one fresh page load each. Every load must be
# refused or run cleanly -- no crash, no NaN on screen, no blank dropdown -- and
# must restore the link completely. Random links are how a restore that stopped
# partway (silently dropping every income/expense row) was found.
echo "== share-link fuzz (hostile links, one page load each) =="
if python3 "$DIR/tests/fuzz_links.py"; then :; else fail=1; fi
echo ""

# Choice fields: a share link's value must be one the page offers, so ui.js's
# list of allowed values must match index.html's <option>s exactly.
echo "== choice fields (index.html options vs ui.js SELECT_OPTIONS) =="
if python3 "$DIR/tests/select_parity.py"; then :; else fail=1; fi
echo ""

# Guard: every runtime module must actually be referenced by index.html. (The
# headless bundles load them regardless, so only this catches a missing <script>.)
echo "== index.html references all runtime scripts =="
miss=0
for f in market-data cape-data mortality-data stats core montecarlo mortality amortize compound charts qrcode ui; do
  grep -q "js/$f.js" "$DIR/index.html" || { echo "  MISSING <script src=\"js/$f.js\"> in index.html"; miss=1; fail=1; }
done
[ $miss -eq 0 ] && echo "  ok: all 12 runtime scripts referenced"
echo ""

[ $fail -eq 0 ] && echo "ALL GREEN" || echo "SOME TESTS FAILED"
exit $fail
