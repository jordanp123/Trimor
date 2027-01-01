#!/usr/bin/env bash
# Try the system-call filters in this folder, and the tunnel's network, on this host
# before they go live.
#
#   ~/webswr/Trimor/deploy/seccomp/try.sh
#
# Run it as the account the site runs under (rootless Podman, already deployed).
# It starts a second copy of both containers with these filters, checks that the
# copies work and that the filters really refuse things, and removes the copies.
# That takes about a minute. The live containers are not touched. A tunnel may
# have several connectors, so for part of that minute the copy takes some of the
# visitors; it shows them the same live site.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SITE_IMAGE="localhost/webswr-website:latest"
TUNNEL_IMAGE="docker.io/cloudflare/cloudflared:latest"
SUBPATH="$(sed -n 's/^SUBPATH=//p' "$HERE/../../../config.webswr" 2>/dev/null | tail -1 | tr -d '\r')"
SUBPATH="${SUBPATH:-webswr}"
# The same settings as the real containers (tests/deploy_parity.py compares them),
# except for the private range of user IDs: the account may not have room for two
# more of those.
SAFE=(--workdir=/ --read-only --read-only-tmpfs=false --cap-drop=ALL --security-opt=no-new-privileges)
# The nightly job's own check of the site, word for word, so that what passes here
# passes there. It fetches the site from a container that has the tunnel's filter.
# With it comes plain_text, which keeps a container's messages from acting on the
# terminal.
eval "$(sed -n -e '/^plain_text() {$/,/^}$/p' -e '/^site_answers() {$/,/^}$/p' "$HERE/../bin/webswr-update.sh")"
CHECK_LIMITS=(--read-only-tmpfs=false --security-opt "seccomp=$HERE/tunnel.json")

fails=0
ok()  { echo "  ok: $1"; }
bad() { echo "  FAIL: $1" | plain_text; fails=$((fails + 1)); }
logs() { podman logs "$@" 2>&1 | plain_text; }
remove() { podman rm -f -t 10 webswr-try-site webswr-try-tunnel >/dev/null 2>&1; }
running() { [ "$(podman inspect -f '{{.State.Status}}' "$1" 2>/dev/null)" = running ]; }
# The copies log to a file: reading the system journal can take extra rights.
copy() { podman run -d --log-driver=k8s-file "$@" >/dev/null; }
# A throwaway container for one command: `plain` has Podman's own filter, for the
# comparisons and to fetch the site, and `limited` has nginx's new one.
throwaway() { podman run --rm --network webswr-backend "${SAFE[@]}" --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16M "$@"; }
plain() { throwaway --entrypoint "$1" "$SITE_IMAGE" "${@:2}"; }
limited() { throwaway --security-opt "seccomp=$HERE/nginx.json" --entrypoint "$1" "$SITE_IMAGE" "${@:2}"; }

# leads_to NETWORK ADDRESS PORT -- can a container on NETWORK open that connection?
leads_to() { podman run --rm --network "$1" "${SAFE[@]}" --entrypoint nc "$SITE_IMAGE" -z -w 5 "$2" "$3" 2>/dev/null; }

[ "$(id -u)" != 0 ] || { echo "Run this as the account the site runs under, not as root." >&2; exit 2; }
for need in "image exists $SITE_IMAGE" "image exists $TUNNEL_IMAGE" "secret inspect webswr-tunnel-token"; do
  # shellcheck disable=SC2086  # deliberate: the words are separate arguments
  podman $need >/dev/null 2>&1 || { echo "Not found: ${need##* }. Is the site deployed under this account?" >&2; exit 2; }
done
podman network exists webswr-outbound || { echo "Not found: the network webswr-outbound. Run deploy/install.sh, then: systemctl --user start webswr-outbound-network.service" >&2; exit 2; }
remove
trap remove EXIT

echo "== nginx, with $HERE/nginx.json"
copy --name webswr-try-site "${SAFE[@]}" --security-opt "seccomp=$HERE/nginx.json" \
  --network webswr-backend --user 17001:17001 --memory=256m --pids-limit=512 --cpus=1 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256M \
  --tmpfs /run:rw,noexec,nosuid,nodev,size=64M \
  --tmpfs /var/cache/nginx:rw,noexec,nosuid,nodev,size=256M \
  "$SITE_IMAGE"
sleep 3
address="$(podman inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' webswr-try-site 2>/dev/null)"
if ! running webswr-try-site || [ -z "$address" ]; then
  bad "nginx doesn't start; its last messages:"
  logs --tail 15 webswr-try-site | sed 's/^/        /'
else
  if said="$(site_answers podman webswr-try-site 2>&1)"; then ok "it starts, and the nightly job's check gets an answer"
  else bad "it starts, but the nightly job's check fails: $said"; fi
  # Every file of the site, as it is and compressed.
  files="$(podman exec webswr-try-site find "/usr/share/nginx/html/$SUBPATH" -type f | sed 's|^/usr/share/nginx/html||')"
  # shellcheck disable=SC2086  # deliberate: one argument per file
  lost="$(plain sh -c 'for f in "$@"; do for how in identity gzip; do
      wget -q -T 5 -O /dev/null --header "Accept-Encoding: $how" "$0$f" 2>/dev/null || echo "$f ($how)"
    done; done' "http://$address:8080" $files)"
  if [ -n "$files" ] && [ -z "$lost" ]; then ok "it serves all $(echo "$files" | wc -l | tr -d ' ') files, also compressed"
  else bad "it doesn't serve every file: ${lost:-none found}"; fi
  # Each "refused" counts only if the same command does work under Podman's filter.
  if ! plain unshare -U true 2>/dev/null; then echo "  --: this host already refuses namespaces in containers, so that can't be compared"
  elif podman exec webswr-try-site unshare -U true 2>/dev/null; then bad "it can still make a namespace of its own"
  else ok "it can't make a namespace of its own (Podman's own filter allows that)"; fi
  if ! plain nc -z -w 3 "$address" 8080; then bad "the test for outgoing connections doesn't work here"
  elif podman exec webswr-try-site nc -z -w 3 "$address" 8080 2>/dev/null; then bad "it can still open connections"
  else ok "it can't open connections, not even to itself"; fi
  # nginx can turn its search patterns into code while it runs. The site doesn't use
  # that, but it needs memory that is writable and runnable at once, so it shows
  # whether there is any to be had.
  code='nginx -g "daemon off; pcre_jit on;" >/dev/null 2>&1 & sleep 2
    case "$(cat /proc/$!/maps)" in *" rwxp "*) echo yes ;; *nginx*) echo no ;; *) echo "nginx stopped" ;; esac'
  before="$(plain sh -c "$code" 2>&1)"; after="$(limited sh -c "$code" 2>&1)"
  if [ "$before" != yes ]; then echo "  --: can't tell here whether memory can be writable and runnable at once ($before)" | plain_text
  elif [ "$after" = no ]; then ok "no memory is writable and runnable at once (Podman's own filter allows that)"
  else bad "memory can still be writable and runnable at once ($after)"; fi
  # /dev/null knows no such command. What matters is who says so: device or filter.
  before="$(plain blockdev --getbsz /dev/null 2>&1)"; after="$(podman exec webswr-try-site blockdev --getbsz /dev/null 2>&1)"
  case "$before//$after" in
    *"not implemented"*//*) echo "  --: this host already refuses unusual device commands, so that can't be compared" ;;
    *//*"not implemented"*) ok "it can't send unusual commands to devices (Podman's own filter allows that)" ;;
    *) bad "it can still send unusual commands to devices ($after)" ;;
  esac
fi

echo "== the tunnel's network"
if leads_to webswr-outbound 1.1.1.1 443; then ok "it leads to the internet"; else bad "it doesn't lead to the internet"; fi
# Podman shows this server to its containers under that address. Its SSH is as good a
# door to knock on as any; whether it is there shows on Podman's default network.
if ! leads_to podman 169.254.1.2 22; then echo "  --: this server answers no container on port 22, so whether it is out of reach can't be seen"
elif leads_to webswr-outbound 169.254.1.2 22; then bad "it still leads to this server"
else ok "it doesn't lead to this server (Podman's default network does)"; fi

echo "== cloudflared, with $HERE/tunnel.json"
copy --name webswr-try-tunnel "${SAFE[@]}" --security-opt "seccomp=$HERE/tunnel.json" \
  --network webswr-backend --network webswr-outbound --user 17000:17000 \
  --memory=256m --pids-limit=4096 --cpu-shares=768 \
  --secret webswr-tunnel-token,type=env,target=TUNNEL_TOKEN \
  "$TUNNEL_IMAGE" tunnel --metrics 127.0.0.1:20241 run
connected=no
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  sleep 5
  running webswr-try-tunnel || break
  if podman exec webswr-try-tunnel cloudflared tunnel --metrics 127.0.0.1:20241 ready >/dev/null 2>&1; then connected=yes; break; fi
done
# If the filter were in the way of UDP, cloudflared would quietly use the slower
# HTTP/2 instead. That must not pass for success, so compare with the live one.
protocols() { logs "$1" | sed -n 's/.*Registered tunnel connection.*protocol=\([a-z0-9]*\).*/\1/p' | sort -u | tr '\n' ' '; }
if [ "$connected" = no ]; then
  bad "cloudflared doesn't connect; its last messages:"
  logs --tail 15 webswr-try-tunnel | sed 's/^/        /'
else
  sleep 10   # all four connections, and a moment to fall over
  mine="$(protocols webswr-try-tunnel)"
  live_id="$(podman ps -q --filter label=PODMAN_SYSTEMD_UNIT=webswr-cloudflared.service | head -1)" live=""
  [ -z "$live_id" ] || live="$(protocols "$live_id")"
  if ! running webswr-try-tunnel; then bad "cloudflared connected, then stopped"
  elif [ -z "$mine" ]; then bad "cloudflared says it is connected, but its log doesn't show how"
  elif [ -n "$live" ] && [ "$mine" != "$live" ]; then bad "it connects over ${mine% }, while the live tunnel uses ${live% }"
  else ok "it connects to Cloudflare (over ${mine% }$([ -n "$live" ] && echo ", like the live one"))"; fi
fi

# What the filters refused that a program did ask for, and errors that the live tunnel
# doesn't report (times and numbers left out). Harmless if all is ok above.
for name in webswr-try-site webswr-try-tunnel; do
  logs "$name" | grep -i 'not implemented' | sort -u | head -5 | sed "s/^/  note, from $name: /"
done
errors() { logs "$1" | sed -nE 's/^[^ ]+ (ERR|FTL) //p' | sed -E 's/[0-9a-f-]{8,}|[0-9]+/#/g' | sort -u; }
if [ -n "${live:-}" ]; then   # its log can be read
  comm -23 <(errors webswr-try-tunnel) <(errors "$live_id") | head -5 | sed 's/^/  note, only in the copy of the tunnel: /'
fi

echo
if [ "$fails" -eq 0 ]; then echo "Both programs work with these filters and networks. To use them, run deploy/install.sh; the next nightly run puts them in force."
else echo "$fails FAILED. Nothing was changed; the live containers keep their current filter."; fi
[ "$fails" -eq 0 ]
