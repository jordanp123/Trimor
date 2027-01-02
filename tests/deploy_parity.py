#!/usr/bin/env python3
"""Keep the two deployments in lockstep.

The repo ships the same stack twice: Docker Compose (docker-compose.yaml +
update.sh) and rootless Podman (deploy/). They must stay equivalent -- a
hardening flag or UID that lands in one and not the other is exactly the class
of bug that shipped once already (the containers ran as 17001 while the deploy
script still chowned to 7001).

This asserts the equivalence mechanically: every security-relevant compose
directive has a matching quadlet directive, and both update scripts keep the
invariants that make a failed deploy safe. Pure stdlib -- no PyYAML, no ruby --
so it runs anywhere the rest of the suite does.

Deliberate, documented differences are listed in ACCEPTED_DIFFS below; anything
else is a failure.
"""
import ipaddress
import os
import re
import shlex
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
fails = []


def check(cond, msg):
    print(("  ok: " if cond else "  FAIL: ") + msg)
    if not cond:
        fails.append(msg)


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as fh:
        return fh.read()


# Differences that are intentional, so the test documents rather than flags them.
ACCEPTED_DIFFS = """
  - FETCH_UID is docker's. Podman's script runs the fetchers under one of the
    account's extra IDs instead (podman unshare + setpriv), a fixed number.
  - podman has no chown block: rootless maps UIDs through subuid, and image
    content arrives via COPY at build time.
  - the tunnel token is a podman secret rather than .env.
  - which image to go back to: podman marks the last one that worked with a
    "last-good" name, and puts the usual name back on it, because that name is
    what a restart of the server starts. Compose starts the same containers again,
    so it goes back to what was running; a second name would not survive docker's
    prune anyway.
  - podman reads the system-call filters from ~/.config/webswr, where install.sh
    leaves a new one waiting for the next update run; compose reads them from the
    webroot, so there they come with the (signed) checkout. Either way the run
    that puts one in force checks it, and can go back.
  - podman needs ReadOnlyTmpfs=false, or it adds writable folders from which
    programs can be run. Docker adds only /dev/shm (64 MB, noexec).
  - podman's outbound network leads to the internet only. Compose can't set such
    routes, so under docker that takes a rule in the host's firewall: see SECURITY.md.
  - podman also builds without capabilities; docker's builder has no such option.
  - podman adds UserNS=auto:size=N per container (a private, non-overlapping
    host UID range each). Compose has no per-service equivalent, so this is
    podman-only hardening rather than drift. It costs (containers x size)
    subuids for the deploy account -- see deploy/README.md.
"""


# ---------------------------------------------------------------- compose ---
def compose_service(text, name):
    """Return the YAML block for one service (indentation-scoped, no PyYAML)."""
    m = re.search(r"^  %s:\n" % re.escape(name), text, re.M)
    if not m:
        return ""
    rest = text[m.end():]
    end = re.search(r"^  \S", rest, re.M)
    return rest[: end.start()] if end else rest


def quadlet(path):
    """Parse a systemd unit into a list of (key, value); duplicates preserved."""
    out = []
    for line in read(*path).splitlines():
        line = line.strip()
        if not line or line[0] in "#;[":
            continue
        if "=" in line:
            k, v = line.split("=", 1)
            out.append((k.strip(), v.strip()))
    return out


def val(pairs, key):
    return [v for k, v in pairs if k == key]


# Without its comments, or a setting that was commented out would still be found.
compose = re.sub(r"(?m)^\s*#.*\n|[ \t]+#.*$", "", read("docker-compose.yaml"))
site_c = compose_service(compose, "website")
tun_c = compose_service(compose, "cloudflare_tunnel")
site_q = quadlet(("deploy", "quadlet", "webswr-website.container"))
tun_q = quadlet(("deploy", "quadlet", "webswr-cloudflared.container"))

print("== container hardening: docker-compose.yaml vs deploy/quadlet ==")
for label, cblock, qpairs, uid_default in (
    ("website", site_c, site_q, "17001"),
    ("tunnel", tun_c, tun_q, "17000"),
):
    check("read_only: true" in cblock and val(qpairs, "ReadOnly") == ["true"],
          "%s: read-only rootfs in both" % label)
    check("- ALL" in cblock and val(qpairs, "DropCapability") == ["ALL"],
          "%s: all capabilities dropped in both" % label)
    check("no-new-privileges" in cblock and val(qpairs, "NoNewPrivileges") == ["true"],
          "%s: no-new-privileges in both" % label)
    # Without these the engine's own, much wider filter applies, and nothing else
    # would show the difference.
    kind = "nginx" if label == "website" else "tunnel"
    check("- seccomp=deploy/seccomp/%s.json\n" % kind in cblock
          and val(qpairs, "SeccompProfile") == ["%%h/.config/webswr/seccomp-%s.json" % kind]
          and os.path.isfile(os.path.join(ROOT, "deploy", "seccomp", kind + ".json")),
          "%s: its own system-call filter in both (deploy/seccomp/%s.json)" % (label, kind))
    # Left to the image, a bad one could have its working folder made outside the
    # container (Podman before 5.7.1).
    check("\n    working_dir: /\n" in cblock and val(qpairs, "WorkingDir") == ["/"],
          "%s: its working folder is set in both, not left to the image" % label)
    # `podman auto-update` would swap an image without the nightly job's checks.
    check(not val(qpairs, "AutoUpdate") and "autoupdate" not in " ".join(val(qpairs, "Label")).lower(),
          "%s: only the nightly job changes its image" % label)
    check(val(qpairs, "ReadOnlyTmpfs") == ["false"],
          "%s: podman adds no writable folders of its own" % label)
    # compose carries the UID as a ${VAR:-default}; the quadlet as a literal
    # (install.sh writes the real value at install time from config.webswr).
    m = re.search(r"user:\s*\"?\$\{[A-Z_]+:-(\d+)\}", cblock)
    check(m and m.group(1) == uid_default and val(qpairs, "User") == [uid_default]
          and val(qpairs, "Group") == [uid_default],
          "%s: same default UID/GID in both (%s)" % (label, uid_default))
    args = " ".join(val(qpairs, "PodmanArgs"))
    mem = re.search(r"memory:\s*(\S+)", cblock)
    if mem:
        check(("--memory=" + mem.group(1).lower()) in args.lower(),
              "%s: memory limit %s in both" % (label, mem.group(1)))
    pids = re.search(r"pids:\s*(\d+)", cblock)
    if pids:
        check(("--pids-limit=" + pids.group(1)) in args,
              "%s: pids limit %s in both" % (label, pids.group(1)))
    cpus = re.search(r"cpus:\s*'?([\d.]+)'?", cblock)
    if cpus:
        check(("--cpus=" + cpus.group(1)) in args,
              "%s: cpu limit %s in both" % (label, cpus.group(1)))
    shares = re.search(r"cpu_shares:\s*(\d+)", cblock)
    if shares:
        check(("--cpu-shares=" + shares.group(1)) in args,
              "%s: cpu_shares %s in both" % (label, shares.group(1)))

# tmpfs: same mount points and the same options on each
ctmp = dict(
    (p.split(":", 1)[0].rstrip("/"), p.split(":", 1)[1])
    for p in re.findall(r"^\s*- (/\S+:\S+)$", site_c, re.M)
)
qtmp = dict(
    (t.split(":", 1)[0].rstrip("/"), t.split(":", 1)[1]) for t in val(site_q, "Tmpfs")
)
check(set(ctmp) == set(qtmp), "website: same tmpfs mount points (%s)" % ", ".join(sorted(ctmp)))
for mp, opts in ctmp.items():
    check(qtmp.get(mp) == opts, "website: tmpfs %s has identical options in both" % mp)

check("tmpfs:" not in tun_c and not val(tun_q, "Tmpfs"), "tunnel: neither gives it a writable folder")

# image + command for the tunnel (the site image is built from the Dockerfile)
img = re.search(r"image:\s*(\S+)", tun_c)
check(img and img.group(1) in val(tun_q, "Image")[0],
      "tunnel: same upstream image in both (%s)" % (img.group(1) if img else "?"))
cmd = re.search(r"command:\s*(.+)", tun_c)
check(cmd and val(tun_q, "Exec") == [cmd.group(1).strip()],
      "tunnel: same command in both (%s)" % (cmd.group(1).strip() if cmd else "?"))
# The status page: for the tunnel's own container only, and at the address where
# the nightly job asks whether the tunnel is connected.
page = re.search(r"--metrics (\S+) run$", cmd.group(1).strip()) if cmd else None
check(page and page.group(1).startswith("127.0.0.1:")
      and all("cloudflared tunnel --metrics %s ready\n" % page.group(1) in read(*f)
              for f in (("update.sh",), ("deploy", "bin", "webswr-update.sh"))),
      "tunnel: its status page is private, and is the one the nightly job asks")

print("\n== base image ==")
# A short name ("nginx/...") is looked up through the host's registry settings,
# and the nginxinc/ address was retired in October 2026: pulls from it still
# succeed but bring no more security updates.
bases = re.findall(r"^FROM\s+(\S+)", read("Dockerfile"), re.M)
check(bases and all(re.match(r"[a-z0-9-]+(\.[a-z0-9-]+)+/", b) for b in bases),
      "the Dockerfile names its registry in full (%s)" % ", ".join(bases))
check(not any("nginxinc/" in b for b in bases),
      "the Dockerfile does not use the retired nginxinc/ address")
# Nothing has to run while the image is built, so whatever a base image might
# bring along to run (ONBUILD) gets no network and, where possible, no privileges.
check(not re.search(r"^\s*RUN\b", read("Dockerfile"), re.M | re.I),
      "the Dockerfile runs nothing while it builds")
build_q = quadlet(("deploy", "quadlet", "webswr-website.build"))
check(re.search(r"^    build:\n(?:      .*\n)*?      network: none\n", site_c, re.M)
      and val(build_q, "Network") == ["none"]
      and re.search(r"^elif ! timeout [-\w ]+ podman build [^\n]*--network=none ", read("deploy", "bin", "webswr-update.sh"), re.M),
      "every build runs without a network")
check(val(build_q, "PodmanArgs") == ["--cap-drop=ALL"]
      and re.search(r"^elif ! timeout [-\w ]+ podman build [^\n]*--cap-drop=ALL ", read("deploy", "bin", "webswr-update.sh"), re.M),
      "podman builds without capabilities, in the nightly job and at start-up")
# The site's unit needs the build's, so without a condition every start of the site, a
# restart of the server or a roll-back to the last good image included, would build it
# again first: from Docker Hub's image of that moment, if it can be reached at all.
asked = val(build_q, "ExecCondition")
with tempfile.TemporaryDirectory() as fake:
    with open(os.path.join(fake, "podman"), "w") as fh:
        fh.write('#!/bin/sh\necho "$*" > "$0.asked"\nexit "$THERE"\n')
    os.chmod(fh.name, 0o755)
    builds = [subprocess.call(shlex.split(asked[0]), env={"PATH": fake + ":/usr/bin:/bin", "THERE": there}) == 0
              for there in ("0", "1")] if len(asked) == 1 else []
    about = open(fh.name + ".asked").read() if builds else ""
check(builds == [False, True] and about == "image exists %s\n" % val(build_q, "ImageTag")[0]
      and '\nIMAGE_TAG="%s"' % val(build_q, "ImageTag")[0] in read("deploy", "bin", "webswr-update.sh"),
      "a start of the site builds it only if there is no image yet")

print("\n== network topology ==")
back_q = quadlet(("deploy", "quadlet", "webswr-backend.network"))
out_q = quadlet(("deploy", "quadlet", "webswr-outbound.network"))
check("internal: true" in compose and val(back_q, "Internal") == ["true"],
      "backend network is internal in both")
check(val(out_q, "Internal") == [], "the tunnel's outbound network is not internal in either")
# The property that actually matters: nginx must have no route off the host.
check(re.search(r"networks:\n\s+- backend\n", site_c)
      and val(site_q, "Network") == ["webswr-backend.network"],
      "nginx joins ONLY the internal network in both (zero egress)")
check(sorted(val(tun_q, "Network")) == ["webswr-backend.network", "webswr-outbound.network"],
      "tunnel joins both networks in both")
# A hijacked tunnel must not get to the server itself or to the local network. So every
# private range has a route to an address that is in the network (or the container
# wouldn't start) and that no container can be given (or it would start to lead somewhere).
subnet, lease = (ipaddress.ip_network((val(out_q, k) or ["0.0.0.0/32"])[0]) for k in ("Subnet", "IPRange"))
routes = [re.fullmatch(r"--route=([\d./]+),([\d.]+)", a) for a in val(out_q, "PodmanArgs")]
closed = [ipaddress.ip_network(r.group(1)) for r in routes if r]
dead = {ipaddress.ip_address(r.group(2)) for r in routes if r}


def is_closed(address):
    return any(ipaddress.ip_address(address) in net for net in closed)


shut = ["169.254.1.1", "169.254.1.2", "10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1",
        "192.168.255.254", "100.64.0.1", "100.127.255.254"]
left = [a for a in shut if not is_closed(a)]
check(all(routes) and not left, "the outbound network has no way to the server or the local network%s" % (" (open: %s)" % left if left else ""))
check(not any(is_closed(a) for a in ("1.1.1.1", "198.41.192.7", "172.15.0.1", "172.32.0.1", "100.128.0.1", "192.169.0.1")),
      "...and the internet stays open")
check(len(dead) == 1 and all(d in subnet and d not in lease and d not in (subnet[0], subnet[1], subnet[-1]) for d in dead)
      and lease.subnet_of(subnet), "...because those routes end at an address that nobody has or can get")
check(val(out_q, "IPv6") == [], "...and there is no IPv6 to go round them")
# Podman leaves a network that exists as it is, whatever its file says.
check(val(out_q, "NetworkName") == ["webswr-outbound"], "...under a name that no earlier version used")

print("\n== deploy-script invariants: update.sh vs deploy/bin/webswr-update.sh ==")
d_sh = read("update.sh")
p_sh = read("deploy", "bin", "webswr-update.sh")
for label, needle in (
    ("aborts on any error (set -e)", r"set -eEu"),
    ("config parsed as data, never sourced", r"cfg\(\)\s*\{\s*sed -n"),
    ("logs a start banner", r"update run started"),
    ("logs ABORTED with the exit code", r"ABORTED \(exit"),
    ("records the deployed commit", r"deployed commit:"),
    ("logs an OK banner", r"=== OK "),
    ("has another closing line, and an exit code, for a run without new data", r'echo "=== DATA NOT UPDATED \(exit 3\) [^\n]*\n  exit 3\n'),
    ("has the same for a run without new code", r'echo "=== CODE NOT UPDATED \(exit 4\) [^\n]*\n  exit 4\n'),
    ("has the same for a run without either", r'echo "=== CODE AND DATA NOT UPDATED \(exit 5\) [^\n]*\n  exit 5\n'),
    ("has the same for a run that left nginx as it was", r'echo "=== NGINX NOT UPDATED \(exit 6\) [^\n]*\n  exit 6\n'),
    ("has the same for a run that left the tunnel as it was", r'echo "=== TUNNEL NOT UPDATED \(exit 7\) [^\n]*\n  exit 7\n'),
    ("has the same for a run that left both as they were", r'echo "=== NGINX AND TUNNEL NOT UPDATED \(exit 8\) [^\n]*\n  exit 8\n'),
    ("says so in the ABORTED line too", r"ABORTED \(exit [^\n]*\$\{NO_CODE:\+, and the code was not updated\}\$\{NO_DATA:\+, and the data was not updated\}"
                                        r"\$\{NO_SITE:\+, and nginx was not updated\}\$\{NO_TUNNEL:\+, and the tunnel was not updated\}"),
    ("refuses a hostile SUBPATH", r"SUBPATH must be a plain path segment"),
    ("fetches into a throwaway staging dir", r"mktemp -d"),
    ("refuses symlinked fetch output", r"is missing or not a regular file"),
    ("runs the fetchers under an ID and in a process space of their own, unable to gain privileges, with none of its environment",
     r'python3 -I "\$CODE/tools/set_apart\.py" "\$(\w+)" \\\n *setpriv --reuid="\$\1" --regid="\$\1" --clear-groups \\\n'
     r' *--no-new-privs --bounding-set=-all --inh-caps=-all --pdeathsig=keep \\\n'
     r' *env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="\$FETCHDIR/run" LC_ALL=C.UTF-8 "\$@"\n'),
):
    check(re.search(needle, d_sh) and re.search(needle, p_sh),
          "both scripts: %s" % label)

# However a run ends, its download ends with it. Podman's has an ID that nobody else
# uses; docker's may not, so there the kernel is asked to do it (set_apart_test.py tries it).
check('\nend_apart() { podman unshare pkill -KILL -U "$APART_ID" ||' in p_sh and "\ntrap 'clear_download; clear_code; names_back' EXIT" in p_sh
      and '\n  setpriv --pdeathsig=KILL python3 -I "$CODE/tools/set_apart.py" ' in d_sh and "\ntrap 'clear_download; clear_code' EXIT" in d_sh,
      "neither script leaves a download running behind")


def body(sh, name):
    """The lines of a function, without comments; one command to a line."""
    m = re.search(r"^%s\(\) \{\n(.*?)^\}\n" % name, sh, re.M | re.S)
    return [x for x in (line.strip() for line in (m.group(1) if m else "").splitlines()) if x and x[0] != "#"]


# Whatever goes wrong with the data, the run goes on. So the download is a function called
# from `||`, where bash ignores set -e: a command that isn't checked there could fail
# unnoticed, and the download might run without being set apart, or be published unchecked.
# The same goes for the functions that are called from `if`, so that a failure of nginx
# can't keep the tunnel from its turn: the one that finds data for the site, and podman's
# that puts a new filter in place.
UNCHECKED = r"local .*|WHY=\"[^\"$]*\"|echo .*|return 1|fi|else|done|for f in .*; do|if .*; then|take_data|rm -rf \"\$live\"( \|\| true)?"


def unchecked(steps):
    return [s for s in steps if not re.fullmatch(UNCHECKED + r"|.*&&|.*\|\| return [01](; (done|fi))?( +#.*)?", s)]


for label, sh in (("docker", d_sh), ("podman", p_sh)):
    steps = body(sh, "get_data") + body(sh, "take_data")
    loose = unchecked(steps)
    check(len(steps) > 20 and not loose and body(sh, "get_data")[-1] == "take_data",
          "%s: every step of the download is checked%s" % (label, " (not: %s)" % loose if loose else ""))
    steps = body(sh, "last_good_data") + (body(sh, "bring_in") if label == "podman" else [])
    loose = unchecked(steps)
    check(len(steps) >= (15 if label == "podman" else 10) and not loose,
          "%s: so is every step of what is done without new data%s%s" % (
              label, ", and with a new filter" if label == "podman" else "", " (not: %s)" % loose if loose else ""))

# Ordering invariants -- the failsafes that make a broken deploy survivable. Every
# step is matched at the start of a line and must be there exactly once, so
# neither a comment nor a second copy can satisfy (or hide) one.
#   - podman checks that the download is set apart before it downloads anything;
#   - fetch_data before fetch_cape: CAPE aligns to its year axis;
#   - the files are copied out of the download's reach, then checked to hold only data
#     and the figures they should, and then published from that copy;
#   - the filters in use are set aside before the new ones overwrite them (docker), or
#     each new one goes in just before its container is checked (podman);
#   - podman notes its last-good images before the pull and build take their names;
#   - a run without new data takes the site's from its last-good image, before the build;
#   - whatever goes wrong with nginx's image or the tunnel's is noted, and the run goes on:
#     every command for one of them stands behind an `if` or `||` (update_run_test.sh tries
#     what can go wrong);
#   - the site has to work before the commit it was built from is noted as live;
#   - the base image's age is read after the build has fetched it and before the
#     prune can delete it (tests/base_image_age_test.sh runs that check);
#   - nothing is pruned unless both containers have proved themselves on their new images;
#   - what the check of the data had to say and the age are reported beside the closing
#     line, where they can't scroll away.
COPY_BACK = ["    if [ ! -h \"$FETCHDIR/run/${f%/*}\" ] && [ -f \"$FETCHDIR/run/$f\" ]; then cp -P \"$FETCHDIR/run/$f\" \"$out/$f\" || return 1; fi\n",
             "  DATA_REPORT=\"$(python3 -I \"$CODE/tools/only_data.py\" \"$out\")\" || return 1\n",
             "  for f in $DATA_FILES; do cp \"$out/$f\" \"$BASE/$f\" || return 1; done\n",
             "get_data || NO_DATA=\"$WHY\"\ncd \"$BASE\"\nclear_download\n"]
REPORTS = ["  echo \"$DATA_REPORT\"\n", "  echo \"$BASE_REPORT\"\n"]
ORDER = {
    "docker": (d_sh, [
        "for f in deploy/seccomp/nginx.json deploy/seccomp/tunnel.json; do\n", "cp -r \"$CODE\"/* \"$BASE/\"\n",
        "    chown -R \"$FETCH_UID:$FETCH_UID\" \"$FETCHDIR/run\" &&\n",
        "  apart python3 fetch_data.py", "  apart python3 fetch_cape.py", *COPY_BACK,
        "SITE_GOOD=", "timeout -k 10 600 docker compose pull || NO_TUNNEL=",
        "if [ -n \"$NO_DATA\" ] && ! last_good_data docker \"$SITE_GOOD\"; then\n  NO_SITE=", "elif ! timeout -k 10 600 docker compose build --pull; then\n  NO_SITE=",
        "if [ -z \"$NO_SITE\" ]; then\n  if put_live docker website ", "    note_live\n  else NO_SITE=\"$WHY\"; fi\n",
        "if [ -z \"$NO_TUNNEL\" ]; then\n  put_live docker cloudflare_tunnel ",
        "BASE_REPORT=\"$(base_image_report docker ", "if [ -z \"$NO_SITE$NO_TUNNEL\" ]; then docker system prune -f -a; fi\n", *REPORTS]),
    "podman": (p_sh, [
        "  if [ \"$(apart id -u || true)\" != \"$APART_ID\" ]", "  for f in \"$SIGNERS\" ",
        "  apart python3 fetch_data.py", "  apart python3 fetch_cape.py", *COPY_BACK,
        "podman image exists \"$SITE_GOOD\" || podman tag \"$IMAGE_TAG\" ",
        "timeout -k 10 600 podman pull \"$TUNNEL_IMAGE\" || NO_TUNNEL=",
        "if [ -n \"$NO_DATA\" ] && ! last_good_data podman \"$SITE_GOOD\"; then\n  NO_SITE=", "elif ! timeout -k 10 600 podman build --pull ", "systemctl --user daemon-reload\n",
        "if [ -z \"$NO_SITE\" ]; then\n  if bring_in \"$SITE_FILTER\" && put_live podman \"$SITE_UNIT\" ", "    note_live\n  else NO_SITE=\"$WHY\"; fi\n",
        "if [ -z \"$NO_TUNNEL\" ]; then\n  if bring_in \"$TUNNEL_FILTER\" && put_live podman \"$TUNNEL_UNIT\" ",
        "BASE_REPORT=\"$(base_image_report podman ", "if [ -z \"$NO_SITE$NO_TUNNEL\" ]; then podman system prune -f -a; fi\n", *REPORTS]),
}
for label, (sh, steps) in ORDER.items():
    at = [sh.find("\n" + step) if sh.count("\n" + step) == 1 else -1 for step in steps]
    wrong = [step.strip() for step, where in zip(steps, at) if where < 0]
    check(not wrong and at == sorted(at), "%s: fetch, pull, build, site live, tunnel live, prune, report -- each once, in that order%s"
          % (label, " (missing or repeated: %s)" % wrong if wrong else ""))
    check(sh.find('\nprintf \'%s\' "$NOT_CHECKED"\ncase "$NOT_CHECKED$BASE_REPORT" in WARNING*) WARNED=", with a WARNING (line above)"') > at[-1] > 0
          and sh.count('$WARNED ==="\n') == 7,
          "%s: a warning is repeated in the closing line" % label)

# The signed-commit gate is ONE piece of code kept in two files: the copies
# must match byte for byte (tests/signed_deploy_test.sh runs that text against
# real signed and unsigned commits), and each script must verify before it
# touches the webroot, with no unverified `git pull` left anywhere. If the gate refuses,
# the run goes on with the commit that is live. So from there on nothing may come from the
# checkout by name: everything comes from $CODE, which is the checkout only after the gate
# has let the run through (update_run_test.sh tries hostile commits on that).
def gate(sh):
    m = re.search(r"^# >>> signed-commit gate.*?^# <<< signed-commit gate[^\n]*\n", sh, re.M | re.S)
    return m.group(0) if m else ""


check(gate(d_sh) and gate(d_sh) == gate(p_sh),
      "both scripts carry the signed-commit gate, byte-identical")
for label, sh in (("docker", d_sh), ("podman", p_sh)):
    check(not re.search(r"^[^#\n]*\bgit\b[^\n]*\bpull\b", sh, re.M),
          "%s: no unverified `git pull` remains" % label)
    steps = [s for s in body(sh, "get_code") if "$SIGNERS" in s]
    called = re.search(r'^if get_code; then\n  CODE="\$CHECKOUT"\n  COMMIT="[^\n]*\nelse\n  NO_CODE="\$WHY"\n  live_code\n  echo [^\n]*\nfi\n', sh, re.M)
    check(steps == ['check_signers "$SIGNERS" || return 1', 'sync_verified_checkout "$REPO_URL" "$CHECKOUT" "$SIGNERS" || rc=$?']
          and called and called.start() < sh.index("rm -rf css") and sh.count("get_code") == sh.count("# get_code") + 2,
          "%s: trust list checked, then the checkout verified, before the webroot is touched" % label)
    after = [line.strip() for line in sh[called.end():].splitlines() if "CHECKOUT" in line and line.strip()[0] != "#"] if called else ["?"]
    check(after == (['chown -R root:root "$CHECKOUT_DIR"'] if label == "docker" else []),
          "%s: after that, nothing is taken from the checkout itself%s" % (label, "" if called else " (?)"))

# Six more pieces of shared code: the code to deploy, the log file, the base-image age check, the copying
# back of the downloaded data, the part that puts an image live and goes back if it
# doesn't work, and the closing lines. (update_log_test.sh and base_image_age_test.sh run the first two by
# themselves; update_run_test.sh runs all of them as part of whole runs.)
def shared(sh, name):
    m = re.search(r"^# >>> %s.*?^# <<< %s[^\n]*\n" % (name, name), sh, re.M | re.S)
    return m.group(0) if m else ""


for name in ("the code to deploy", "log file", "base-image age check", "copying the data back", "going live", "closing lines"):
    check(shared(d_sh, name) and shared(d_sh, name) == shared(p_sh, name),
          "both scripts carry the \"%s\" block, byte-identical" % name)
check(all(re.search(r'^# <<< log file[^\n]*\n(#[^\n]*\n)*exec > >\(trap \'\' INT TERM; plain_text \| tee -a "\$LOG"\) 2>&1\n'
                    r'echo "=== update run started ', sh, re.M)
          for sh in (d_sh, p_sh)),
      "both scripts write to that log from the start line on, as plain text")

# Podman's containers read their filters from here. They have to be in place
# before a unit that names them, or a restart in between would fail. (That a filter in
# use isn't overwritten is in update_run_test.sh, which runs install.sh.)
inst = read("deploy", "install.sh")
copy = inst.find('  used="$CONF_DIR/seccomp-$f.json"\n')
check(0 < inst.find('CONF_DIR="${HOME}/.config/webswr"\n') < copy < inst.find('  render 0644 "$f" "$QUADLET_DIR"'),
      "install.sh puts the filters in ~/.config/webswr, before the units that need them")

# On the docker side the filters are read from the webroot, which was just handed
# to the site container's user as a whole: root has to take these files back.
handed, back = d_sh.find('\nchown -R "$APP_UID:$APP_UID" ./*'), re.search(r"^chown -R root:root [^#\n]*\bdeploy\b", d_sh, re.M)
check(back and 0 < handed < back.start() < d_sh.index("\n  if put_live docker website "),
      "docker: only root can write to the filters in the webroot")
check(back and re.search(r"\blogs\b", back.group(0) + d_sh[back.end():d_sh.index("\n", back.end())].split("#")[0]),
      "docker: the logs go back to root as well")

# try.sh starts a second copy of each container by hand to try the filters. That
# proves something only if the copies are set up like the real ones.
trial = read("deploy", "seccomp", "try.sh").replace("\\\n", " ").replace("\n", " \n")
for label, qpairs, kind in (("website", site_q, "nginx"), ("tunnel", tun_q, "tunnel")):
    run = re.search(r'^copy --name [^\n]*seccomp=\$HERE/%s\.json[^\n]*' % kind, trial, re.M)
    run = run.group(0) if run else ""
    want = ["--user %s:%s " % (val(qpairs, "User")[0], val(qpairs, "Group")[0])]
    want += ["--network %s " % n.replace(".network", "") for n in val(qpairs, "Network")]
    want += ["--tmpfs %s " % t for t in val(qpairs, "Tmpfs")]
    want += ["--secret %s " % s for s in val(qpairs, "Secret")]
    want += [a + " " for a in val(qpairs, "PodmanArgs")[0].split()]
    want += [" %s " % c for c in val(qpairs, "Exec")]
    gone = [w.strip() for w in want if w not in run]
    check(run and not gone and run.count("--tmpfs") == len(val(qpairs, "Tmpfs")) and '"${SAFE[@]}"' in run,
          "%s: try.sh starts its copy like the real one%s" % (label, " (missing: %s)" % gone if gone else ""))
check("\nSAFE=(--workdir=/ --read-only --read-only-tmpfs=false --cap-drop=ALL --security-opt=no-new-privileges) \n" in trial,
      "try.sh's copies are as restricted as the real containers")
# It borrows the nightly job's check of the site, by cutting it out of that script, and
# the function that turns a container's messages into plain text. Do the cutting here
# too, and compare the limits that go with it.
cut = re.search(r"^eval .*$", read("deploy", "seccomp", "try.sh"), re.M)
borrowed = subprocess.run(["bash", "-c", 'HERE="$1"; %s; declare -f site_answers; printf "a\\033[2Jb\\n" | plain_text' % (cut.group(0) if cut else "false"),
                           "-", os.path.join(ROOT, "deploy", "seccomp")], stdout=subprocess.PIPE).stdout.decode()
limits = [re.findall(r"^CHECK_LIMITS=\((.*?)\)", sh, re.M) for sh in (read("deploy", "seccomp", "try.sh"), p_sh)]
check(' run --rm --name "$name" --network ' in borrowed and len(limits[1]) == 1
      and [x.replace("$HERE/tunnel.json", "$TUNNEL_FILTER") for x in limits[0]] == limits[1],
      "try.sh asks for the site the way the nightly job does")
check(borrowed.endswith("\na[2Jb\n") and trial.count("podman logs") == 1 and "\nlogs() { podman logs \"$@\" 2>&1 | plain_text; } \n" in trial,
      "try.sh shows a container's messages as plain text")

# The webroot is rebuilt from the same list, and the same fetch outputs return.
d_rm = re.search(r"rm -rf (css [^\n]+)", d_sh).group(1)
p_rm = re.search(r"rm -rf (css [^\n]+)", p_sh).group(1)
check(d_rm == p_rm, "both scripts wipe the same webroot paths (%s)" % d_rm)
d_out, p_out = (re.findall(r'^DATA_FILES="([^"]+)"', sh, re.M) for sh in (d_sh, p_sh))
check(d_out == p_out and len(d_out) == 1, "both scripts copy back the same fetch outputs%s" % (" (%s)" % d_out[0] if d_out else ""))
# Podman's job runs under systemd, which would end all of it if the kernel had to end a
# download for lack of memory.
unit = quadlet(("deploy", "systemd", "webswr-update.service"))
check(val(unit, "OOMPolicy") == ["continue"], "a download that uses up the memory doesn't end the whole job")
# It would also end the job if that took too long, and then nginx or the tunnel might not
# have had its turn. So whatever can hang has a limit, and all of them together must fit:
# GitHub, the two downloads of data, the two images, and each container's checks, on the
# new image and on the one before it.
waits = [re.findall(r"\btimeout -k (\d+) (\d+) (?:git|%s (?:compose )?(?:pull|build))\b" % engine, sh) for engine, sh in (("podman", p_sh), ("docker", d_sh))]
look = re.search(r"^works\(\) \{\n.*?^  for try in ([\d ]+); do\n    sleep (\d+)\n", p_sh, re.M | re.S)
probes = re.findall(r"\btimeout -s KILL (\d+) ", p_sh)
fetch = re.search(r"^SECONDS = (\d+) \* 60$", read("tools", "set_apart.py"), re.M)
longest = (sum(int(a) + int(b) for a, b in waits[0]) + 2 * 60 * int(fetch.group(1))
           + 2 * 2 * len(look.group(1).split()) * (int(look.group(2)) + max(map(int, probes)))) if look and probes and fetch else 0
check(len(waits[0]) == 3 and len(waits[1]) == 4 and len(probes) == 2 and longest > 3000 and int(val(unit, "TimeoutStartSec")[0]) >= longest + 1200,
      "everything that can hang has a limit, and if all of it does, the job still has time for the rest (%d of %s seconds)" % (longest, val(unit, "TimeoutStartSec")[0]))

print("\n== config surface ==")
example = read("config.webswr.example")
keys = set(re.findall(r"^([A-Z_]+)=", example, re.M))
consumers = d_sh + p_sh + read("deploy", "install.sh")
# FETCH_UID is docker-only by design (see ACCEPTED_DIFFS).
for k in sorted(keys):
    check(k in consumers, "config.webswr key %s is read by at least one script" % k)
check("FETCH_UID" in d_sh and "FETCH_UID" not in p_sh,
      "FETCH_UID is docker-only, as documented")

print("\nAccepted differences (by design):" + ACCEPTED_DIFFS)
print("DEPLOY PARITY: %s" % ("all checks passed" if not fails else "%d FAILED" % len(fails)))
sys.exit(1 if fails else 0)
