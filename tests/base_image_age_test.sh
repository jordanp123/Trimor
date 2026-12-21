#!/bin/bash
# Base-image age check: run the EXACT text from both deploy scripts against a
# stand-in for podman/docker, and prove three things: an image nobody rebuilds
# any more is reported, a recent one is not, and nothing that goes wrong while
# finding out can pass unnoticed or abort the deploy.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
fails=0
ok()  { echo "  ok: $1"; }
bad() { echo "  FAIL: $1"; fails=$((fails + 1)); }

command -v python3 >/dev/null || { echo "  FAIL: python3 is not installed"; exit 1; }
T=$(mktemp -d "${TMPDIR:-/tmp}/webswr-base.XXXXXX") || exit 1
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/broken"
export T

# The stand-in answers `image inspect NAME` the way both engines do: a JSON list,
# or an empty list and an error when nothing is stored under that name.
cat > "$T/bin/podman" <<'STUB'
#!/bin/sh
[ "$1 $2" = "image inspect" ] || { echo "unexpected call: $*" >&2; exit 99; }
if [ "$3" = "docker.io/example/nginx:slim" ]; then cat "$T/image.json"
else echo '[]'; echo "Error: $3: image not known" >&2; exit 125; fi
STUB
printf '#!/bin/sh\nexit 1\n' > "$T/broken/python3"
chmod +x "$T/bin/podman" "$T/broken/python3"
cp "$T/bin/podman" "$T/bin/docker"

image() { printf '[{"Id": "sha256:0", "Created": %s}]\n' "$1" > "$T/image.json"; }
days_ago() { # a build time N days back, in the form both engines print
  python3 -c '
import datetime, sys
t = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=int(sys.argv[1]))
print(t.strftime("\"%Y-%m-%dT%H:%M:%S.123456789Z\""))' "$1"
}
dockerfile() { printf "$1" > "$T/Dockerfile"; }

# report ENGINE [PATH-PREFIX] -- what a deploy would log, under the scripts' own
# error settings. SURVIVED shows the run carried on to the next command.
report() {
  PATH="${2:-$T/bin}:$T/bin:$PATH" /bin/bash -c '
    set -eEu
    trap "echo ABORTED" ERR
    eval "$1"
    R="$(base_image_report "$2" "$(base_image "$3")")"
    echo "$R"
    echo SURVIVED' _ "$block" "$1" "$T/Dockerfile" 2>/dev/null
}
# want warning|fine LABEL OUTPUT TEXT... -- the right kind of line, containing
# every TEXT, from a run that was neither aborted nor cut short.
want() {
  local kind="$1" label="$2" out="$3" text
  shift 3
  case "$out" in
    *ABORTED*) bad "$label: it aborted the run"; return ;;
    *SURVIVED) ;;
    *) bad "$label: the run stopped (got: $out)"; return ;;
  esac
  case "$kind $out" in
    "warning WARNING: "*|"fine base image: "*) ;;
    *) bad "$label (expected $kind, got: $out)"; return ;;
  esac
  for text in "$@"; do
    case "$out" in *"$text"*) ;; *) bad "$label: no \"$text\" in: $out"; return ;; esac
  done
  ok "$label"
}

for pair in "update.sh docker" "deploy/bin/webswr-update.sh podman"; do
  script=${pair% *}; engine=${pair#* }
  echo "  -- the check as written in $script"
  block=$(sed -n '/^# >>> base-image age check/,/^# <<< base-image age check/p' "$ROOT/$script")
  if [ -z "$block" ]; then bad "$script has no base-image age check"; continue; fi

  dockerfile 'FROM docker.io/example/nginx:slim\nARG X=1\nCOPY a b\n'
  image "$(days_ago 0)"
  want fine "rebuilt today: no warning" "$(report "$engine")" "example/nginx:slim" " 0 days ago"
  image "$(days_ago 30)"
  want fine "rebuilt 30 days ago: no warning yet" "$(report "$engine")" " 30 days ago"
  image "$(days_ago 31)"
  want warning "rebuilt 31 days ago: warns, with the image and its age" "$(report "$engine")" \
    "docker.io/example/nginx:slim" " 31 days ago"
  # The case that started this: the retired nginx image, with its real build time.
  image '"2026-10-19T00:37:36.365570602Z"'
  want warning "the image retired in October 2026: warns, with the date" "$(report "$engine")" "(2026-10-19)"

  for odd in 'null' '""' '"yesterday"' '1760000000' "$(days_ago -40)"; do
    image "$odd"
    want warning "unusable build time $(echo "$odd" | cut -c1-12): says it can't tell" "$(report "$engine")" "could not tell"
  done
  echo 'not json' > "$T/image.json"
  want warning "unreadable answer from $engine: says it can't tell" "$(report "$engine")" "could not tell"
  image "$(days_ago 0)"
  want warning "python3 fails: says it can't tell" "$(report "$engine" "$T/broken")" "could not tell"
  want warning "$engine can't be run: says it can't tell" "$(report no-such-engine)" "could not tell"
  dockerfile 'FROM docker.io/example/other:slim\n'
  want warning "image not stored: says it can't tell, and names it" "$(report "$engine")" "could not tell" "example/other:slim"
  dockerfile '# FROM docker.io/example/nginx:slim\nCOPY a b\n'
  want warning "no FROM line: says so" "$(report "$engine")" "could not tell" "no FROM line"
  dockerfile 'FROM docker.io/example/builder:1 AS build\nRUN x\nFROM docker.io/example/nginx:slim AS site\n'
  want fine "several stages: checks the one that ships" "$(report "$engine")" "example/nginx:slim, rebuilt"

  shipped=$(/bin/bash -c 'eval "$1"; base_image "$2"' _ "$block" "$ROOT/Dockerfile")
  if [ -n "$shipped" ] && [ "$shipped" = "$(awk '$1 == "FROM" { print $2 }' "$ROOT/Dockerfile")" ]; then
    ok "reads this repo's own Dockerfile ($shipped)"
  else bad "misreads this repo's Dockerfile (got: $shipped)"; fi
done

[ "$fails" -eq 0 ] && echo "BASE IMAGE AGE: all checks passed" || echo "BASE IMAGE AGE: $fails FAILED"
[ "$fails" -eq 0 ]
