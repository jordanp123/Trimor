#!/bin/bash
# WebSWR daily deploy (root cron). Order is the failsafe: verify and update the
# checkout before touching the webroot (only commits signed by a key in
# /root/.config/webswr/allowed_signers deploy -- see the signed-commit gate
# below), build the new image before pruning anything -- any failure aborts
# (set -e) and the running container keeps serving last-known-good. Each container
# then has to prove that it works on its new image; if it can't, the image it ran
# before is put back (see "going live" below), and so is its system-call filter if
# that is new. Only the data may fail: then the run goes on with the data the site has,
# so that nginx and the tunnel get their updates, and the log ends in DATA NOT UPDATED.
# The braces make bash parse the whole file before executing any of it, so the
# cp below replacing this script mid-run can't corrupt this run.
#
# All deployment-specific values live in config.webswr (see
# config.webswr.example); this script carries no hardcoded paths, UIDs or
# names. It self-locates: the webroot is wherever config.webswr lives --
# either this script's own directory (webroot copy / fresh bootstrap) or its
# parent (the checkout copy that cron runs).
{
set -eEu

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
# Parent first: when cron runs the CHECKOUT's copy, the webroot is the parent.
# (Also means a config.webswr accidentally committed into a fork's repo can
# never make the checkout itself masquerade as the webroot.)
if [ -f "$SELF_DIR/../config.webswr" ]; then BASE="$(cd "$SELF_DIR/.." && pwd)";
elif [ -f "$SELF_DIR/config.webswr" ]; then BASE="$SELF_DIR";
else
  echo "FATAL: config.webswr not found in $SELF_DIR or its parent." >&2
  echo "Copy config.webswr.example to the webroot as config.webswr and edit it" >&2
  echo "(it sits NEXT TO .env, above the git checkout). Nothing was changed." >&2
  exit 1
fi
# config.webswr is parsed as DATA, never sourced -- a config file should not
# be able to execute code, and a malformed line gets a clear FATAL instead of
# bash noise. KEY=value lines only; last assignment wins; CRLF tolerated.
cfg() { sed -n "s/^$1=//p" "$BASE/config.webswr" | tail -1 | tr -d '\r'; }
REPO_URL="$(cfg REPO_URL)"
CHECKOUT_DIR="$(cfg CHECKOUT_DIR)"
APP_UID="$(cfg APP_UID)"
TUNNEL_UID="$(cfg TUNNEL_UID)"
FETCH_UID="$(cfg FETCH_UID)"
STACK_NAME="$(cfg STACK_NAME)"
SUBPATH="$(cfg SUBPATH)"

# Validate BEFORE touching anything: a typo'd or missing value aborts here
# with the webroot untouched and the running site still serving.
[ -n "$REPO_URL" ] || { echo "FATAL: config.webswr must set REPO_URL" >&2; exit 1; }
case "$CHECKOUT_DIR" in
  *[!A-Za-z0-9._-]*|""|.|..|*..*) echo "FATAL: CHECKOUT_DIR must be a plain directory name (A-Za-z0-9._- and no '..')" >&2; exit 1 ;;
esac
case "$SUBPATH" in
  .) ;; # sanctioned: serve at the domain root
  *[!A-Za-z0-9._-]*|""|*..*) echo "FATAL: SUBPATH must be a plain path segment (A-Za-z0-9._- and no '..') or '.'" >&2; exit 1 ;;
esac
case "$STACK_NAME" in
  *[!A-Za-z0-9_-]*|"") echo "FATAL: STACK_NAME must be non-empty, characters A-Za-z0-9_-" >&2; exit 1 ;;
esac
case "$APP_UID" in
  *[!0-9]*|"") echo "FATAL: APP_UID must be numeric" >&2; exit 1 ;;
esac
case "$TUNNEL_UID" in
  *[!0-9]*|"") echo "FATAL: TUNNEL_UID must be numeric" >&2; exit 1 ;;
esac
case "$FETCH_UID" in
  *[!0-9]*|""|0) echo "FATAL: FETCH_UID must be a non-root numeric UID (65534 = nobody)" >&2; exit 1 ;;
esac
command -v setpriv >/dev/null || { echo "FATAL: setpriv (util-linux) is required to drop privileges for the data fetchers" >&2; exit 1; }
# docker compose reads these for variable substitution (user:, names, SUBPATH).
export APP_UID TUNNEL_UID STACK_NAME SUBPATH

# >>> log file ----------------------------------------------------------------
# Byte-identical in update.sh and deploy/bin/webswr-update.sh: deploy_parity.py
# compares the two copies, and update_log_test.sh runs them on chosen dates.
#
# Every run, by timer or by hand, is written down: a start line, the deployed
# commit and images, and an OK or ABORTED line. So a run that stopped halfway, or
# a deploy that shouldn't have happened, shows at a glance and not just as
# mysteriously stale data.
#
# A new file starts every week (or day, or month: LOG_PERIOD in config.webswr), so
# that none gets too long to read. They are in logs/, the newest 60 are kept, and
# update.log is a link to the current one. None of this gets into the image: a
# build sees only what .dockerignore lets through.
open_log() {
  local dir="$BASE/logs" day weekday now name old
  read -r day weekday now <<< "$(date -u '+%F %u %s')"
  case "$(cfg LOG_PERIOD)" in
    day*|daily*) name="$day" ;;
    month*)      name="${day%-*}" ;;
    *) now=$((now - (weekday - 1) * 86400))   # Monday. (-d is Linux's way, -r the Mac's.)
       name="week-of-$(date -u -d "@$now" +%F 2>/dev/null || date -u -r "$now" +%F)" ;;
  esac
  LOG="$dir/$name.log"

  # Owner-only: the logs carry paths, commit ids and image ids, and a host that runs
  # several stacks has other accounts that have no business reading them.
  mkdir -p "$dir"
  chmod 700 "$dir"
  # An update.log that is a file, not a link, is from the time when there was only
  # one (or an editor replaced the link). Nothing is thrown away: it moves to logs/.
  for old in "$BASE/update.log.1" "$BASE/update.log"; do
    if [ -f "$old" ] && [ ! -L "$old" ]; then
      cat "$old" >> "$dir/until-$day.log"
      rm -f "$old"
    fi
  done
  if [ -s "$LOG" ]; then echo >> "$LOG"; else : > "$LOG"; fi   # a blank line between runs
  chmod 600 "$dir"/*.log
  ln -sfn "logs/$name.log" "$BASE/update.log"
  ls -1t "$dir"/*.log | tail -n +61 | while IFS= read -r old; do rm -f "$old"; done
}

# plain_text -- pass its input on as plain text: printable ASCII, tabs and line ends.
# What a container, an image or a download says can hold anything, and a terminal that
# shows the log obeys control characters: they can hide lines or change what others say.
plain_text() {
  local LC_ALL=C line
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "${line//[^[:print:][:blank:]]/}"
  done
}
open_log
# <<< log file ----------------------------------------------------------------
# The two programs that write the log ignore signals, and stop by themselves once this
# script has ended. Otherwise its closing line could get lost: systemd ends whatever is
# left of a job as soon as the main script is done.
exec > >(trap '' INT TERM; plain_text | tee -a "$LOG") 2>&1
echo "=== update run started $(date -u +%FT%TZ) ==="
NO_DATA=""   # why this run has no new data, if it has none
trap 'echo "=== ABORTED (exit $?) $(date -u +%FT%TZ)${NO_DATA:+, and the data was not updated} ==="' ERR

CHECKOUT="$BASE/$CHECKOUT_DIR"

# Every git call from here on -- the gate's included -- carries safe.directory.
# Failure insurance: if a previous run died between the blanket $APP_UID chown
# and the root:root restore below, the checkout is left $APP_UID-owned and
# root's git would refuse it ("dubious ownership").
git() { command git -c safe.directory="$CHECKOUT" "$@"; }

# >>> signed-commit gate ------------------------------------------------------
# Byte-identical in update.sh and deploy/bin/webswr-update.sh: deploy_parity.py
# fails the suite if the two copies drift, and signed_deploy_test.sh runs this
# exact text against real signed, unsigned and foreign-signed commits.
#
# Why: this job deploys whatever the GitHub repo's branch holds, so without a
# check a stolen GitHub login would reach every visitor by the next morning. A
# signature from a key the operator listed proves a commit came from the
# operator's own machine, whoever controls the GitHub account.
#
# The trust list (allowed_signers, one key per line) lives OUTSIDE the webroot
# and the checkout, so no commit -- signed or not -- can edit it. Every check
# runs BEFORE the checkout moves: any doubt aborts the run, and the site keeps
# serving the last build that passed.

# check_signers FILE -- refuse to deploy without a trust list we can rely on.
check_signers() {
  local f="$1" v p
  command -v ssh-keygen >/dev/null || {
    echo "FATAL: ssh-keygen (OpenSSH) is required to verify commit signatures" >&2; return 1; }
  v="$(git --version | sed -n 's/^git version \([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1.\2/p')"
  case "$v" in
    ""|1.*|2.[0-9]|2.[12][0-9]|2.3[0-3])
      echo "FATAL: git ${v:-(unknown version)} cannot verify SSH commit signatures; 2.34+ is required" >&2
      return 1 ;;
  esac
  if [ -h "$f" ]; then
    echo "FATAL: $f is a symlink -- the trusted-signer list must be a regular file" >&2; return 1
  fi
  if [ ! -f "$f" ]; then
    echo "FATAL: no trusted-signer list at $f -- refusing to deploy." >&2
    echo "  Every deployed commit must be signed by a key listed there. Add one line per" >&2
    echo "  signer, built from the PUBLIC half of the key that signs your commits:" >&2
    echo "    webswr-signer namespaces=\"git\" ssh-ed25519 AAAA..." >&2
    echo "  See \"Signed commits\" in deploy/README.md." >&2
    return 1
  fi
  # Anyone who can edit the list can deploy, so the file and its directory
  # must belong to this account (or root) and be writable by no one else.
  for p in "$f" "$(dirname "$f")"; do
    case "$(ls -ldn "$p" | awk '{print $3}')" in
      "$(id -u)"|0) ;;
      *) echo "FATAL: $p belongs to another user, who could change who may deploy" >&2; return 1 ;;
    esac
    case "$(ls -ld "$p" | cut -c6,9)" in
      *w*) echo "FATAL: $p is writable by other users -- chmod go-w $p" >&2; return 1 ;;
    esac
  done
  grep -q '^[^#[:space:]]' "$f" || {
    echo "FATAL: $f lists no keys, so every commit would be refused" >&2; return 1; }
}

# verify_commits FILE COMMIT... -- fail unless EVERY commit carries a valid
# signature from a key listed in FILE. Current git already refuses a good
# signature from an unlisted key; minTrustLevel=fully insists on a listed one
# whatever this git version's defaults or a host-wide setting say.
verify_commits() {
  local f="$1" c why
  shift
  for c in "$@"; do
    if ! git -c gpg.ssh.allowedSignersFile="$f" -c gpg.minTrustLevel=fully \
         verify-commit "$c" >/dev/null 2>&1; then
      case "$(git -c gpg.ssh.allowedSignersFile="$f" log -1 --format='%G?' "$c")" in
        N) why="is not signed" ;;
        U) why="is signed by a key that is not in $f" ;;
        B) why="has a BAD signature (changed after it was signed?)" ;;
        X|Y|R) why="is signed by an expired or revoked key" ;;
        *) why="has a signature that could not be checked" ;;
      esac
      echo "FATAL: commit $c $why -- refusing to deploy" >&2
      return 1
    fi
  done
}

# sync_verified_checkout REPO_URL DIR FILE -- move the checkout DIR up to its
# upstream ONLY if every commit that adds is signed by a key in FILE; otherwise
# leave it exactly where it was and fail. Every step is checked explicitly
# rather than left to set -e, which bash silently switches off inside a
# function called from if/&&/|| -- a gate must not depend on how it is called.
sync_verified_checkout() {
  local url="$1" dir="$2" f="$3"
  if [ ! -d "$dir/.git" ]; then
    # First run: clone beside DIR and verify the tip before it can become the
    # checkout. A refused clone -- or a run killed halfway -- must never be
    # mistaken next time for a baseline that was already deployed.
    rm -rf "$dir.unverified" || return 1
    git clone --quiet "$url" "$dir.unverified" || return 1
    if ! (cd "$dir.unverified" && verify_commits "$f" HEAD); then
      rm -rf "$dir.unverified"
      return 1
    fi
    mv "$dir.unverified" "$dir" || return 1
    echo "signed-commit gate: first clone, tip $(git -C "$dir" rev-parse --short HEAD) verified"
    return 0
  fi
  (
    cd "$dir" || exit 1
    git fetch --quiet || exit 1
    new="$(git rev-parse --verify --quiet '@{upstream}^{commit}')" || {
      echo "FATAL: the checkout's branch has no upstream to deploy from" >&2; exit 1; }
    # A rewritten history (a force-push, or commits made in the checkout) is
    # refused outright rather than reconciled: it needs a human to look at it.
    git merge-base --is-ancestor HEAD "$new" || {
      echo "FATAL: upstream no longer contains the deployed commit $(git rev-parse --short HEAD) -- refusing rewritten history" >&2
      exit 1; }
    # Every commit since the deployed one, not just the tip: a foreign commit
    # stays refused even after a signed commit lands on top of it.
    commits="$(git rev-list "HEAD..$new")" || exit 1
    verify_commits "$f" $commits || exit 1
    git merge --ff-only --quiet "$new" || exit 1
    set -- $commits
    if [ $# -eq 0 ]; then
      echo "signed-commit gate: no new commits; staying at $(git rev-parse --short HEAD)"
    else
      echo "signed-commit gate: $# new commit(s), all signed by a trusted key; now at $(git rev-parse --short HEAD)"
    fi
  )
}
# <<< signed-commit gate ------------------------------------------------------

# >>> base-image age check ----------------------------------------------------
# Byte-identical in update.sh and deploy/bin/webswr-update.sh, like the gate
# above: deploy_parity.py compares the two copies, and base_image_age_test.sh
# runs this exact text against a stand-in for podman and docker.
#
# Why: a pull fetches whatever the tag points at, and it succeeds just the same
# once nobody updates that tag any more. In October 2026 the nginx image moved
# to a new Docker Hub address and the old one was frozen; this job kept
# rebuilding on the frozen copy and logging OK. The image is normally rebuilt
# every week, so a month without a new build means its updates have stopped.
#
# It warns and never aborts: refusing to deploy would leave the same old nginx
# running and stop the daily data refresh as well. An age that can't be worked
# out is reported as a warning too, never passed over.
BASE_IMAGE_MAX_DAYS=30

# base_image FILE -- the image a Dockerfile builds on (its last FROM line).
base_image() {
  sed -n 's/^FROM[[:space:]][[:space:]]*\([^[:space:]]*\).*/\1/p' "$1" | tail -1
}

# base_image_report ENGINE IMAGE -- print one line saying when IMAGE was last
# rebuilt, going by the copy ENGINE (podman or docker) has stored. The line
# starts with WARNING if that is too long ago or can't be determined.
base_image_report() {
  local image="$2" age days
  # "DAYS DATE", or nothing at all if any step here fails.
  age="$("$1" image inspect "$image" 2>/dev/null | python3 -c '
import datetime, json, sys
built = datetime.datetime.strptime(json.load(sys.stdin)[0]["Created"][:10], "%Y-%m-%d").date()
print((datetime.datetime.now(datetime.timezone.utc).date() - built).days, built)
' 2>/dev/null || true)"
  days="${age%% *}"
  case "$days" in
    ""|*[!0-9]*)
      echo "WARNING: could not tell when the base image was last rebuilt (${image:-no FROM line in the Dockerfile}) -- check that it still gets security updates" ;;
    *)
      if [ "$days" -gt "$BASE_IMAGE_MAX_DAYS" ]; then
        echo "WARNING: the base image $image was last rebuilt $days days ago (${age#* }) -- it has probably stopped getting security updates; check its registry page for a notice that it moved or was retired"
      else
        echo "base image: $image, rebuilt $days days ago (${age#* })"
      fi ;;
  esac
}
# <<< base-image age check ----------------------------------------------------

# >>> going live --------------------------------------------------------------
# Byte-identical in update.sh and deploy/bin/webswr-update.sh, like the three
# blocks above: deploy_parity.py compares the two copies, and update_run_test.sh
# runs both scripts start to finish through every failure handled here.
#
# Why: a new image can start and still not work. It may crash a second later,
# never reach Cloudflare, or need a system call that its filter (deploy/seccomp/)
# refuses. A new filter can go wrong in the same ways. So each container has to
# prove itself on whatever is new. If it can't, the last image and filter that
# worked are put back and the run fails.
#
# "Part" below means one of the two containers, by the name systemd or compose
# knows it under. The script itself supplies start_part, part_id (prints the ID of
# its running container), show_part (prints its latest messages) and CHECK_LIMITS.
NOT_CHECKED=""

# site_answers ENGINE CONTAINER -- fetch the site from a throwaway container on
# the same internal network. It can't be done from inside nginx's own container,
# whose filter refuses outgoing connections. The throwaway runs the very image that
# is on trial, so it is locked in like the rest: it runs as nobody, with little
# memory, for 30 seconds at most, and CHECK_LIMITS adds the tunnel's filter, which
# does allow connections.
site_answers() {
  local net image name="webswr-check-$$-$RANDOM" rc=0
  net="$("$1" inspect -f '{{range $name, $at := .NetworkSettings.Networks}}{{$name}} {{$at.IPAddress}}{{end}}' "$2" || true)"
  image="$("$1" inspect -f '{{.Image}}' "$2" || true)"
  case "$net" in ?*" "?*) ;; *) echo "its network address is unknown"; return 125 ;; esac
  timeout -s KILL 30 "$1" run --rm --name "$name" --network "${net% *}" --user 65534:65534 \
    --workdir / --read-only --cap-drop ALL --security-opt no-new-privileges "${CHECK_LIMITS[@]}" \
    --memory 64m --pids-limit 64 \
    --entrypoint wget "$image" -q -T 5 -O /dev/null "http://${net#* }:8080/$SUBPATH/" || rc=$?
  # If the time ran out, the container is still there. (Should it resist, the next try
  # has a name of its own: "name in use" would count as a check that couldn't be run.)
  [ "$rc" -eq 0 ] || "$1" rm -f "$name" >/dev/null 2>&1 || true
  return "$rc"
}

# tunnel_connected ENGINE CONTAINER -- cloudflared's own health check: succeeds
# once it has a connection to Cloudflare.
tunnel_connected() {
  timeout -s KILL 30 "$1" exec "$2" cloudflared tunnel --metrics 127.0.0.1:20241 ready
}

# first N -- pass on the first N bytes and swallow the rest. (`head` by itself stops
# reading, and a program that can't get rid of its output fails for that reason.)
first() { head -c "$1"; cat > /dev/null; }

# run_of ENGINE PART -- the state, ID and starting time of its container. One that
# died and was started again gives a different answer; no container gives none.
run_of() {
  local id
  id="$(part_id "$2" 2>/dev/null || true)"
  [ -n "$id" ] || return 0
  "$1" inspect -f '{{.State.Status}} {{.Id}} {{.State.StartedAt}}' "$id" 2>/dev/null || true
}

# works ENGINE PART PROBE -- look at PART every 5 seconds. True once it has been
# up for 15 and PROBE succeeds; false as soon as it isn't running or has been
# restarted, or if PROBE still fails after a minute (a few, if it has to be cut off).
# Whatever PROBE says comes from the container, so it is cut short and put on one line:
# it can't fill the log, or pass for a line of it. (pipefail: should that go wrong, the
# check has failed. Nothing here may turn a failure into a success.)
works() {
  local run="" now try said="" rc=0
  for try in 1 2 3 4 5 6 7 8 9 10 11 12; do
    sleep 5
    now="$(run_of "$1" "$2")"
    case "$now" in "running "*) ;; *) echo "!! $2 is not running" >&2; return 1 ;; esac
    [ "${run:=$now}" = "$now" ] || { echo "!! $2 keeps restarting" >&2; return 1; }
    [ "$try" -ge 3 ] || continue
    rc=0
    said="$(set -o pipefail
      { "$3" "$1" "$(part_id "$2")" 2>&1 || exit $?; } | first 500 | LC_ALL=C tr '\n' ' ' || exit $?)" || rc=$?
    [ "$rc" -ne 0 ] || { echo "$2: running and working"; return 0; }
    # (Some versions of `timeout` say 124 here, others 137.)
    case "$rc" in 124|137) said="the check was cut off, after 30 seconds or for lack of memory" ;; esac
  done
  case "$rc" in
    125|126|127) # The engine couldn't run PROBE, which says nothing about PART.
      # Carry on, but say so here and again beside the closing line.
      echo "$2: running, but NOT checked"
      NOT_CHECKED="${NOT_CHECKED}WARNING: $2 is running, but whether it works could not be checked ($said)
"
      return 0 ;;
  esac
  echo "!! $2 is running but does not work: $said" >&2
  return 1
}

# put_live ENGINE PART IMAGE LAST_GOOD FILTER PROBE -- start PART on IMAGE, with the
# system-call filter in the file FILTER. If it doesn't work, put back what it ran on
# before, start that, and return an error: the name IMAGE goes to LAST_GOOD, and
# FILTER.before becomes FILTER again. (FILTER.before exists only while a new filter
# has yet to prove itself.) Both go back at once, because those two are known to
# work together, and a site that is down shouldn't wait for a second attempt.
put_live() {
  local back="" new="the new one does not work"
  if start_part "$2" && works "$1" "$2" "$6"; then
    # A filter that could not be checked has not proved itself, so it stays on trial.
    case "$NOT_CHECKED" in *" $2 is running"*) ;; *) rm -f "$5.before" ;; esac
    return 0
  fi
  echo "!! $2 does not work. Its latest messages:" >&2
  # (plain_text also ends the last line, should it be cut off in the middle.)
  { show_part "$2" 2>&1 || true; } | first 8000 | plain_text | sed 's/^/  | /' >&2 || true
  if [ -n "$4" ] && "$1" tag "$4" "$3"; then back="image"; fi
  if [ -s "$5.before" ] && mv -f "$5.before" "$5"; then
    if [ -n "$back" ]; then back="image and filter" new="one of the new ones does not work"; else back="filter"; fi
  fi
  if [ -z "$back" ]; then
    echo "FATAL: $2 does not work, and there is no earlier image to go back to" >&2
  elif start_part "$2" && works "$1" "$2" "$6"; then
    echo "FATAL: $2 is running again on the last $back that worked; $new" >&2
  else
    echo "FATAL: $2 does not work on the earlier $back either, so that is not the cause -- look at its settings and the network" >&2
  fi
  return 1
}
# <<< going live --------------------------------------------------------------

# The trust list sits with root's other config, outside the webroot.
SIGNERS="$HOME/.config/webswr/allowed_signers"
check_signers "$SIGNERS"
sync_verified_checkout "$REPO_URL" "$CHECKOUT" "$SIGNERS"

cd "$BASE"
# Compose reads the system-call filters from the webroot, so the copy below puts a
# changed one in place. Set the one in use aside until the new one has proved itself
# (see "going live" above).
for f in deploy/seccomp/nginx.json deploy/seccomp/tunnel.json; do
  if [ -s "$f" ] && ! cmp -s "$f" "$CHECKOUT_DIR/$f"; then
    echo "this run brings a new system-call filter: $f"
    [ -e "$f.before" ] || mv "$f" "$f.before"
  fi
done
rm -rf css data index.html js tools tests
cp -r "$CHECKOUT_DIR"/* "$BASE/"
cp "$CHECKOUT_DIR/.dockerignore" "$BASE/"   # glob above skips dotfiles

# Refresh live data. If a source is offline, a validation guard trips, or anything else
# goes wrong with the data, the run goes on with the data the site has now: nginx and
# the tunnel must get their security updates whatever the data does (last_good_data).
# ORDER MATTERS: fetch_data first, because fetch_cape aligns its annual CAPE
# series to market-data's year axis -- running it second means both files come
# from the same morning's data (otherwise, each January the site would ship a
# market file with one more year than the CAPE file).
#
# PRIVILEGE DROP: the fetchers parse HTML fetched from the internet -- the only
# untrusted input this host processes -- so they must not run as root. They
# CANNOT run in place: the webroot sits under /root (0700), which $FETCH_UID
# rightly cannot traverse. Instead they run in a throwaway staging dir under
# /tmp owned by $FETCH_UID (mode 700: other stacks' UIDs can't peek either),
# and root copies back exactly the three expected output files afterwards.
# Net effect: the fetch UID can't even SEE the webroot -- stronger isolation
# than running them in place would give.
# They also get a process space of their own (tools/set_apart.py, the checkout's signed
# copy), so nothing they start outlives them, and they can't make themselves root of a
# namespace to get at more of the kernel.
# Nor do they get anything of this script's environment. And should this script be ended
# in the middle, so are they: --pdeathsig=KILL has the kernel see to that.
apart() {
  setpriv --pdeathsig=KILL python3 -I "$CHECKOUT/tools/set_apart.py" "$FETCH_UID" \
    setpriv --reuid="$FETCH_UID" --regid="$FETCH_UID" --clear-groups \
    --no-new-privs --bounding-set=-all --inh-caps=-all --pdeathsig=keep \
    env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$FETCHDIR/run" LC_ALL=C.UTF-8 "$@"
}
FETCHDIR=""
# end_apart -- end a download that is still running: it is a child of this script, and
# everything it started ends with it. (Not by user ID: others may run as FETCH_UID too.)
# The second is for the kernel to clear up, so that nothing writes to the folder any more.
end_apart() { if pkill -KILL -P $$ -f tools/set_apart.py; then sleep 1; fi; }
# clear_download -- nothing of the download stays behind.
clear_download() {
  [ -n "$FETCHDIR" ] || return 0
  end_apart
  rm -rf "$FETCHDIR" || true
  FETCHDIR=""
}
trap clear_download EXIT   # however this run ends

# get_data -- download the data, check it, and put it in the webroot. If anything goes
# wrong, that is an error, and WHY says in a few words what it was. (Every step is checked
# explicitly: bash ignores set -e in a function called from `||`.)
get_data() {
  WHY="the download could not be set apart"
  FETCHDIR="$(mktemp -d /tmp/webswr-fetch.XXXXXX)" || return 1
  # Always fetch fresh: no stale cache in there. The folder itself may be passed through
  # (711), but not listed or changed.
  mkdir -p "$FETCHDIR/run/js" &&
    cp -r "$BASE/tools" "$BASE/data" "$FETCHDIR/run/" &&
    rm -rf "$FETCHDIR/run/tools/.cache" &&
    chmod 711 "$FETCHDIR" &&
    chmod 700 "$FETCHDIR/run" &&
    chown -R "$FETCH_UID:$FETCH_UID" "$FETCHDIR/run" &&
    cd "$FETCHDIR/run/tools" || return 1

  WHY="the market data could not be downloaded, or was refused"
  apart python3 fetch_data.py --refresh || return 1
  WHY="the CAPE data could not be downloaded, or was refused"
  apart python3 fetch_cape.py --refresh || return 1
  WHY="the downloaded files were refused"
  take_data
}

# >>> copying the data back ---------------------------------------------------
# Byte-identical in update.sh and deploy/bin/webswr-update.sh: deploy_parity.py
# compares the two copies.
DATA_FILES="js/market-data.js js/cape-data.js data/market-data.json"

# take_data -- put the downloaded files in the webroot, if they are what they should be.
# (Every step is checked explicitly: bash ignores set -e in a function called from `||`.)
#
# Take only the files expected, and never through a link, be it the file or its folder:
# nothing the download did may lead to another file being published. What gets checked,
# and then published, is a copy in a folder that the download can't enter, so it is the
# same file both times.
take_data() {
  local f out="$FETCHDIR/out"
  mkdir -m 700 "$out" "$out/js" "$out/data" || return 1
  for f in $DATA_FILES; do
    if [ ! -h "$FETCHDIR/run/${f%/*}" ] && [ -f "$FETCHDIR/run/$f" ]; then cp -P "$FETCHDIR/run/$f" "$out/$f" || return 1; fi
    if [ -h "$out/$f" ] || [ ! -f "$out/$f" ]; then
      echo "FATAL: fetch output $f is missing or not a regular file" >&2
      return 1
    fi
  done
  # The two .js files run in every visitor's browser, so they must hold data and nothing
  # else, and the figures already published must not have changed: the download checks
  # that too, but not if somebody has taken it over. (This is the checkout's own, signed
  # copy of the check.) What it reports is logged beside the closing line, where it
  # can't scroll away.
  DATA_REPORT="$(python3 -I "$CHECKOUT/tools/only_data.py" "$out")" || return 1
  for f in $DATA_FILES; do cp "$out/$f" "$BASE/$f" || return 1; done
}

# last_good_data ENGINE IMAGE -- for a run without new data: put the data in the webroot
# that the site has now, which is in IMAGE, the last one that worked. nginx and the
# tunnel get their updates all the same, and the page keeps the date of its data, so it
# says so itself once that is too old. This data goes through the same check again. If
# it doesn't pass, or the repository has newer, the repository's copy is used, which came
# with a signed commit. If that fails as well, the run ends here.
# (Call it by itself, not from `if` or `||`, or set -e is off in here.)
last_good_data() {
  local f live="$BASE/.live-data"
  for f in $DATA_FILES; do cp "$CHECKOUT/$f" "$BASE/$f"; done   # take_data may have got half-way
  rm -rf "$live"
  mkdir -m 700 "$live" "$live/js"
  if site_data "$1" "$2" "$live" && DATA_REPORT="$(python3 -I "$CHECKOUT/tools/only_data.py" "$live" site)"; then
    for f in js/market-data.js js/cape-data.js; do cp "$live/$f" "$BASE/$f"; done
  else
    echo "!! using the data in the repository instead of what the site has now" >&2
    DATA_REPORT="$(python3 -I "$CHECKOUT/tools/only_data.py" "$CHECKOUT" repository)"
  fi
  rm -rf "$live"
}

# site_data ENGINE IMAGE DIR -- copy the two data files out of IMAGE, by way of a container
# that is never started.
site_data() {
  local f id rc=0
  [ -n "$2" ] && id="$("$1" create --pull=never --network=none "$2")" || return 1
  for f in js/market-data.js js/cape-data.js; do
    { "$1" cp "$id:/usr/share/nginx/html/$SUBPATH/$f" "$3/$f" && [ -f "$3/$f" ] && [ ! -h "$3/$f" ]; } || rc=1
  done
  "$1" rm "$id" >/dev/null || true
  return "$rc"
}
# <<< copying the data back ---------------------------------------------------

get_data || NO_DATA="$WHY"
cd "$BASE"
clear_download
if [ -n "$NO_DATA" ]; then echo "!! no new data in this run: $NO_DATA. It goes on without." >&2; fi

chown -R "$APP_UID:$APP_UID" ./*   # match the website container's user (config.webswr)
chown root:root .env config.webswr
chmod 600 .env
chown -R root:root update.sh docker-compose.yaml Dockerfile deploy logs   # deploy/ holds the filters compose reads
chown -R root:root "$CHECKOUT_DIR"

# Refresh images and rebuild on the freshly-pulled base while the old
# containers keep serving; a failed pull aborts here (set -e) with the
# running site untouched. Without --pull the cached nginx/cloudflared bases
# would never update again (no CVE fixes, and Cloudflare eventually drops
# old cloudflared versions). Prune only after the new containers are up --
# pruning first could leave zero images to fall back on.
#
# What "going live" above needs to know about compose. Make a new container every
# time: of a filter file, compose compares only the name, so left to itself it
# would keep a container running with the file's old contents.
start_part() { docker compose up -d --force-recreate "$1"; }
part_id() { docker compose ps -q "$1"; }
show_part() { docker compose logs --no-color --tail 20 "$1"; }
SITE_FILTER="$BASE/deploy/seccomp/nginx.json"
TUNNEL_FILTER="$BASE/deploy/seccomp/tunnel.json"
CHECK_LIMITS=(--security-opt "seccomp=$TUNNEL_FILTER")

# The image to go back to is the one each container runs now. Kept by ID: the pull
# and the build give its name to the new image, and a second name of its own would
# not survive the prune, which strips an image in use down to one name. (Empty on
# the very first run.)
SITE_GOOD="$(docker inspect -f '{{.Image}}' "$STACK_NAME" 2>/dev/null || true)"
TUNNEL_GOOD="$(docker inspect -f '{{.Image}}' "cloudflared-tunnel-$STACK_NAME" 2>/dev/null || true)"
SITE_IMAGE="$(docker compose config --images website)"
TUNNEL_IMAGE="$(docker compose config --images cloudflare_tunnel)"
if [ -n "$NO_DATA" ]; then last_good_data docker "$SITE_GOOD"; fi

docker compose pull
docker compose build --pull

# The site first. If it had to go back to what it ran on before, the run ends here
# and the tunnel is left alone.
put_live docker website "$SITE_IMAGE" "$SITE_GOOD" "$SITE_FILTER" site_answers
TUNNEL_OK=yes
put_live docker cloudflare_tunnel "$TUNNEL_IMAGE" "$TUNNEL_GOOD" "$TUNNEL_FILTER" tunnel_connected || TUNNEL_OK=no

# Forensic record: what exactly is deployed right now (git commit + the image
# ids the containers were created from). With the start/OK banners this makes
# the log a verifiable timeline of every change that reached production.
echo "deployed commit: $(git -C "$CHECKOUT" rev-parse HEAD)"
docker compose images
if [ "$TUNNEL_OK" = no ]; then
  echo "the site itself is up to date; only the tunnel is not (see FATAL above)" >&2
  false   # not `exit 1`: a failing command also logs the ABORTED line
fi
# How old is the nginx underneath? Read it before the prune can delete the base
# image; it is logged last, beside the closing line, where it can't scroll away.
# Docker's builder doesn't list the base images it uses, so fetch it by name.
BASE_IMAGE="$(base_image "$BASE/Dockerfile")"
docker pull --quiet "$BASE_IMAGE" >/dev/null || true
BASE_REPORT="$(base_image_report docker "$BASE_IMAGE")"

docker system prune -f -a

# >>> closing lines -----------------------------------------------------------
# Byte-identical in update.sh and deploy/bin/webswr-update.sh. A run without new data has
# a closing line of its own and an exit code of its own, so that nobody takes it for a
# good one. (`exit 3`, not a failing command: that would log the ABORTED line.)
[ -z "$NO_DATA" ] || echo "!! THE DATA WAS NOT UPDATED: $NO_DATA. Lines with FATAL or [FAIL] further up say more."
echo "$DATA_REPORT"
echo "$BASE_REPORT"
printf '%s' "$NOT_CHECKED"
case "$NOT_CHECKED$BASE_REPORT" in WARNING*) WARNED=", with a WARNING (line above)" ;; *) WARNED="" ;; esac
if [ -n "$NO_DATA" ]; then
  echo "=== DATA NOT UPDATED (exit 3) $(date -u +%FT%TZ); images and site code are up to date$WARNED ==="
  exit 3
fi
echo "=== OK $(date -u +%FT%TZ)$WARNED ==="
exit 0
# <<< closing lines -----------------------------------------------------------
}
