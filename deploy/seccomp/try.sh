#!/usr/bin/env bash
# Try the system-call filters in this folder on this host before they go live.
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
# The same settings as the real containers (tests/deploy_parity.py compares them),
# except for the private range of user IDs: the account may not have room for two
# more of those.
SAFE=(--read-only --read-only-tmpfs=false --cap-drop=ALL --security-opt=no-new-privileges)

fails=0
ok()  { echo "  ok: $1"; }
bad() { echo "  FAIL: $1"; fails=$((fails + 1)); }
remove() { podman rm -f -t 10 webswr-try-site webswr-try-tunnel >/dev/null 2>&1; }
running() { [ "$(podman inspect -f '{{.State.Status}}' "$1" 2>/dev/null)" = running ]; }
# The copies log to a file: reading the system journal can take extra rights.
copy() { podman run -d --log-driver=k8s-file "$@" >/dev/null; }
# A container with Podman's own filter, for the comparisons and to fetch the site.
plain() { podman run --rm --network webswr-backend "${SAFE[@]}" --entrypoint "$1" "$SITE_IMAGE" "${@:2}"; }

[ "$(id -u)" != 0 ] || { echo "Run this as the account the site runs under, not as root." >&2; exit 2; }
for need in "image exists $SITE_IMAGE" "image exists $TUNNEL_IMAGE" "secret inspect webswr-tunnel-token"; do
  # shellcheck disable=SC2086  # deliberate: the words are separate arguments
  podman $need >/dev/null 2>&1 || { echo "Not found: ${need##* }. Is the site deployed under this account?" >&2; exit 2; }
done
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
  podman logs --tail 15 webswr-try-site 2>&1 | sed 's/^/        /'
else
  if plain wget -q -T 5 -O /dev/null "http://$address:8080/${SUBPATH:-webswr}/"; then ok "it starts, and the site answers"
  else bad "it starts, but the site doesn't answer"; fi
  # Each "refused" counts only if the same command does work under Podman's filter.
  if ! plain unshare -U true 2>/dev/null; then echo "  --: this host already refuses namespaces in containers, so that can't be compared"
  elif podman exec webswr-try-site unshare -U true 2>/dev/null; then bad "it can still make a namespace of its own"
  else ok "it can't make a namespace of its own (Podman's own filter allows that)"; fi
  if ! plain nc -z -w 3 "$address" 8080; then bad "the test for outgoing connections doesn't work here"
  elif podman exec webswr-try-site nc -z -w 3 "$address" 8080 2>/dev/null; then bad "it can still open connections"
  else ok "it can't open connections, not even to itself"; fi
fi

echo "== cloudflared, with $HERE/tunnel.json"
copy --name webswr-try-tunnel "${SAFE[@]}" --security-opt "seccomp=$HERE/tunnel.json" \
  --network webswr-backend --network webswr-egress --user 17000:17000 \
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
protocols() { podman logs "$1" 2>&1 | sed -n 's/.*Registered tunnel connection.*protocol=\([a-z0-9]*\).*/\1/p' | sort -u | tr '\n' ' '; }
if [ "$connected" = no ]; then
  bad "cloudflared doesn't connect; its last messages:"
  podman logs --tail 15 webswr-try-tunnel 2>&1 | sed 's/^/        /'
else
  sleep 10   # all four connections, and a moment to fall over
  mine="$(protocols webswr-try-tunnel)"
  live="$(podman ps -q --filter label=PODMAN_SYSTEMD_UNIT=webswr-cloudflared.service | head -1)"
  [ -z "$live" ] || live="$(protocols "$live")"
  if ! running webswr-try-tunnel; then bad "cloudflared connected, then stopped"
  elif [ -z "$mine" ]; then bad "cloudflared says it is connected, but its log doesn't show how"
  elif [ -n "$live" ] && [ "$mine" != "$live" ]; then bad "it connects over ${mine% }, while the live tunnel uses ${live% }"
  else ok "it connects to Cloudflare (over ${mine% }$([ -n "$live" ] && echo ", like the live one"))"; fi
fi

# What the filters refused that a program did ask for. Harmless if all is ok above.
for name in webswr-try-site webswr-try-tunnel; do
  podman logs "$name" 2>&1 | grep -i 'not implemented' | sort -u | head -5 | sed "s/^/  note, from $name: /"
done

echo
if [ "$fails" -eq 0 ]; then echo "Both programs work with these filters. To use them: deploy/install.sh, then restart both containers."
else echo "$fails FAILED. Nothing was changed; the live containers keep their current filter."; fi
[ "$fails" -eq 0 ]
