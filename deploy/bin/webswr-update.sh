#!/bin/bash
# WebSWR daily deploy -- ROOTLESS PODMAN variant of the repo-root update.sh.
# Installed to ~/.local/bin by deploy/install.sh and driven by
# webswr-update.timer. Run it as the unprivileged deploy user, never as root.
# Requires Podman 5+ and the quadlet units from deploy/quadlet/ installed.
#
# Where is the webroot? $WEBSWR_BASE (which webswr-update.service sets from
# whatever path install.sh detected), else ~/webswr. The webroot holds
# config.webswr and the assembled site; the git checkout lives inside it. If
# your webroot is NOT ~/webswr, invoke it by hand as:
#   WEBSWR_BASE=/path/to/webroot webswr-update.sh
# (timer runs need nothing extra -- the unit carries the path.)
#
# Same failsafe ordering as the Docker script: verify and update the checkout
# before touching the webroot (only commits signed by a key in
# ~/.config/webswr/allowed_signers deploy -- see the signed-commit gate below),
# build the new image before pruning anything -- any failure aborts (set -e) and
# the running containers keep serving last-known-good. Each container then has to
# prove that it works on its new image; if it can't, the last image that did is
# put back (see "going live" below), and so is its system-call filter if that is
# new. Only the data may fail: then the run goes on with the data the site has, so that
# nginx and the tunnel get their updates, and the log ends in DATA NOT UPDATED.
# The braces make bash parse the whole file before executing any of it, so the
# cp below replacing this script mid-run can't corrupt this run.
#
# Differences from the Docker variant, all consequences of being rootless:
#   * the whole script already runs unprivileged, so there are no chowns. The data
#     fetchers do get a user ID of their own, but one of this account's extra IDs,
#     through `podman unshare`: see "data download, set apart" below.
#   * APP_UID / TUNNEL_UID / STACK_NAME are not read here: quadlet files are
#     systemd units and do not expand ${VAR}, so deploy/install.sh writes those
#     values into the units once, from the same config.webswr.
#   * `docker compose up -d` becomes `podman build` + `systemctl --user restart`.
{
set -eEu

# Unit names, matching the quadlet filenames in deploy/quadlet/.
SITE_UNIT="webswr-website.service"
TUNNEL_UNIT="webswr-cloudflared.service"
IMAGE_TAG="localhost/webswr-website:latest"
TUNNEL_IMAGE="docker.io/cloudflare/cloudflared:latest"
# The last image of each that was seen to work.
SITE_GOOD="localhost/webswr-website:last-good"
TUNNEL_GOOD="localhost/webswr-cloudflared:last-good"
# The system-call filters, where the units look for them. Only install.sh brings new
# ones, and it leaves those beside the ones in use, as FILTER.new.
SITE_FILTER="$HOME/.config/webswr/seccomp-nginx.json"
TUNNEL_FILTER="$HOME/.config/webswr/seccomp-tunnel.json"
# Podman secret holding the Cloudflare tunnel token (see the cloudflared unit).
SECRET_NAME="webswr-tunnel-token"

if [ "$(id -u)" = "0" ]; then
  echo "FATAL: this is the ROOTLESS variant -- run it as the unprivileged deploy" >&2
  echo "user (e.g. 'webswr'), not as root. Root-owned files in the webroot would" >&2
  echo "break the user services. For rootful podman, drop the --user flags below." >&2
  exit 1
fi
command -v podman >/dev/null || { echo "FATAL: podman is not installed" >&2; exit 1; }
# A user crontab does not set XDG_RUNTIME_DIR, and `systemctl --user` fails
# without it. Harmless when already set (systemd user timers set it for us).
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
systemctl --user show-environment >/dev/null 2>&1 || {
  echo "FATAL: cannot reach the systemd user manager. Is lingering enabled?" >&2
  echo "  loginctl enable-linger $(id -un)   # as root, once" >&2
  exit 1
}
# Fail here rather than letting the tunnel container fail to start later.
podman secret inspect "$SECRET_NAME" >/dev/null 2>&1 || {
  echo "FATAL: podman secret '$SECRET_NAME' does not exist. Create it with:" >&2
  echo "  printf '%s' 'YOUR-TUNNEL-TOKEN' | podman secret create $SECRET_NAME -" >&2
  echo "(printf, not echo -- a trailing newline would corrupt the token.)" >&2
  exit 1
}

# webswr-update.service sets WEBSWR_BASE; ~/webswr is the standard layout.
BASE="${WEBSWR_BASE:-$HOME/webswr}"
[ -d "$BASE" ] || { echo "FATAL: webroot $BASE does not exist (set WEBSWR_BASE)" >&2; exit 1; }
BASE="$(cd "$BASE" && pwd)"
[ -f "$BASE/config.webswr" ] || {
  echo "FATAL: no config.webswr in $BASE." >&2
  echo "Copy config.webswr.example there and edit it, or point WEBSWR_BASE at" >&2
  echo "the right webroot. Nothing was changed." >&2
  exit 1
}

# config.webswr is parsed as DATA, never sourced -- a config file should not be
# able to execute code, and a malformed line gets a clear FATAL instead of bash
# noise. KEY=value lines only; last assignment wins; CRLF tolerated.
cfg() { sed -n "s/^$1=//p" "$BASE/config.webswr" | tail -1 | tr -d '\r'; }
REPO_URL="$(cfg REPO_URL)"
CHECKOUT_DIR="$(cfg CHECKOUT_DIR)"
SUBPATH="$(cfg SUBPATH)"

# Validate BEFORE touching anything: a typo'd or missing value aborts here with
# the webroot untouched and the running site still serving.
[ -n "$REPO_URL" ] || { echo "FATAL: config.webswr must set REPO_URL" >&2; exit 1; }
case "$CHECKOUT_DIR" in
  *[!A-Za-z0-9._-]*|""|.|..|*..*) echo "FATAL: CHECKOUT_DIR must be a plain directory name (A-Za-z0-9._- and no '..')" >&2; exit 1 ;;
esac
case "$SUBPATH" in
  .) ;; # sanctioned: serve at the domain root
  *[!A-Za-z0-9._-]*|""|*..*) echo "FATAL: SUBPATH must be a plain path segment (A-Za-z0-9._- and no '..') or '.'" >&2; exit 1 ;;
esac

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
echo "=== update run started $(date -u +%FT%TZ) (podman, rootless) ==="
NO_DATA=""   # why this run has no new data, if it has none
trap 'echo "=== ABORTED (exit $?) $(date -u +%FT%TZ)${NO_DATA:+, and the data was not updated} ==="' ERR

CHECKOUT="$BASE/$CHECKOUT_DIR"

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

# The trust list sits with this account's other config, outside the webroot.
SIGNERS="$HOME/.config/webswr/allowed_signers"
check_signers "$SIGNERS"
sync_verified_checkout "$REPO_URL" "$CHECKOUT" "$SIGNERS"

cd "$BASE"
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
# >>> data download, set apart ------------------------------------------------
# The fetchers read web pages and a workbook from the internet, the only untrusted
# input this host processes. So they run under a user ID of their own: one of the
# extra IDs (/etc/subuid) that belong to this account for its containers. That ID
# owns nothing but the throwaway folder below. It can't read this account's private
# files (the tunnel token, the list of trusted keys) or change anything of this
# account's, this script included. 60000 is used by neither container.
# They also get a process space of their own (tools/set_apart.py, the checkout's signed
# copy), so nothing they start outlives them, and they can't make themselves root of a
# namespace to get at more of the kernel.
APART_ID=60000
FETCHDIR=""
# end_apart -- end whatever still runs under that ID. (pkill says 1 if nothing did.)
end_apart() { podman unshare pkill -KILL -U "$APART_ID" || [ $? -eq 1 ]; }
# clear_download -- nothing of the download stays behind. What it wrote belongs to the
# other ID, so Podman has to remove it.
clear_download() {
  [ -n "$FETCHDIR" ] || return 0
  end_apart || true
  podman unshare rm -rf "$FETCHDIR" || true
  FETCHDIR=""
}
# names_back -- a restart of the server starts whatever the two names below point at. If
# this run stops after an image has been pulled or built, but before it has proved itself,
# they go back to the last ones that did. (After a run that went well, they are the same.)
names_back() {
  podman tag "$SITE_GOOD" "$IMAGE_TAG" 2>/dev/null || true
  podman tag "$TUNNEL_GOOD" "$TUNNEL_IMAGE" 2>/dev/null || true
}
trap 'clear_download; names_back' EXIT   # however this run ends

# apart COMMAND... -- run COMMAND under that ID, with no privileges, no way to gain
# any, and none of this script's environment. Once it ends, so has all it started.
apart() {
  podman unshare python3 -I "$CHECKOUT/tools/set_apart.py" "$APART_ID" \
    setpriv --reuid="$APART_ID" --regid="$APART_ID" --clear-groups \
    --no-new-privs --bounding-set=-all --inh-caps=-all --pdeathsig=keep \
    env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$FETCHDIR/run" LC_ALL=C.UTF-8 "$@"
}

# get_data -- download the data, check it, and put it in the webroot. If anything goes
# wrong, that is an error, and WHY says in a few words what it was. (Every step is checked
# explicitly: bash ignores set -e in a function called from `||`.)
get_data() {
  local f
  WHY="the download could not be set apart"
  # When this is over, everything under that ID is ended, so it must not be anybody
  # else's. (-r: but one that has ended already, and only waits to be cleared away,
  # doesn't count.)
  if podman unshare pgrep -r R,S,D,T,t -U "$APART_ID" >/dev/null; then
    echo "FATAL: something of this account already runs under ID $APART_ID -- the data download needs one to itself" >&2
    return 1
  fi
  FETCHDIR="$(mktemp -d "${TMPDIR:-/tmp}/webswr-fetch.XXXXXX")" || return 1
  # Always fetch fresh: no stale cache in there. The folder itself may be passed through
  # (711), but not listed or changed.
  mkdir -p "$FETCHDIR/run/js" &&
    cp -r "$BASE/tools" "$BASE/data" "$FETCHDIR/run/" &&
    rm -rf "$FETCHDIR/run/tools/.cache" &&
    chmod 711 "$FETCHDIR" &&
    chmod -R u=rwX,go=rX "$FETCHDIR/run" &&
    podman unshare chown -R "$APART_ID:$APART_ID" "$FETCHDIR/run" &&
    cd "$FETCHDIR/run/tools" || return 1

  # Prove it before anything is downloaded. There is no falling back to a download
  # that isn't set apart.
  if [ "$(apart id -u || true)" != "$APART_ID" ] || ! apart test -w "$FETCHDIR/run/js"; then
    echo "FATAL: the data download could not be given a user ID and process space of its own (podman unshare, tools/set_apart.py, setpriv)" >&2
    return 1
  fi
  for f in "$SIGNERS" "$HOME/.local/share/containers/storage" "$XDG_RUNTIME_DIR/bus"; do
    if apart test -r "$f"; then
      echo "FATAL: the data download could read $f -- refusing to run it" >&2
      return 1
    fi
  done
  echo "data download: set apart, under user ID $APART_ID"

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
# <<< data download, set apart ------------------------------------------------

# The tunnel token lives in a podman secret, so .env is not required here. Keep
# a leftover one locked down anyway (an `if` -- not `&&` -- so a missing file
# doesn't trip set -e).
if [ -f "$BASE/.env" ]; then chmod 600 "$BASE/.env"; fi

# What "going live" above needs to know about systemd. A container that crashed a
# few times in a row has used up its allowed restarts, so clear that count first:
# otherwise systemd would refuse to start the good image as well.
start_part() {
  systemctl --user reset-failed "$1" 2>/dev/null || true
  systemctl --user restart "$1"
}
part_id() { podman ps -q --no-trunc --filter "label=PODMAN_SYSTEMD_UNIT=$1"; }
show_part() { systemctl --user --no-pager --lines=20 status "$1"; }
# Podman gives a read-only container writable folders unless told not to.
CHECK_LIMITS=(--read-only-tmpfs=false --security-opt "seccomp=$TUNNEL_FILTER")

# bring_in FILTER -- put a new filter in place, just before the container restarts with
# it. That happens here and nowhere else, because only here is the container checked
# and the old filter put back if need be. A link and a rename, so that there is a
# complete file at every moment, whatever interrupts this.
bring_in() {
  [ -s "$1.new" ] || return 0
  if [ -s "$1" ] && [ ! -e "$1.before" ]; then ln "$1" "$1.before"; fi
  mv -f "$1.new" "$1"
  echo "going live with a new system-call filter: $1"
}

# The two last-good names move only after a new image has passed, so nothing can leave
# them on a bad one. Until the first such run there is no last-good image, and the one
# in use now takes its place. (A fresh install has neither yet.)
podman image exists "$SITE_GOOD" || podman tag "$IMAGE_TAG" "$SITE_GOOD" 2>/dev/null || true
podman image exists "$TUNNEL_GOOD" || podman tag "$TUNNEL_IMAGE" "$TUNNEL_GOOD" 2>/dev/null || true
if [ -n "$NO_DATA" ]; then last_good_data podman "$SITE_GOOD"; fi

# Refresh images and rebuild on the freshly-pulled base while the old
# containers keep serving; a failed pull/build aborts here (set -e) with the
# running site untouched. --pull keeps the nginx base patched (without it the
# cached base would never update again: no CVE fixes). The other two flags say
# what a build may do: nothing beyond copying files in (see webswr-website.build).
# daemon-reload picks up any unit that install.sh or an editor changed.
podman pull "$TUNNEL_IMAGE"
podman build --pull --network=none --cap-drop=ALL --build-arg SUBPATH="$SUBPATH" -t "$IMAGE_TAG" "$BASE"
systemctl --user daemon-reload

# The site first. If it had to go back to what it ran on before, the run ends here
# and the tunnel is left alone.
bring_in "$SITE_FILTER"
put_live podman "$SITE_UNIT" "$IMAGE_TAG" "$SITE_GOOD" "$SITE_FILTER" site_answers
podman tag "$IMAGE_TAG" "$SITE_GOOD"
TUNNEL_OK=yes
bring_in "$TUNNEL_FILTER"
put_live podman "$TUNNEL_UNIT" "$TUNNEL_IMAGE" "$TUNNEL_GOOD" "$TUNNEL_FILTER" tunnel_connected || TUNNEL_OK=no
if [ "$TUNNEL_OK" = yes ]; then podman tag "$TUNNEL_IMAGE" "$TUNNEL_GOOD"; fi

# Forensic record: what exactly is deployed right now (git commit + image ids).
# With the start/OK banners this makes the log a verifiable timeline of every
# change that reached production.
echo "deployed commit: $(git -C "$CHECKOUT" rev-parse HEAD)"
podman images --format '{{.Repository}}:{{.Tag}} {{.ID}}' \
  --filter "reference=$IMAGE_TAG" --filter "reference=$TUNNEL_IMAGE"
if [ "$TUNNEL_OK" = no ]; then
  echo "the site itself is up to date; only the tunnel is not (see FATAL above)" >&2
  false   # not `exit 1`: a failing command also logs the ABORTED line
fi
# How old is the nginx underneath? Read it before the prune can delete the base
# image; it is logged last, beside the closing line, where it can't scroll away.
BASE_REPORT="$(base_image_report podman "$(base_image "$BASE/Dockerfile")")"

# Prune LAST, once the new containers are up and protecting their images.
# Rootless prune only touches this user's own image store -- other stacks on
# the host, podman or docker, are untouched.
podman system prune -f -a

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
