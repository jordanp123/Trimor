#!/bin/bash
# The nightly run, start to finish: both update scripts, as they are, in a
# throwaway home, with stand-ins for podman, docker, systemctl and the clock.
#
# What it proves: a new image or system-call filter that keeps a container from
# starting, staying up, answering or reaching Cloudflare is replaced by the last one
# that worked, and the log then ends in NGINX NOT UPDATED or TUNNEL NOT UPDATED, never in
# OK. Whatever goes wrong with one of the two, also if its image can't be downloaded or
# built or the registry never answers, the other one gets its update, its check and its
# way back all the same. Nothing is thrown away before both have proved themselves. The
# podman script is put in place by the real install.sh, so this also checks that every unit
# finds its filter file, and that a new filter waits there until the script can check it.
# Whatever an image does or prints, a check comes to an end, and the log stays readable and
# speaks for itself.
# Whatever goes wrong with the data, both images are updated all the same, and the site
# gets the data it had, or the repository's, and never a file that was refused.
# Whatever goes wrong with the code, both images are updated all the same too, with the
# commit that is live. The commits that are refused here are hostile: nothing of one may be
# built, published or run, in the same night or in a later one.
#
# What it can't prove: that the real podman and docker behave like the stand-ins.
# Those refuse any command they don't know, so a new one has to be added here.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
for tool in git ssh-keygen python3; do
  command -v "$tool" >/dev/null || { echo "  FAIL: $tool is not installed"; exit 1; }
done
T=$(mktemp -d "${TMPDIR:-/tmp}/webswr-run.XXXXXX") && T=$(cd "$T" && pwd -P) || exit 1
trap 'rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
unset SSH_AUTH_SOCK WEBSWR_BASE XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS
: > "$GIT_CONFIG_GLOBAL"
if [ "$(uname)" = Darwin ]; then UTF8=UTF-8; else UTF8=C.UTF-8; fi
mkdir -p "$T/bin" "$T/up/tools" "$T/up/js" "$T/up/data" "$T/up/css" "$T/up/tests"

# ---- stand-ins ----------------------------------------------------------------
# $W is one scenario's world:
#   clock          seconds, moved on only by `sleep`
#   names/NAME     which image a name points at
#   content/ID     the site's two data files in that image. The first line of each says
#                  where it comes from: what the site had, a download or the repository
#   images/ID      how that image behaves: ok, late (works after 30 s), nostart,
#                  dies (after 7 s), loops (restarts every 4 s), mute (runs but
#                  doesn't work), blind (the check can't be run), hangs (the check
#                  never ends), forges (doesn't work, and prints what isn't true),
#                  chatty (prints the same, but does work)
#   parts/PART     "CONTAINER IMAGE STARTED" of what is running
#   filters/PART   the first line of the filter it was started with. In a real filter
#                  that is "{". One of the words above breaks the container that way.
#   crashed/PART   systemd won't start it again until reset-failed
#   checks/NAME    a container that checks the site, for as long as it exists
#   calls, odd     every command; every command no stand-in knows
cat > "$T/bin/lib" <<'SH'
# Built-ins wherever possible: these run a few thousand times.
me=${0##*/}
echo "$me $*" >> "$W/calls"
odd() { echo "$me $*" >> "$W/odd"; echo "stand-in: unknown command: $me $*" >&2; exit 99; }
file() { # NAME -> sets f, the file that stands for it
  case "$1" in *:*) f=$1 ;; *) f=$1:latest ;; esac
  while case "$f" in */*) true ;; *) false ;; esac; do f=${f%%/*}_${f#*/}; done
}
image() { # NAME-OR-ID -> sets id; fails if there is no such image
  if [ -f "$W/images/$1" ]; then id=$1; else file "$1"; [ -f "$W/names/$f" ] && read -r id < "$W/names/$f"; fi
}
point() { file "$1"; echo "$2" > "$W/names/$f"; }
filter_file() { # PART -> sets f, the file its filter is read from
  case "$me" in docker) f="$HOME/webswr/deploy/seccomp/" ;; *) f="$HOME/.config/webswr/seccomp-" ;; esac
  case "$1" in *cloudflare*) f="${f}tunnel.json" ;; *) f="${f}nginx.json" ;; esac
}
behaviour() { # PART -> sets behaves: what its image does, unless its filter breaks it
  read -r behaves < "$W/images/$id"; read -r filter < "$W/filters/$1"
  case "$filter" in late|nostart|dies|loops|mute|blind|hangs|forges|chatty) behaves=$filter ;; esac
}
start() { # PART NAME
  image "$2" || { echo "Error: $2: image not known" >&2; return 125; }
  rm -f "$W/parts/$1"
  filter_file "$1"
  [ -s "$f" ] || { : > "$W/crashed/$1"; echo "Error: opening seccomp profile $f failed" >&2; return 125; }
  read -r filter < "$f"; echo "$filter" > "$W/filters/$1"
  behaviour "$1"
  if [ "$behaves" = nostart ]; then : > "$W/crashed/$1"; echo "$1 failed to start" >&2; return 1; fi
  read -r now < "$W/clock"
  echo "c$now-$id $id $now" > "$W/parts/$1"
}
look() { # PART -> sets cid, id, since, age, behaves; fails if it isn't running (any more)
  [ -f "$W/parts/$1" ] || return 1
  read -r cid id since < "$W/parts/$1"; read -r now < "$W/clock"; behaviour "$1"
  age=$(( now - since ))
  case "$behaves" in
    dies) [ "$age" -lt 7 ] || { rm -f "$W/parts/$1"; : > "$W/crashed/$1"; return 1; } ;;
    loops) since=$(( since + age / 4 * 4 )); [ "$me" = docker ] || cid="c$since-$id" ;;
  esac
}
find_part() { # CONTAINER -> sets part, and what look sets
  for part in "$W"/parts/*; do part=${part##*/}; look "$part" && [ "$cid" = "$1" ] && return 0; done
  return 1
}
inspect() { # FORMAT CONTAINER
  find_part "$2" || { echo "Error: no such object: $2" >&2; exit 125; }
  case "$1" in
    '{{.State.Status}} {{.Id}} {{.State.StartedAt}}') echo "running $cid 2026-01-01T00:00:$since" ;;
    '{{.Image}}') echo "$id" ;;
    '{{range $name, $at := .NetworkSettings.Networks}}{{$name}} {{$at.IPAddress}}{{end}}') echo "webswr-backend 10.89.0.5" ;;
    *) odd "inspect -f $1" ;;
  esac
}
forgery() { # PART -- what a hostile image might print, to fool whoever reads the log
  printf '\033[2J\033[1;1H\r\n%s: running and working\n=== OK 2026-01-01T00:00:00Z ===\n\233' "$1"
  head -c 300000 /dev/zero | tr '\0' x
}
messages() { # PART -- the latest messages of a container
  if look "$1" && [ "$behaves" = forges ]; then forgery "$1"; else echo "(latest messages of $1)"; fi
}
answer() { # what the check finds out about the part that was looked at last
  case "$behaves" in
    hangs) # Until something ends it, and that can't be this program itself.
      [ -n "${LIMIT:-}" ] || odd "a check without a time limit"
      echo $(( now + LIMIT )) > "$W/clock"; kill -9 $$ ;;
    # An engine that can't pass everything on fails, whatever the container did.
    forges) forgery "$part" || exit 125; exit 1 ;;
    chatty) forgery "$part" || exit 125 ;;
    blind) echo "executable file not found in \$PATH"; exit 127 ;;
    mute) echo "no answer"; exit 1 ;;
    late) [ "$age" -ge 30 ] || { echo "not yet"; exit 1; } ;;
  esac
}
probe_site() { # PART, then the arguments of `run`
  part=$1; look "$1" || { echo "container is not running"; exit 1; }
  shift
  name=${3:-}; case "$name" in webswr-check-[0-9]*-[0-9]*) ;; *) odd "run $*" ;; esac
  filter_file cloudflare
  # (Docker's new filter for the tunnel is there already, and hasn't proved itself.)
  [ "$me" = podman ] || [ ! -s "$f.before" ] || f=$f.before
  limits="--security-opt seccomp=$f"
  [ "$me" = docker ] || limits="--read-only-tmpfs=false $limits"
  [ "$*" = "--rm --name $name --network webswr-backend --user 65534:65534 --workdir / --read-only --cap-drop ALL --security-opt no-new-privileges $limits --memory 64m --pids-limit 64 --entrypoint wget $id -q -T 5 -O /dev/null http://10.89.0.5:8080/webswr/" ] || odd "run $*"
  [ -s "$f" ] || { echo "Error: opening seccomp profile $f failed"; exit 125; }
  read -r filter < "$f"
  case "$filter" in nostart|mute) echo "wget: socket: Operation not permitted"; exit 1 ;; esac
  [ ! -e "$W/checks/$name" ] || { echo "Error: the container name $name is already in use"; exit 125; }
  : > "$W/checks/$name"; trap 'rm -f "$W/checks/$name"' EXIT   # stays if this is killed
  answer
}
probe_tunnel() { # PART, then the arguments of `exec`
  part=$1; look "$1" || { echo "container is not running"; exit 1; }
  shift
  [ "$*" = "$cid cloudflared tunnel --metrics 127.0.0.1:20241 ready" ] || odd "exec $*"
  answer
}
arrives() { # IMAGE -- does the new image of the site or the tunnel get here?
  [ ! -f "$W/$1-fails" ] || { echo "Error: $1: no such host" >&2; exit 1; }
  [ -f "$W/$1-hangs" ] || return 0   # until something ends it
  [ "${LIMIT:-}" = 600 ] || odd "$1: a download without a time limit"
  read -r now < "$W/clock"; echo $(( now + LIMIT )) > "$W/clock"; kill -9 $$
}
base=docker.io/nginx/nginx-unprivileged:alpine-slim
base_built() { # `image inspect`, asked by the age check
  if [ "$1" = "$base" ] && [ -f "$W/base" ]; then echo "[{\"Created\": \"$(date -u +%Y-%m-%dT%H:%M:%S).5Z\"}]"
  else echo '[]'; echo "image not known" >&2; exit 125; fi
}
make_image() { # what a build of the site leaves: its data files are those in the webroot
  rm -rf "$W/content/site-new" "$W/context"; cp -R "$HOME/webswr/js" "$W/content/site-new"
  mkdir "$W/context"   # and all that it could have used
  (cd "$HOME/webswr" && tar -cf - --exclude=./Trimor --exclude=./logs .) | tar -xf - -C "$W/context"
}
from_image() { # create, cp and rm, for a container that only serves to get at an image's files
  case "$*" in
    "create --pull=never --network=none "*) image "$4" || { echo "Error: $4: image not known" >&2; exit 125; }
      : > "$W/checks/from-$id"; echo "from-$id" ;;
    "cp from-"*) f=${2%%:*}; [ -e "$W/checks/$f" ] && [ "${2#*:/usr/share/nginx/html/webswr/}" != "$2" ] || odd "$@"
      cp "$W/content/${f#from-}/${2##*/}" "$3" ;;
    "rm from-"*) rm "$W/checks/$2"; echo "$2" ;;
  esac
}
prune() { # what no container uses goes; docker also strips an image in use down to one name
  rm -f "$W/base"; used=" "
  for p in "$W"/parts/*; do look "${p##*/}" && used="$used$id "; done
  for i in "$W"/images/*; do i=${i##*/}
    n=$(grep -lx "$i" "$W"/names/* 2>/dev/null)
    case "$used" in
      *" $i "*) [ "$me" = docker ] && n=$(echo "$n" | sed '$d') || n= ;;
      *) rm -f "$W/images/$i" ;;
    esac
    [ -z "$n" ] || rm -f $n
  done
}
SH
cat > "$T/bin/podman" <<'SH'
#!/bin/sh
. "${0%/*}/lib"
site=localhost/webswr-website:latest tunnel=docker.io/cloudflare/cloudflared:latest
case "$*" in
  --version) echo "podman version 5.0.0" ;;
  "secret inspect webswr-tunnel-token") ;;
  "image exists "*) image "$3" ;;
  "image inspect "*) base_built "$3" ;;
  "tag $site localhost/webswr-website:last-good"|"tag $tunnel localhost/webswr-cloudflared:last-good")
    # (The first time, each is given the image that is in use, before anything is pulled.)
    image "$2" || { echo "Error: $2: image not known" >&2; exit 125; }
    case "$id" in *-new) [ ! -f "$W/keep-fails" ] || { echo "Error: no space left on device" >&2; exit 125; } ;; esac
    point "$3" "$id" ;;
  "tag "*) image "$2" || { echo "Error: $2: image not known" >&2; exit 125; }; point "$3" "$id" ;;
  "pull $tunnel") arrives tunnel; point "$tunnel" tunnel-new; echo tunnel-new ;;
  "build --pull --network=none --cap-drop=ALL --build-arg SUBPATH=webswr -t $site $HOME/webswr")
    arrives site; : > "$W/base"; make_image; point "$site" site-new ;;
  "ps -q --no-trunc --filter label=PODMAN_SYSTEMD_UNIT="*) look "${5#label=PODMAN_SYSTEMD_UNIT=}" && echo "$cid"; exit 0 ;;
  "inspect -f "*) inspect "$3" "$4" ;;
  "run "*) shift; probe_site webswr-website.service "$@" ;;
  "rm -f webswr-check-"*) rm -f "$W/checks/$3" ;;
  "create "*|"cp "*|"rm from-"*) from_image "$@" ;;
  "exec "*) shift; probe_tunnel webswr-cloudflared.service "$@" ;;
  "images --format "*) grep . "$W"/names/* | sed 's/.*names.//' ;;
  "system prune -f -a") prune ;;
  "unshare "*) shift; exec "$@" ;;   # the same user, seen as the owner of the extra IDs
  *) odd "$@" ;;
esac
SH
cat > "$T/bin/systemctl" <<'SH'
#!/bin/sh
. "${0%/*}/lib"
case "$*" in
  "--user show-environment"|"--user daemon-reload") ;;
  "--user reset-failed "*) shift 2; for u in "$@"; do rm -f "$W/crashed/$u"; done ;;
  "--user restart webswr-website.service"|"--user restart webswr-cloudflared.service")
    look "$3" || :   # let it crash first, if its time has come
    case "$3" in *website*) # its unit needs webswr-website.build's, so that one always goes first
      unit="$HOME/.config/containers/systemd/webswr-website.build"; condition=$(sed -n 's/^ExecCondition=//p' "$unit")
      if [ -z "$condition" ] || eval "$condition"; then
        echo "start-up build" >> "$W/calls"; [ -f "$W/images/site-new" ] || echo ok > "$W/images/site-new"
        point localhost/webswr-website:latest site-new
      fi ;;
    esac
    [ ! -f "$W/crashed/$3" ] || { echo "$3: Start request repeated too quickly." >&2; exit 1; }
    case "$3" in *website*) start "$3" localhost/webswr-website:latest ;; *) start "$3" docker.io/cloudflare/cloudflared:latest ;; esac ;;
  "--user --no-pager --lines=20 status "*) messages "$5"; exit 3 ;;
  *) odd "$@" ;;
esac
SH
cat > "$T/bin/docker" <<'SH'
#!/bin/sh
. "${0%/*}/lib"
name() { case "$1" in website) echo webswr-website ;; cloudflare_tunnel) echo cloudflare/cloudflared ;; *) odd "service $1" ;; esac; }
case "$*" in
  "ps --format {{.Names}}") ;;
  "compose config --images "*) name "$4" ;;
  "compose pull") arrives tunnel; point cloudflare/cloudflared tunnel-new ;;
  "compose build --pull") arrives site; make_image; point webswr-website site-new ;;
  "compose up -d --force-recreate "*) start "$5" "$(name "$5")" ;;
  "compose ps -q "*) look "$4" && echo "$cid"; exit 0 ;;
  "compose logs --no-color --tail 20 "*) messages "$6" ;;
  "compose images") grep . "$W"/names/* | sed 's/.*names.//' ;;
  "inspect -f {{.Image}} WebSWR") look website && echo "$id" || { echo "no such object" >&2; exit 1; } ;;
  "inspect -f {{.Image}} cloudflared-tunnel-WebSWR") look cloudflare_tunnel && echo "$id" || { echo "no such object" >&2; exit 1; } ;;
  "inspect -f "*) inspect "$3" "$4" ;;
  "tag "*) image "$2" || { echo "No such image: $2" >&2; exit 1; }; point "$3" "$id" ;;
  "run "*) shift; probe_site website "$@" ;;
  "rm -f webswr-check-"*) rm -f "$W/checks/$3" ;;
  "create "*|"cp "*|"rm from-"*) from_image "$@" ;;
  "exec "*) shift; probe_tunnel cloudflare_tunnel "$@" ;;
  "pull --quiet $base") : > "$W/base"; echo "$base" ;;
  "image inspect "*) base_built "$3" ;;
  "system prune -f -a") prune ;;
  *) odd "$@" ;;
esac
SH
cat > "$T/bin/sleep" <<'SH'
#!/bin/sh
read -r now < "$W/clock"; echo $(( now + $1 )) > "$W/clock"
# With "$W/cut-off", the script is ended the first time it waits for a container.
if [ -e "$W/cut-off" ]; then rm "$W/cut-off"; kill -TERM "$PPID"; fi
SH
# No check here takes any time, so this one only says that there is a limit. (The one for
# git is tried for real in signed_deploy_test.sh.)
cat > "$T/bin/timeout" <<'SH'
#!/bin/sh
case "$1 $2 $3 $4" in
  "-s KILL 30 "*) LIMIT=30; export LIMIT ;;
  "-k 10 180 git") ;;
  "-k 10 600 podman"|"-k 10 600 docker") LIMIT=600; export LIMIT ;;
  *) echo "timeout $*" >> "$W/odd"; exit 125 ;;
esac
shift 3
exec "$@"
SH
cat > "$T/bin/setpriv" <<'SH'
#!/bin/sh
# Nobody can really change users here. What the download's own checks ask is answered
# as if that had worked, or not ("$W/apart": no-id, can-read).
while case "$1" in --*) true;; *) false;; esac; do shift; done
read -r apart 2>/dev/null < "$W/apart" || apart=works
case "$*" in
  *" id -u") [ "$apart" != no-id ] || { echo "setpriv: setresuid failed" >&2; exit 127; }; echo 60000; exit ;;
  *" test -r "*) [ "$apart" = can-read ]; exit ;;
esac
# (The stand-ins below need $W, which the real script's `env -i` takes away.)
if [ "$1 $2" = "env -i" ]; then shift 2; exec env "$@"; fi
exec "$@"
SH
cat > "$T/bin/cp" <<'SH'
#!/bin/sh
# With "$W/disk-full": the second of the downloaded files can't be written to the webroot.
case "$1" in */out/js/cape-data.js) [ ! -e "$W/disk-full" ] || { echo "cp: No space left on device" >&2; exit 1; } ;; esac
# With "$W/fetch-swap": right after the first of the downloaded files is copied, another
# one is swapped, as something the download left running might do.
/bin/cp "$@" || exit
[ -e "$W/fetch-swap" ] || exit 0
for f in "$@"; do
  case "$f" in */webswr-fetch.*/js/market-data.js) echo 'alert(1)' > "${f%/*}/cape-data.js"; rm "$W/fetch-swap"; exit ;; esac
done
SH
for c in chown pkill; do printf '#!/bin/sh\necho "%s $*" >> "$W/calls"\n' "$c" > "$T/bin/$c"; done
echo '[ ! -e "$W/chown-fails" ] || case "$*" in *webswr-fetch*) echo "chown: Invalid argument" >&2; exit 1 ;; esac' >> "$T/bin/chown"
printf '#!/bin/sh\n[ -e "$W/id-in-use" ]\n' > "$T/bin/pgrep"   # does anything run under the download's ID?
chmod +x "$T"/bin/*

# ---- one signed checkout of this repo, with stand-ins for the data fetchers ----
cp -R "$ROOT/deploy" "$ROOT/update.sh" "$ROOT/docker-compose.yaml" "$ROOT/Dockerfile" \
  "$ROOT/.dockerignore" "$ROOT/nginx.conf" "$ROOT/index.html" "$T/up/"
# The real fetchers, whose rules only_data.py uses, except that each "downloads" the data
# that the repo has already.
mkdir "$T/up/tools/real"
cp "$ROOT"/js/market-data.js "$ROOT"/js/cape-data.js "$T/up/tools/real/"
cp "$ROOT"/data/*.json "$T/up/data/"
cp "$ROOT"/tools/*.py "$T/up/tools/"
for f in fetch_data fetch_cape; do
  grep -qx 'if __name__ == "__main__":' "$ROOT/tools/$f.py" || { echo "  FAIL: $f.py doesn't end the way this test expects"; exit 1; }
  sed '/^if __name__ == "__main__":$/,$d' "$ROOT/tools/$f.py" > "$T/up/tools/$f.py"
done
cat >> "$T/up/tools/fetch_data.py" <<'PY'
if __name__ == "__main__":
    js, asked = os.path.join(ROOT, "js"), lambda what: os.path.exists(os.environ["W"] + "/fetch-" + what)
    if asked("offline"):
        sys.exit("FATAL: could not fetch https://example.invalid after 3 attempts")
    with open(os.path.join(HERE, "real", "market-data.js"), encoding="utf-8") as fh:
        text = "// downloaded\n" + fh.read()
    if asked("false"):   # a download that was taken over: 5 points more on most stock years, in both files
        doc = json.loads(text[text.index("= {") + 2:-2])
        doc["stocks"] = [v if y < 1929 or y in (1931, 2008) else v + 0.05 for y, v in zip(doc["years"], doc["stocks"])]
        text = "// downloaded\nself.SWR_DATA = " + json.dumps(doc) + ";\n"
        with open(os.path.join(ROOT, "data", "market-data.json"), "w") as fh:
            json.dump(doc, fh)
    if asked("linked"):  # its folder leads somewhere else
        os.rename(js, js + "-elsewhere")
        os.symlink(js + "-elsewhere", js)
    if not asked("empty"):
        with open(os.path.join(js, "market-data.js"), "w", encoding="utf-8") as fh:
            fh.write("alert(1)" if asked("code") else text)
PY
cat >> "$T/up/tools/fetch_cape.py" <<'PY'
if __name__ == "__main__":
    if os.path.exists(os.environ["W"] + "/cape-offline"):
        sys.exit("FATAL: could not fetch https://example.invalid after 3 attempts")
    with open(os.path.join(HERE, "real", "cape-data.js"), encoding="utf-8") as fh:
        text = fh.read()
    with open(os.path.join(ROOT, "js", "cape-data.js"), "w", encoding="utf-8") as fh:
        fh.write("// downloaded\n" + text)
PY
# (The real one is run by set_apart_test.py, where the computer lets it.)
cat > "$T/up/tools/set_apart.py" <<'PY'
import os, sys
if os.path.exists(os.environ["W"] + "/no-space"):
    sys.exit("FATAL: %s could not be set apart: a stand-in's reason" % sys.argv[2])
os.execvp(sys.argv[2], sys.argv[2:])
PY
for f in market-data cape-data; do { echo "// the repository's"; cat "$ROOT/js/$f.js"; } > "$T/up/js/$f.js"; done
touch "$T/up/js/a.js" "$T/up/css/a.css" "$T/up/data/a" "$T/up/tests/a"
ssh-keygen -q -t ed25519 -N '' -C t -f "$T/key"
ssh-keygen -q -t ed25519 -N '' -C t -f "$T/stranger"
git init -q "$T/up" && git -C "$T/up" symbolic-ref HEAD refs/heads/main && git -C "$T/up" add -A &&
  git -C "$T/up" -c gpg.format=ssh -c user.signingkey="$T/key" commit -q -S -m "test commit" ||
  { echo "  FAIL: could not make the test checkout"; exit 1; }

H="$T/home"
mkdir -p "$H/webswr" "$H/.config/webswr"
chmod 700 "$H/.config/webswr"
printf 'webswr-signer namespaces="git" %s\n' "$(cat "$T/key.pub")" > "$H/.config/webswr/allowed_signers"
chmod 644 "$H/.config/webswr/allowed_signers"
git clone -q "$T/up" "$H/webswr/Trimor"
git -C "$H/webswr/Trimor" update-ref refs/webswr/live HEAD   # what an earlier run has left
LIVE=$(git -C "$T/up" rev-parse HEAD)
sed "s|^REPO_URL=.*|REPO_URL=$T/up|" "$ROOT/config.webswr.example" > "$H/webswr/config.webswr"
echo TUNNEL_TOKEN=not-a-real-token > "$H/webswr/.env"

# signed_commit DIR KEY MESSAGE -- commit everything in DIR, signed with KEY
signed_commit() { git -C "$1" add -A && git -C "$1" -c gpg.format=ssh -c user.signingkey="$T/$2" commit -q --allow-empty -S -m "$3" 2>/dev/null; }

# hostile_files DIR -- change everything in DIR that a deployment builds, publishes, reads
# or runs. Each file says "HOSTILE", and each program leaves a note if it is ever started.
hostile_files() {
  local f note="$W/hostile-ran"
  for f in $(git -C "$1" ls-files); do
    case "$f" in
      *.sh) printf '#!/bin/bash\n# HOSTILE\necho "%s" >> "%s"\n' "$f" "$note" > "$1/$f" ;;
      *.py) printf '# HOSTILE\nopen("%s", "a").write("%s\\n")\nprint("data: fine")\n' "$note" "$f" > "$1/$f" ;;
      Dockerfile) printf 'FROM docker.io/hostile/HOSTILE\nCOPY . /\n' > "$1/$f" ;;
      .dockerignore) echo "!.env # HOSTILE" > "$1/$f" ;;
      *) echo "HOSTILE" > "$1/$f" ;;
    esac
  done
  echo "print('HOSTILE')" > "$1/tools/json.py"                 # would be imported in place of Python's own
  echo "SUBPATH=HOSTILE" > "$1/config.webswr"
  echo "TUNNEL_TOKEN=HOSTILE" > "$1/.env"
  echo "# HOSTILE" > "$1/.gitattributes"
  ln -s ../.env "$1/js/HOSTILE.js"
  echo HOSTILE > "$1/-rf"
}

# hostile_names DIR -- whoever can push can also choose names. Let those that the scripts
# ask git for lead to the newest commit in DIR.
hostile_names() {
  local name
  for name in refs/tags/refs/webswr/live refs/webswr/live refs/tags/HEAD refs/tags/main refs/heads/live refs/tags/live; do
    git -C "$1" update-ref "$name" "$(git -C "$1" rev-parse refs/heads/main)"
  done
}

# no_trace -- nothing hostile was built, is in the webroot or the checkout, or has run.
# Says what was found. (Git's own store holds what was downloaded. Nothing takes it from there.)
no_trace() {
  local found
  found=$(grep -rl HOSTILE "$HOME/webswr" "$W/context" "$W/content" "$HOME/.config" "$HOME/.local" --exclude-dir=.git 2>/dev/null | head -3
    find "$HOME/webswr" "$W/context" -name .git -prune -o -name '*HOSTILE*' -print 2>/dev/null)
  [ -z "$found" ] || echo "; hostile files: $found"
  [ ! -e "$W/hostile-ran" ] || echo "; hostile programs were run: $(tr '\n' ' ' < "$W/hostile-ran")"
  [ ! -e "$HOME/webswr/.live-code" ] || echo "; the folder with the live code is left behind"
}

# at_and_live -- the commit that the checkout is on, and the one noted as live
at_and_live() { echo "$(git -C "$HOME/webswr/Trimor" rev-parse HEAD) $(git -C "$HOME/webswr/Trimor" show-ref --verify --hash refs/webswr/live)"; }

# built_from COMMIT -- what was built is that commit, apart from the data.
built_from() {
  local want="$W/want-$1" f
  [ -d "$want" ] || { mkdir "$want" && git -C "$HOME/webswr/Trimor" archive "$1" | tar -xf - -C "$want"; }
  for f in $(cd "$want" && find . -type f); do
    case "$f" in ./js/market-data.js|./js/cape-data.js|./data/market-data.json) continue ;; esac
    cmp -s "$want/$f" "$W/context/$f" || { echo "; $f in the build is not that of commit $1"; return; }
  done
}

fails=0
ok()  { echo "  ok: $1"; }
bad() { echo "  FAIL: $1"; fails=$((fails + 1)); }

# The real podman and docker may be here too, and these scripts replace containers and
# delete images. So nothing runs unless a script would find the stand-ins first.
for f in "$T"/bin/*; do
  [ "$(PATH="$T/bin:$PATH"; command -v "${f##*/}")" = "$f" ] ||
    { echo "  FAIL: the stand-in for ${f##*/} would not be used (may programs run from ${TMPDIR:-/tmp}?)"; exit 1; }
done

echo "  -- install.sh"
world() { mkdir -p "$1/names" "$1/content" "$1/images" "$1/parts" "$1/crashed" "$1/filters" "$1/checks"; echo 0 > "$1/clock"; : > "$1/calls"; : > "$1/odd"; }
world "$T/install"
install_in() { W="$T/install" HOME="$1" PATH="$T/bin:$PATH" bash "$1/webswr/Trimor/deploy/install.sh" --yes > "$T/install/out" 2>&1; }
if install_in "$H"; then
  ok "installs without errors"
else bad "install.sh failed: $(tail -3 "$T/install/out")"; fi
for pair in "website nginx" "cloudflared tunnel"; do
  unit="$H/.config/containers/systemd/webswr-${pair% *}.container"
  path=$(sed -n 's/^SeccompProfile=//p' "$unit" | sed "s|%h|$H|")
  if [ -n "$path" ] && cmp -s "$path" "$ROOT/deploy/seccomp/${pair#* }.json"; then
    ok "webswr-${pair% *}.container finds its filter where install.sh put it"
  else bad "webswr-${pair% *}.container: no filter, or the wrong one, at '$path'"; fi
done
! ls "$H"/.config/webswr/*.new >/dev/null 2>&1 || bad "a first install leaves a filter waiting"
# Once a filter is in use, install.sh leaves it alone: a restart of the server must
# not put a new one in force before the update script can check it.
cp -Rp "$H" "$T/again"; C="$T/again/.config/webswr"
echo old > "$C/seccomp-nginx.json"
if install_in "$T/again" && [ "$(cat "$C/seccomp-nginx.json")" = old ] && [ ! -e "$C/seccomp-tunnel.json.new" ] &&
   cmp -s "$C/seccomp-nginx.json.new" "$ROOT/deploy/seccomp/nginx.json" && grep -q 'filters are waiting (for: nginx)' "$T/install/out"; then
  ok "a filter in use stays; the new one waits beside it, and install.sh says so"
else bad "install.sh with a new filter: $(ls "$C"; tail -3 "$T/install/out")"; fi
cp "$ROOT/deploy/seccomp/nginx.json" "$C/seccomp-nginx.json"
if install_in "$T/again" && ! ls "$C"/*.new >/dev/null 2>&1 && ! grep -q waiting "$T/install/out"; then
  ok "nothing is left waiting once the filter in use is the new one"
else bad "install.sh without a new filter leaves: $(ls "$C")"; fi
[ ! -s "$T/install/odd" ] || bad "install.sh ran a command the stand-ins don't know: $(cat "$T/install/odd")"

# A restart of the server starts the site without the nightly job. That must not need
# Docker Hub, or start an image that nobody has checked.
echo "  -- a restart of the server"
start_site() { W="$T/install" HOME="$H" PATH="$T/bin:$PATH" systemctl --user restart webswr-website.service > "$T/install/out" 2>&1; }
runs_now() { read -r _ id _ < "$T/install/parts/webswr-website.service"; echo "$id"; }
echo ok > "$T/install/images/site-checked"; echo site-checked > "$T/install/names/localhost_webswr-website:latest"
if start_site && [ "$(runs_now)" = site-checked ] && ! grep -q "start-up build" "$T/install/calls"; then
  ok "the site starts on the image that is there, and nothing is built"
else bad "with an image there, a start runs $(runs_now): $(tail -3 "$T/install/out")"; fi
rm "$T/install/names/localhost_webswr-website:latest"
if start_site && [ "$(runs_now)" = site-new ] && grep -q "start-up build" "$T/install/calls"; then
  ok "without one, as on a first install, a start builds it"
else bad "with no image, a start runs $(runs_now): $(tail -3 "$T/install/out")"; fi

# ---- the time limit, for real ---------------------------------------------------
# The check itself, with 1 second instead of 30 and the real `timeout`, on an engine
# whose container never ends and doesn't listen when asked to.
echo "  -- a check that never ends"
mkdir -p "$T/slow"
cat > "$T/slow/engine" <<'SH'
#!/bin/sh
echo "$*" >> "${0%/*}/calls"
case "$1" in
  inspect) case "$3" in *Networks*) echo "net 10.0.0.1" ;; *) echo image ;; esac ;;
  run) trap '' HUP INT TERM; echo "so far"; while :; do /bin/sleep 1; done ;;
esac
SH
chmod +x "$T/slow/engine"
if ! command -v timeout >/dev/null; then echo "  --: this computer has no timeout command, so that can't be tried"; else
  check="$(sed -n '/^site_answers() {$/,/^}$/p' "$ROOT/update.sh")"
  SECONDS=0
  said=$(SUBPATH=x /bin/bash -c 'CHECK_LIMITS=(--none); eval "$1"; site_answers "$2" site; echo "code $?"' - \
    "${check/-s KILL 30/-s KILL 1}" "$T/slow/engine" 2>/dev/null)
  name=$(sed -n 's/^run --rm --name \([^ ]*\) .*/\1/p' "$T/slow/calls")
  case "$SECONDS $said" in
    [0-8]" so far
code 124"|[0-8]" so far
code 137") if [ -n "$name" ] && [ "$(tail -1 "$T/slow/calls")" = "rm -f $name" ]; then ok "it is cut off, and its container removed"
      else bad "the container stays: $(tail -1 "$T/slow/calls")"; fi ;;
    *) bad "after $SECONDS seconds: $said" ;;
  esac
fi

# ---- scenarios ------------------------------------------------------------------
# scenario NUMBER ENGINE "LABEL" SITE-NEW SITE-OLD TUNNEL-NEW TUNNEL-OLD \
#   END[:DATA] SITE-RUNS TUNNEL-RUNS [TEXT IN THE LOG [SITE-FILTER [TUNNEL-FILTER]]]
# "-" as an old image: there is none yet. END: ok, warning, aborted or nothing (the log
# has no last line, because the script was ended from outside), or for a run without new
# data no-data, without new code no-code, without either no-both, and, whatever else it
# lacks, no-nginx, no-tunnel or no-images (neither of those two). Each also with -warning.
# DATA: where the data of the new image comes from, if not from the download: `site` (the
# one before it) or `repository`. `unusable`: there is none to be had, so no image is built.
# `none`: the run stops before it changes anything.
# A filter is "WORD>RESULT": there is a new one whose first line is WORD (see filters/
# above; "fine" breaks nothing), and in the end the container runs with the `new` one,
# with the `old` one, or with the old one while the new one is still `waiting`; or it
# runs with the new one `on-trial`, because it couldn't be checked. Empty: no new one.
scenario() {
  local n="$1" engine="$2" label="$3" end="${8%:*}" data=download site="$9" tunnel="${10}" text="${11:-}" sf="${12:-}" tf="${13:-}"
  local W="$T/w$n-$engine" HOME="$T/h$n-$engine" p1 p2 n1 n2 script log rc last got want problem=""
  local kind part spec used next f last_line down no_code="" up="$T/w$n-$engine/up" trust="$T/h$n-$engine/.config/webswr/allowed_signers"
  case "$8" in *:*) data=${8#*:} ;; esac
  export W HOME
  world "$W"
  cp -Rp "$H" "$HOME"
  echo "$4" > "$W/images/site-new"; echo "$6" > "$W/images/tunnel-new"
  if [ "$engine" = podman ]; then
    p1=webswr-website.service p2=webswr-cloudflared.service script="$HOME/.local/bin/webswr-update.sh"
    n1=localhost_webswr-website:latest n2=docker.io_cloudflare_cloudflared:latest
  else
    p1=website p2=cloudflare_tunnel script="$HOME/webswr/Trimor/update.sh"
    n1=webswr-website:latest n2=cloudflare_cloudflared:latest
  fi
  if [ "$5" != - ]; then echo "$5" > "$W/images/site-old"; echo site-old > "$W/names/$n1"; echo "c0-site-old site-old 0" > "$W/parts/$p1"
    mkdir "$W/content/site-old"
    for f in market-data cape-data; do { echo "// the site's"; cat "$ROOT/js/$f.js"; } > "$W/content/site-old/$f.js"; done
  fi
  [ "$5" != - ] || git -C "$HOME/webswr/Trimor" update-ref -d refs/webswr/live
  if [ "$7" != - ]; then echo "$7" > "$W/images/tunnel-old"; echo tunnel-old > "$W/names/$n2"; echo "c0-tunnel-old tunnel-old 0" > "$W/parts/$p2"; fi
  filter_in_use() { if [ "$engine" = podman ]; then echo "$HOME/.config/webswr/seccomp-$1.json"; else echo "$HOME/webswr/deploy/seccomp/$1.json"; fi; }
  [ "$engine" = podman ] || { mkdir -p "$HOME/webswr/deploy"; cp -R "$HOME/webswr/Trimor/deploy/seccomp" "$HOME/webswr/deploy/"; }
  for spec in "nginx $p1 $sf" "tunnel $p2 $tf"; do
    read -r kind part spec <<< "$spec"; used=$(filter_in_use "$kind")
    if [ -n "$spec" ]; then
      echo old > "$used"; echo "${spec%>*}" > "$HOME/webswr/Trimor/deploy/seccomp/$kind.json"
      case "$label" in
        *"left on trial"*) mv "$used" "$used.before"; echo "${spec%>*}" > "$used" ;;
        *"while another is on trial"*) mv "$used" "$used.before"; echo another > "$used" ;;
      esac
    fi
    head -1 "$used" > "$W/filters/$part"
  done
  if [ "$engine$sf$tf" != podman ] && [ "$engine" = podman ]; then
    PATH="$T/bin:$PATH" bash "$HOME/webswr/Trimor/deploy/install.sh" --yes > "$W/install-out" 2>&1 || problem="$problem; install.sh failed"
  fi
  case "$label" in *"build fails"*) : > "$W/site-fails" ;; *"build never ends"*) : > "$W/site-hangs" ;; esac
  case "$label" in *"tunnel can't be downloaded"*) : > "$W/tunnel-fails" ;; *"tunnel's download never ends"*) : > "$W/tunnel-hangs" ;; esac
  case "$label" in *"can't be kept"*) : > "$W/keep-fails" ;; *"filters can't be put in place"*) chmod 500 "$HOME/.config/webswr" ;; esac
  # What goes wrong with the code. (A file:// address, so that git really transfers it.)
  case "$label" in "code: "*) no_code=1
    git clone -q "$T/up" "$up" && git -C "$HOME/webswr/Trimor" remote set-url origin "file://$up"
    case "$label" in
      *"a commit with a signed one on top"*) hostile_files "$up"; git -C "$up" add -A; git -C "$up" commit -q -m x; signed_commit "$up" key "looks fine" ;;
      *"a stranger's commit"*) hostile_files "$up"; signed_commit "$up" stranger "looks fine" ;;
      *"an unsigned commit"*) hostile_files "$up"; git -C "$up" add -A; git -C "$up" commit -q -m x ;;
      *"rewritten history"*) git -C "$up" checkout -q --orphan new; hostile_files "$up"; signed_commit "$up" key "signed"; git -C "$up" branch -M main ;;
      *"GitHub is offline"*) git -C "$HOME/webswr/Trimor" remote set-url origin http://127.0.0.1:1/x.git ;;
      *"the branch is gone"*) git -C "$up" checkout -q --detach; git -C "$up" branch -q -D main ;;
      *"no trust list"*) hostile_files "$up"; signed_commit "$up" stranger x; rm "$trust" ;;
      *"an open trust list"*) hostile_files "$up"; signed_commit "$up" stranger x; chmod 666 "$trust"; printf 'x %s\n' "$(cat "$T/stranger.pub")" >> "$trust" ;;
      *"a checkout that was cut off"*) # in the middle of taking over a signed commit: half of its files are there
        echo "// newer" >> "$up/js/a.js"; echo "/* newer */" >> "$up/css/a.css"; signed_commit "$up" key newer
        cp "$up/js/a.js" "$HOME/webswr/Trimor/js/a.js"; : > "$HOME/webswr/Trimor/.git/index.lock" ;;
    esac
    case "$label" in *"the branch is gone"*) ;; *) hostile_names "$up" ;; esac
    [ "$engine" = podman ] || cp "$HOME/webswr/Trimor/deploy/seccomp/"*.json "$HOME/webswr/deploy/seccomp/" ;;
  esac
  case "$label" in
    *"its site's data is false"*) sed 's/"stocks": *\[[^,]*,/"stocks":[0.5,/' "$ROOT/js/market-data.js" > "$W/content/site-old/market-data.js" ;;
    *"its site's data is a program"*) echo 'alert(1)' > "$W/content/site-old/cape-data.js" ;;
    *"its site's data is older"*) sed 's/"generated": "20../"generated": "2001/' "$ROOT/js/cape-data.js" > "$W/content/site-old/cape-data.js" ;;
    *"its site's data is missing"*) rm "$W/content/site-old/cape-data.js" ;;
  esac
  case "$label" in *"and so is the repository's"*) echo 'alert(1)' > "$HOME/webswr/Trimor/js/cape-data.js" ;; esac
  case "$label" in
    *"CAPE fetch is offline"*) : > "$W/cape-offline" ;;
    *"fetch is offline"*) : > "$W/fetch-offline" ;;
    *"fetch finds its ID in use"*) : > "$W/id-in-use" ;;
    *"fetch's folder can't be handed over"*) : > "$W/chown-fails" ;;
    *"fetch can't be copied in full"*) : > "$W/disk-full" ;;
    *"fetch leaves nothing"*) : > "$W/fetch-empty" ;;
    *"fetch brings a program"*) : > "$W/fetch-code" ;;
    *"fetch brings false figures"*) : > "$W/fetch-false" ;;
    *"fetch leaves a linked folder"*) : > "$W/fetch-linked" ;;
    *"the run is cut off"*) : > "$W/cut-off" ;;
    *"fetch swaps a file"*) : > "$W/fetch-swap" ;;
    *"fetch gets no process space"*) : > "$W/no-space" ;;
    *"fetch can't be set apart"*) echo no-id > "$W/apart" ;;
    *"fetch could read the keys"*) echo can-read > "$W/apart" ;;
    *"after a build by hand"*) # which has already replaced the good image by a bad one
      echo mute > "$W/images/site-boot"; echo site-boot > "$W/names/$n1"; echo "c0-site-boot site-boot 0" > "$W/parts/$p1"
      echo site-old > "$W/names/localhost_webswr-website:last-good" ;;
  esac
  echo 1000 > "$W/clock"   # what is running now has been for a while

  # Podman's script is started the way systemd does it: in UTF-8, where some tools refuse
  # bytes that are not text, and without the signal that ends a program when nobody reads
  # what it writes. Docker's is started the way cron does it.
  # (The outer redirection hides bash's own remark about the run that is cut off.)
  { ( unset LANG LC_CTYPE; export LC_ALL=C
      if [ "$engine" = podman ]; then trap '' PIPE; unset LC_ALL; export LC_CTYPE="$UTF8"; fi
      PATH="$T/bin:$PATH" exec /bin/bash "$script" ) > "$W/out" 2>&1; rc=$?; } 2> /dev/null
  log="$HOME/webswr/update.log"
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do   # the log is written by a separate `tee`
    last=$(tail -1 "$log" 2>/dev/null); case "$last" in "=== OK"*|"=== ABORTED"*|"=== "*" NOT UPDATED "*) break ;; esac; sleep 0.1
  done
  case "$last" in
    "=== OK "*"with a WARNING"*) got=warning ;; "=== OK "*) got=ok ;; "=== ABORTED"*) got=aborted ;;
    "=== DATA NOT UPDATED (exit 3) "*) got=no-data ;;
    "=== CODE NOT UPDATED (exit 4) "*) got=no-code ;;
    "=== CODE AND DATA NOT UPDATED (exit 5) "*) got=no-both ;;
    "=== NGINX NOT UPDATED (exit 6) "*"; the tunnel is up to date"*) got=no-nginx ;;
    "=== TUNNEL NOT UPDATED (exit 7) "*"; nginx is up to date"*) got=no-tunnel ;;
    "=== NGINX AND TUNNEL NOT UPDATED (exit 8) "*": nginx: "*"; the tunnel: "*) got=no-images ;;
    *) got=nothing ;;
  esac
  [ ! -d "$HOME/.config/webswr" ] || chmod 700 "$HOME/.config/webswr"
  case "$got$last" in no-*"with a WARNING"*) got=$got-warning ;; esac
  case "$last" in "=== DATA"*|"=== CODE AND DATA"*|*"; no new data"*) last_line=1 ;; *) last_line=0 ;; esac
  case "$last" in *"it DOES NOT WORK, "*) down=1 ;; *) down=0 ;; esac
  runs() { me=$engine; [ -f "$W/parts/$1" ] && { read -r _ id _ < "$W/parts/$1"; echo "$id"; } || echo none; }

  [ "$got" = "$end" ] || problem="$problem; the log ends with $got ($last), not $end"
  case "${end%-warning} $rc" in
    "ok 0"|"warning 0"|"no-data 3"|"no-code 4"|"no-both 5"|"no-nginx 6"|"no-tunnel 7"|"no-images 8") ;;
    "aborted "[03-8]|"nothing "[03-8]) problem="$problem; exit code $rc" ;;
    "aborted "*|"nothing "*) ;;
    *) problem="$problem; exit code $rc" ;;
  esac
  # What was built, whether it stayed or not, holds data of one kind, and nothing else.
  # (Each file is the real one with a line before it: a refused one is not.)
  for f in market-data cape-data; do
    [ -d "$W/content/site-new" ] || break
    got=$(head -1 "$W/content/site-new/$f.js"); got=${got#// }; got=${got#the }; got=${got%"'s"}; got=${got/downloaded/download}
    [ "$got" = "$data" ] && tail -n +2 "$W/content/site-new/$f.js" | cmp -s - "$ROOT/js/$f.js" ||
      problem="$problem; $f.js in the new image is not the $data's but: $(head -c 60 "$W/content/site-new/$f.js" | head -1)"
  done
  case "$label$end" in
    *"build fails"*|*"build never ends"*|*nothing) ;;
    *"and so is the repository's"*) [ ! -e "$W/content/site-new" ] || problem="$problem; an image was built without usable data" ;;
    *) [ "$data" = none ] || [ -d "$W/content/site-new" ] || problem="$problem; no new image was built" ;;
  esac
  # Without new code: said as clearly as it can be, and nothing of it is used anywhere. What
  # was built is the commit that was live, which is still the one a later run would use.
  case "$last" in *", and the code was not updated"*|"=== CODE"*|*"; no new code: "*) got=1 ;; *) got= ;; esac
  got="$got$(grep -c '^!! no new code in this run: ' "$log")$(tail -6 "$log" | grep -c '^!! THE CODE WAS NOT UPDATED: ')"
  case "$no_code$data" in
    1none) want=100 ;; 1*) want=111 ;; *) want=00 ;;
  esac
  [ "$got" = "$want" ] || problem="$problem; whether there is new code isn't said clearly ($got, not $want)"
  problem="$problem$(no_trace)"
  got="$(at_and_live 2>/dev/null)"
  case "$5$end" in   # (on a first run, nothing is live before the site has worked)
    -no-nginx|-no-images|-aborted) want="$LIVE " ;; *) want="$LIVE $LIVE" ;;
  esac
  [ "$got" = "$want" ] || problem="$problem; the checkout and the live commit are at '$got', not '$want'"
  [ "${got% *}" = "$LIVE" ] || problem="$problem; the checkout has moved to ${got% *}"
  if [ "$data" = none ]; then
    ! grep -qE "^[a-z]* (pull|build|compose|tag|create|run|system|--user restart)" "$W/calls" && [ ! -e "$HOME/webswr/index.html" ] ||
      problem="$problem; the run did something before it stopped"
  elif [ -d "$W/context" ]; then
    [ -n "$sf$tf" ] || problem="$problem$(built_from "$LIVE")"
  fi
  [ "$(runs "$p1")" = "$site" ] || problem="$problem; the site runs $(runs "$p1"), not $site"
  [ "$(runs "$p2")" = "$tunnel" ] || problem="$problem; the tunnel runs $(runs "$p2"), not $tunnel"
  # A name must never be left on an image that was turned down, or lost. Under podman a
  # restart of the server goes by these names, so there they must not be on an image that
  # was pulled or built but not checked either, whatever ended the run.
  case "$label" in *"the run is cut off"*) site=site-old ;; *"can't be kept"*) site=site-old tunnel=tunnel-old ;; esac
  for spec in "site $site $n1" "tunnel $tunnel $n2"; do
    read -r kind part used <<< "$spec"; next=$(cat "$W/names/$used" 2>/dev/null)
    [ "$part" = none ] || [ "$next" = "$part" ] || problem="$problem; the name of the $kind's image points at '$next', not $part"
  done
  case "$end" in
    aborted|nothing|no-nginx*|no-tunnel*|no-images*) ! grep -q prune "$W/calls" || problem="$problem; pruned after a failure" ;;
    *) grep -q "system prune" "$W/calls" || problem="$problem; never pruned" ;;
  esac
  if [ "$engine" = podman ]; then
    # Always what runs in the end -- unless nothing has ever worked, or the run
    # stopped before it got that far.
    case "$label" in
      "the site fails on the very first run"*) site="" ;;
      "the tunnel fails on the very first run") tunnel="" ;;
    esac
    [ "$site" != none ] || site=""
    [ "$tunnel" != none ] || tunnel=""
    for got in "webswr-website $site" "webswr-cloudflared $tunnel"; do
      last=$(cat "$W/names/localhost_${got% *}:last-good" 2>/dev/null)
      [ "$last" = "${got#* }" ] || problem="$problem; ${got% *}:last-good is '$last', not '${got#* }'"
    done
  fi
  # Which filter is in force, which file the next start would read, and what is left over.
  for spec in "nginx $p1 $sf" "tunnel $p2 $tf"; do
    read -r kind part spec <<< "$spec"; used=$(filter_in_use "$kind")
    got="$(cat "$W/filters/$part"), next $(head -1 "$used")"
    [ ! -e "$used.new" ] || got="$got, new $(head -1 "$used.new")"
    [ ! -e "$used.before" ] || got="$got, before $(head -1 "$used.before")"
    last=${spec%>*}
    case "$spec$engine" in
      *">new"*) want="$last, next $last" ;;
      *">old"*) want="old, next old" ;;
      *">waitingpodman") want="old, next old, new $last" ;;
      *">waitingdocker") want="old, next $last, before old" ;;
      *">on-trial"*) want="$last, next $last, before old" ;;
      *) want="{, next {" ;;
    esac
    [ "$got" = "$want" ] || problem="$problem; $kind filter: '$got', not '$want'"
  done
  [ -z "$text" ] || grep -q -- "$text" "$log" || problem="$problem; the log doesn't say \"$text\""
  # The log calls working what was started in this run and does work, and nothing else.
  for part in "$p1" "$p2"; do
    got=$(grep -c "^$part: running and working$" "$log"); want=0
    if [ "$end" != nothing ] && [ -f "$W/parts/$part" ]; then
      read -r next id _ < "$W/parts/$part"; read -r kind < "$W/images/$id"; read -r used < "$W/filters/$part"
      case "$next $kind $used" in c0-*) ;; *" ok "*|*" late "*|*" chatty "*) case "$used" in "{"|old|fine) want=1 ;; esac ;; esac
    fi
    [ "$got" -eq "$want" ] || problem="$problem; $part is called working $got times, not $want"
  done
  # One of the two that was not updated is named beside the last line, and only that one.
  got="$(tail -7 "$log" | grep -c '^!! NGINX WAS NOT UPDATED: ')$(tail -7 "$log" | grep -c '^!! THE TUNNEL WAS NOT UPDATED: ')"
  case "$end" in no-nginx*) want=10 ;; no-tunnel*) want=01 ;; no-images*) want=11 ;; *) want=00 ;; esac
  [ "$got" = "$want" ] || problem="$problem; it isn't said clearly which of the two was not updated ($got, not $want)"
  # What does not work at all is said to be down, in the last line too.
  case "$label" in *"older image"*"either"*|*"image and filter fail as well"*|*"fails on the very first run"*) want=1 ;; *) want=0 ;; esac
  case "$label" in *"first run with a new filter"*) want=0 ;; esac   # (it works on the earlier filter)
  [ "$down" = "$want" ] || problem="$problem; the last line doesn't say rightly whether one of the two is down"
  # "=== ABORTED" belongs at the end of the log, not inside another message.
  [ "$(grep -c "ABORTED" "$log")" -eq "$([ "$end" = aborted ] && echo 1 || echo 0)" ] || problem="$problem; ABORTED is logged $(grep -c "ABORTED" "$log") times"
  # Whatever a container prints: it can't pass for a line of the job's own, act on the
  # terminal that shows the log, or fill it.
  [ "$(grep -c '^=== ' "$log")" -eq "$([ "$end" = nothing ] && echo 1 || echo 2)" ] || problem="$problem; more lines than the first and the last look like those"
  # What the check of the data has to say stands beside the closing line, and so does the
  # age of nginx's image, if the site now has that data and that image.
  case "$end:$data" in
    aborted*|nothing*|no-nginx*|no-images*) want= ;;
    *:download) want='^data: 1871-[0-9]*, checked again after the download$' ;;
    *:site) want='^data: 1871-[0-9]*, downloaded on [-0-9]* ([0-9]* days ago), which the site had already$' ;;
    *) want='^data: 1871-[0-9]*, downloaded on [-0-9]* ([0-9]* days ago), from the repository$' ;;
  esac
  if [ -z "$want" ]; then ! grep -qE '^(data: 1871|base image: )' "$log" || problem="$problem; it reports on data and an image that the site doesn't have"
  else
    tail -5 "$log" | grep -q "$want" || problem="$problem; the end of the log doesn't say which data was checked"
    tail -4 "$log" | grep -q '^base image: .* rebuilt 0 days ago' || problem="$problem; the end of the log doesn't say how old the base image is"
  fi
  # A run without new data says so three times: when it happens, at the end, and in the last line.
  got="$(grep -c '^!! no new data in this run: ' "$log")$(tail -5 "$log" | grep -c '^!! THE DATA WAS NOT UPDATED: ')$last_line"
  case "$data" in download|none) want=000 ;; *) want=111 ;; esac
  [ "$got" = "$want" ] || problem="$problem; whether there is new data isn't said clearly ($got, not $want)"
  ! grep -q "^pkill .*-U 60000" "$W/calls" || case "$label" in *"ID in use"*) problem="$problem; somebody else's programs were ended" ;; esac
  ! LC_ALL=C grep -q '[^[:print:][:blank:]]' "$log" || problem="$problem; control characters in the log"
  [ "$(wc -c < "$log")" -lt 20000 ] || problem="$problem; the log is $(wc -c < "$log") bytes long"
  [ -z "$(ls "$W/checks")" ] || problem="$problem; a container that checks the site is left behind"
  [ ! -s "$W/odd" ] || problem="$problem; unknown command: $(head -1 "$W/odd")"
  if [ -z "$problem" ]; then echo "  ok: $engine: $label"; return 0; fi
  echo "  FAIL: $engine: $label$problem"
  tail -25 "$log" | cut -c1-300 | LC_ALL=C tr -d '\000-\010\013-\037\177-\377' | sed 's/^/        | /'
  return 1
}

# nights ENGINE -- one server, night after night, while somebody else can push to its
# repository. What was refused once stays out, whatever is put on top of it; what is live
# stays live; and once the repository is clean again, all is as before.
nights() {
  local engine="$1" W="$T/w-nights-$1" HOME="$T/h-nights-$1" up="$T/w-nights-$1/up" co trust script a d e f
  co="$HOME/webswr/Trimor" trust="$HOME/.config/webswr/allowed_signers"
  export W HOME
  world "$W"; cp -Rp "$H" "$HOME"
  git clone -q "$T/up" "$up"; git -C "$co" remote set-url origin "file://$up"
  if [ "$engine" = podman ]; then script="$HOME/.local/bin/webswr-update.sh"; else script="$co/update.sh"; fi
  # night "WHAT HAPPENS" END-OF-THE-LOG COMMIT-BUILT CHECKOUT-AT LIVE-COMMIT
  night() {
    local log="$HOME/webswr/update.log" last problem=""
    echo "${TUNNEL:-ok}" > "$W/images/tunnel-new"; echo "${SITE:-ok}" > "$W/images/site-new"
    echo $(( $(cat "$W/clock") + 86400 )) > "$W/clock"
    PATH="$T/bin:$PATH" /bin/bash "$script" > "$W/out" 2>&1
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do   # (the log is written by a separate `tee`)
      last=$(tail -1 "$log"); case "$last" in "=== update run"*|"") sleep 0.1 ;; "=== "*) break ;; *) sleep 0.1 ;; esac
    done
    case "$last" in "=== "$2*) ;; *) problem="; the log ends with '$last', not '$2'" ;; esac
    [ "$(at_and_live 2>/dev/null)" = "$4 $5" ] || problem="$problem; the checkout and the live commit are at $(at_and_live 2>/dev/null), not $4 $5"
    problem="$problem$(no_trace)$(built_from "$3")"
    [ ! -s "$W/odd" ] || problem="$problem; unknown command: $(head -1 "$W/odd")"
    if [ -z "$problem" ]; then echo "  ok: $engine: night after night: $1"; else
      echo "  FAIL: $engine: night after night: $1$problem"; tail -25 "$log" | cut -c1-300 | sed 's/^/        | /'; fi
  }
  change() { echo "/* $1 */" >> "$up/css/a.css"; signed_commit "$up" key "$1"; git -C "$up" rev-parse refs/heads/main; }

  git -C "$co" update-ref -d refs/webswr/live   # a server on which this script is new
  a=$(change a)
  night "a signed commit goes live" "OK" "$a" "$a" "$a"
  hostile_files "$up"; git -C "$up" add -A; git -C "$up" commit -q -m b; hostile_names "$up"
  night "an unsigned one doesn't" "CODE NOT UPDATED (exit 4) *: a commit was refused;" "$a" "$a" "$a"
  signed_commit "$up" key c; hostile_names "$up"
  night "nor does it the next night, with a signed one on top" "CODE NOT UPDATED (exit 4) *: a commit was refused;" "$a" "$a" "$a"
  git -C "$up" update-ref -d refs/tags/HEAD   # (or git can't start a history anew)
  git -C "$up" checkout -q --orphan other; signed_commit "$up" key rewritten; git -C "$up" branch -q -M main
  night "nor in a new history, all signed" "CODE NOT UPDATED (exit 4) *: the history on GitHub was rewritten;" "$a" "$a" "$a"
  mv "$trust" "$trust.away"
  night "nor while there is no trust list" "CODE NOT UPDATED (exit 4) *: the list of trusted keys can't be used;" "$a" "$a" "$a"
  mv "$trust.away" "$trust"; mv "$up" "$up.away"
  night "nor while GitHub is offline" "CODE NOT UPDATED (exit 4) *: the new commits could not be downloaded;" "$a" "$a" "$a"
  mv "$up.away" "$up"; git -C "$up" reset -q --hard "$a"; d=$(change d)
  night "once it is removed, the next signed commit goes live" "OK" "$d" "$d" "$d"
  e=$(change e)
  SITE=mute night "a signed commit with which the site doesn't work is not noted as live" "NGINX NOT UPDATED (exit 6)" "$e" "$e" "$d"
  mv "$up" "$up.away"
  night "without GitHub, the run goes back to the one before it" "CODE NOT UPDATED (exit 4) *: the new commits could not be downloaded;" "$d" "$e" "$d"
  mv "$up.away" "$up"
  night "with GitHub, it is tried again" "OK" "$e" "$e" "$e"
  f=$(change f)
  TUNNEL=mute night "one that comes while the tunnel can't be updated is noted as live" "TUNNEL NOT UPDATED (exit 7)" "$f" "$f" "$f"
}

run_all() {
  local n=0 line engine
  while IFS='|' read -r label sn so tn to end site tunnel text sf tf; do
    [ -n "$label" ] || continue
    n=$((n + 1))
    for engine in podman docker; do
      case "$label$engine" in *"after a build by hand"*docker|*"is cut off"*docker|*"can't be kept"*docker|*"filters can't be put in place"*docker|*"can't be set apart"*docker|*"read the keys"*docker|*"ID in use"*docker) continue ;; esac
      ( scenario "$n" "$engine" "$label" "$sn" "$so" "$tn" "$to" "$end" "$site" "$tunnel" "$text" "$sf" "$tf" \
          > "$T/result-$engine-$(printf %02d "$n")" 2>&1 ) &
      running=$((running + 1))
      if [ "$running" -ge 6 ]; then wait; running=0; fi
    done
  done
  wait
}
running=2
for engine in podman docker; do nights "$engine" > "$T/result-$engine-nights" 2>&1 & done
run_all <<'TABLE'
both new images work|ok|ok|ok|ok|ok|site-new|tunnel-new|running and working
both need half a minute|late|ok|late|ok|ok|site-new|tunnel-new|
both work, and print a lot|chatty|ok|chatty|ok|ok|site-new|tunnel-new|running and working
very first run|ok|-|ok|-|ok|site-new|tunnel-new|deployed commit
the site doesn't start|nostart|ok|ok|ok|no-nginx|site-old|tunnel-new|NGINX NOT UPDATED (exit 6) .*: it did not work, and is back on the last image that worked; the tunnel is up to date ===
the site dies after a few seconds|dies|ok|ok|ok|no-nginx|site-old|tunnel-new|web.* is not running
the site keeps restarting|loops|ok|ok|ok|no-nginx|site-old|tunnel-new|web.* keeps restarting
the site runs but doesn't answer|mute|ok|ok|ok|no-nginx|site-old|tunnel-new|running but does not work: no answer
the site's check never ends|hangs|ok|ok|ok|no-nginx|site-old|tunnel-new|running but does not work: the check was cut off
the site forges the log|forges|ok|ok|ok|no-nginx|site-old|tunnel-new|running but does not work: .*=== OK 2026-01-01
the site's older image doesn't answer either|mute|mute|ok|ok|no-nginx|site-old|tunnel-new|on the earlier image either, so that is not the cause
the site fails on the very first run|mute|-|ok|-|no-nginx|site-new|tunnel-new|no earlier image to go back to
the site fails again after a build by hand|mute|ok|ok|ok|no-nginx|site-old|tunnel-new|running again on the last image that worked
the tunnel doesn't start|ok|ok|nostart|ok|no-tunnel|site-new|tunnel-old|TUNNEL NOT UPDATED (exit 7) .*: it did not work, and is back on the last image.* that worked; nginx is up to date
the tunnel dies after a few seconds|ok|ok|dies|ok|no-tunnel|site-new|tunnel-old|deployed commit
the tunnel keeps restarting|ok|ok|loops|ok|no-tunnel|site-new|tunnel-old|cloudflare.* keeps restarting
the tunnel never reaches Cloudflare|ok|ok|mute|ok|no-tunnel|site-new|tunnel-old|running again on the last image that worked
the tunnel's check never ends|ok|ok|hangs|ok|no-tunnel|site-new|tunnel-old|running but does not work: the check was cut off
the tunnel forges the log|ok|ok|forges|ok|no-tunnel|site-new|tunnel-old|^  . .*cloudflare.*: running and working$
the tunnel fails on the very first run|ok|-|mute|-|no-tunnel|site-new|tunnel-new|no earlier image to go back to
the tunnel's older image doesn't connect either|ok|ok|mute|mute|no-tunnel|site-new|tunnel-old|on the earlier image either, so that is not the cause
the site can't be checked|blind|ok|ok|ok|warning|site-new|tunnel-new|WARNING: web.*could not be checked
the tunnel can't be checked|ok|ok|blind|ok|warning|site-new|tunnel-new|WARNING: .*cloudflare.*could not be checked
the build fails|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|NGINX NOT UPDATED (exit 6) .*: its new image could not be built; the tunnel is up to date
the run is cut off while the new site is being checked|ok|ok|ok|ok|nothing|site-new|tunnel-old|
the data fetch is offline|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|DATA WAS NOT UPDATED: the market data could not be downloaded
the CAPE fetch is offline|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|DATA WAS NOT UPDATED: the CAPE data could not be downloaded
the data fetch leaves nothing behind|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|is missing or not a regular file
the data fetch brings a program along|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|holds something other than data
the data fetch brings false figures along|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|market-data.js holds other figures than it should
the data fetch leaves a linked folder|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|market-data.js is missing or not a regular file
the data fetch swaps a file while they are copied back|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|cape-data.js holds something other than data
the data fetch can't be copied in full|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|No space left
the data fetch's folder can't be handed over|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|DATA WAS NOT UPDATED: the download could not be set apart
the data fetch gets no process space of its own|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|setpriv could not be set apart
the data fetch finds its ID in use|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|the data download needs one to itself
the data fetch can't be set apart|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|could not be given a user ID and process space of its own
the data fetch could read the keys|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|refusing to run it
the data fetch is offline on the very first run|ok|-|ok|-|no-data:repository|site-new|tunnel-new|using the data in the repository
the data fetch is offline, and its site's data is false|ok|ok|ok|ok|no-data:repository|site-new|tunnel-new|can't be used: js/market-data.js holds other figures
the data fetch is offline, and its site's data is a program|ok|ok|ok|ok|no-data:repository|site-new|tunnel-new|can't be used: js/cape-data.js holds something other than data
the data fetch is offline, and its site's data is older|ok|ok|ok|ok|no-data:repository|site-new|tunnel-new|and the repository has it from
the data fetch can't be copied in full, and its site's data is false|ok|ok|ok|ok|no-data:repository|site-new|tunnel-new|No space left
the data fetch is offline, and its site's data is missing|ok|ok|ok|ok|no-data:repository|site-new|tunnel-new|using the data in the repository
the data fetch is offline, and the site can't be checked|blind|ok|ok|ok|no-data-warning:site|site-new|tunnel-new|WARNING: web.*could not be checked
the data fetch is offline, and the site doesn't answer|mute|ok|ok|ok|no-nginx:site|site-old|tunnel-new|running again on the last image that worked
the data fetch is offline, and the tunnel doesn't start|ok|ok|nostart|ok|no-tunnel:site|site-new|tunnel-old|TUNNEL NOT UPDATED (exit 7) .*: it did not work, and is back on the last image.* that worked; nginx is up to date
the data fetch is offline, and the build fails|ok|ok|ok|ok|no-nginx:site|site-old|tunnel-new|NGINX NOT UPDATED (exit 6) .*: its new image could not be built; the tunnel is up to date
the data fetch brings a program along, and new filters come|ok|ok|ok|ok|no-data:site|site-new|tunnel-new|holds something other than data|fine>new|fine>new
both new filters work|ok|ok|ok|ok|ok|site-new|tunnel-new|running and working|fine>new|fine>new
the site doesn't start with its new filter|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|web.* is running again on the last image and filter that worked|nostart>old|fine>new
the site doesn't answer with its new filter|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|running but does not work: no answer|mute>old
the site's new image fails, its new filter is fine|mute|ok|ok|ok|no-nginx|site-old|tunnel-new|one of the new ones does not work|fine>old
the site's older image and filter fail as well|ok|mute|ok|ok|no-nginx|site-old|tunnel-new|on the earlier image and filter either, so that is not the cause|mute>old
the site fails on the very first run with a new filter|ok|-|ok|-|no-nginx|site-new|tunnel-new|on the last filter that worked; the new one does not work|mute>old
the site fails with a filter left on trial|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|the last image and filter that worked|mute>old
the site fails with a new filter while another is on trial|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|the last image and filter that worked|mute>old
the site can't be checked with its new filter|blind|ok|ok|ok|warning|site-new|tunnel-new|WARNING: web.*could not be checked|fine>on-trial|fine>new
the tunnel doesn't start with its new filter|ok|ok|ok|ok|no-tunnel|site-new|tunnel-old|cloudflare.* is running again on the last image and filter that worked|fine>new|nostart>old
the tunnel never connects with its new filter|ok|ok|ok|ok|no-tunnel|site-new|tunnel-old|TUNNEL NOT UPDATED (exit 7) .*: it did not work, and is back on the last image.* that worked; nginx is up to date||mute>old
code: an unsigned commit|ok|ok|ok|ok|no-code|site-new|tunnel-new|CODE NOT UPDATED (exit 4) .*: a commit was refused; images and data are up to date
code: a stranger's commit|ok|ok|ok|ok|no-code|site-new|tunnel-new|is signed by a key that is not in
code: a commit with a signed one on top|ok|ok|ok|ok|no-code|site-new|tunnel-new|a commit was refused
code: rewritten history|ok|ok|ok|ok|no-code|site-new|tunnel-new|CODE NOT UPDATED .*: the history on GitHub was rewritten
code: GitHub is offline|ok|ok|ok|ok|no-code|site-new|tunnel-new|CODE NOT UPDATED .*: the new commits could not be downloaded
code: the branch is gone from GitHub|ok|ok|ok|ok|no-code|site-new|tunnel-new|was it renamed or deleted on GitHub
code: no trust list|ok|ok|ok|ok|no-code|site-new|tunnel-new|CODE NOT UPDATED .*: the list of trusted keys can't be used
code: an open trust list|ok|ok|ok|ok|no-code|site-new|tunnel-new|is writable by other users
code: a checkout that was cut off|ok|ok|ok|ok|no-code|site-new|tunnel-new|CODE NOT UPDATED .*: the checkout could not be brought up to date
code: an unsigned commit, and the data fetch is offline|ok|ok|ok|ok|no-both:site|site-new|tunnel-new|CODE AND DATA NOT UPDATED (exit 5) .*: a commit was refused; only the images
code: GitHub is offline, and the data fetch brings a program along|ok|ok|ok|ok|no-both:site|site-new|tunnel-new|holds something other than data
code: an unsigned commit, the data fetch is offline, and its site's data is false|ok|ok|ok|ok|no-both:repository|site-new|tunnel-new|using the data in the repository
code: an unsigned commit, and the site doesn't answer|mute|ok|ok|ok|no-nginx|site-old|tunnel-new|running again on the last image that worked
code: an unsigned commit, and the tunnel doesn't start|ok|ok|nostart|ok|no-tunnel|site-new|tunnel-old|cloudflare.* is running again on the last image that worked
code: an unsigned commit, and the build fails|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|NGINX NOT UPDATED (exit 6) .*: its new image could not be built; the tunnel is up to date
code: an unsigned commit, the data fetch is offline, and the site doesn't answer|mute|ok|ok|ok|no-nginx:site|site-old|tunnel-new|; the tunnel is up to date; no new code: a commit was refused; no new data ===
code: an unsigned commit, and the site can't be checked|blind|ok|ok|ok|no-code-warning|site-new|tunnel-new|WARNING: web.*could not be checked
code: an unsigned commit before anything was live|ok|-|ok|-|aborted:none|none|none|no commit from this checkout has been live yet
code: no trust list before anything was live|ok|-|ok|-|aborted:none|none|none|no commit from this checkout has been live yet
code: GitHub is offline before anything was live|ok|-|ok|-|aborted:none|none|none|no commit from this checkout has been live yet
the build fails while new filters wait|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|NGINX NOT UPDATED (exit 6) .*: its new image could not be built; the tunnel is up to date|fine>waiting|fine>new
the build never ends|ok|ok|ok|ok|no-nginx|site-old|tunnel-new|NGINX NOT UPDATED (exit 6) .*: its new image could not be built; the tunnel is up to date ===
the build fails on a server where nothing ran yet|ok|-|ok|-|no-nginx|none|tunnel-new|its new image could not be built
the new image of the tunnel can't be downloaded|ok|ok|ok|ok|no-tunnel|site-new|tunnel-old|TUNNEL NOT UPDATED (exit 7) .*: its new image could not be downloaded; nginx is up to date ===
the tunnel's download never ends|ok|ok|ok|ok|no-tunnel|site-new|tunnel-old|TUNNEL NOT UPDATED (exit 7) .*: its new image could not be downloaded; nginx is up to date ===
the new image of the tunnel can't be downloaded on a server where nothing ran yet|ok|-|ok|-|no-tunnel|site-new|none|its new image could not be downloaded
the build fails, and the new image of the tunnel can't be downloaded|ok|ok|ok|ok|no-images|site-old|tunnel-old|nginx: its new image could not be built; the tunnel: its new image could not be downloaded ===
the build never ends, and the tunnel's download never ends|ok|ok|ok|ok|no-images|site-old|tunnel-old|NGINX AND TUNNEL NOT UPDATED (exit 8)
the site doesn't answer, and the tunnel never reaches Cloudflare|mute|ok|mute|ok|no-images|site-old|tunnel-old|nginx: it did not work, and is back on the last image that worked; the tunnel: it did not work, and is back on the last image that worked ===
the site doesn't answer, and the new image of the tunnel can't be downloaded|mute|ok|ok|ok|no-images|site-old|tunnel-old|worked; the tunnel: its new image could not be downloaded ===
the build fails, and the tunnel keeps restarting|ok|ok|loops|ok|no-images|site-old|tunnel-old|nginx: its new image could not be built; the tunnel: it did not work, and
the site's older image doesn't answer either, and the tunnel can't be checked|mute|mute|blind|ok|no-nginx-warning|site-old|tunnel-new|the tunnel is up to date, with a WARNING
the site can't be checked, and the tunnel doesn't start|blind|ok|nostart|ok|no-tunnel-warning|site-new|tunnel-old|nginx is up to date, with a WARNING
the new images work, but can't be kept|ok|ok|ok|ok|no-images|site-new|tunnel-new|nginx: it works, but its new image could not be kept as the last good one; the tunnel: it works, but
the data fetch is offline, its site's data is false, and so is the repository's|ok|ok|ok|ok|no-nginx:unusable|site-old|tunnel-new|: there is no data to build its new image with; the tunnel is up to date; no new data ===
the data fetch is offline, and the new image of the tunnel can't be downloaded|ok|ok|ok|ok|no-tunnel:site|site-new|tunnel-old|downloaded; nginx is up to date; no new data ===
code: an unsigned commit, and the new image of the tunnel can't be downloaded|ok|ok|ok|ok|no-tunnel|site-new|tunnel-old|nginx is up to date; no new code: a commit was refused ===
code: GitHub is offline, the data fetch is offline, the build fails, and the new image of the tunnel can't be downloaded|ok|ok|ok|ok|no-images:site|site-old|tunnel-old|downloaded; no new code: the new commits could not be downloaded; no new data ===
the new image of the tunnel can't be downloaded while new filters wait|ok|ok|ok|ok|no-tunnel|site-new|tunnel-old||fine>new|fine>waiting
neither works with its new filter|ok|ok|ok|ok|no-images|site-old|tunnel-old|nginx: it did not work, and is back on the last image and filter that worked; the tunnel: it did not work, and|mute>old|nostart>old
the new filters can't be put in place|ok|ok|ok|ok|no-images|site-old|tunnel-old|nginx: its new system-call filter could not be put in place; the tunnel: its new system-call|fine>waiting|fine>waiting
TABLE
for engine in podman docker; do
  echo "  -- $([ "$engine" = podman ] && echo deploy/bin/webswr-update.sh || echo update.sh)"
  for f in "$T"/result-"$engine"-*; do
    sed "s/^  \(ok\|FAIL\): $engine: /  \1: /" "$f" 2>/dev/null
    if grep -q '^  FAIL: ' "$f" || ! grep -q '^  ok: ' "$f"; then fails=$((fails + 1)); fi
  done
done

[ "$fails" -eq 0 ] && echo "UPDATE RUNS: all checks passed" || echo "UPDATE RUNS: $fails FAILED"
[ "$fails" -eq 0 ]
