#!/usr/bin/env python3
"""What tools/set_apart.py promises about the nightly data download, tried for real, and
how update.sh uses it. (deploy/bin/webswr-update.sh checks its own way of doing so every
night, before it downloads anything.)

That takes root, or a podman that gives this account extra user IDs; otherwise only the
refusals can be tried, and the rest is reported as not tried. Nothing is downloaded.
"""
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

TOOL = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "tools", "set_apart.py")
ID = "60000"
SETPRIV = ("setpriv", "--reuid=" + ID, "--regid=" + ID, "--clear-groups", "--no-new-privs", "--bounding-set=-all",
           "--inh-caps=-all", "--pdeathsig=keep")  # as in both update scripts (deploy_parity.py compares them)
LIMIT = "/proc/sys/user/max_user_namespaces"
failed = 0


def check(good, label, detail=""):
    global failed
    failed += not good
    print("  %s: %s%s" % ("ok" if good else "FAIL", label, "" if good or not detail else " -- " + str(detail)))


def run(*command, root=()):
    return subprocess.run([*root, sys.executable, "-I", TOOL, *command], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)


def python(code, root, *args):
    return run(ID, *SETPRIV, sys.executable, "-I", "-c", code, *args, root=root)


for args in ((), (ID,), ("0", "echo", "ran"), ("nobody", "echo", "ran"), ("-1", "echo", "ran")):
    r = run(*args)
    check(r.returncode != 0 and "usage" in r.stderr and "ran" not in r.stdout, "refused: set_apart.py %s" % " ".join(args), r)
if not hasattr(os, "geteuid") or os.geteuid() != 0:
    r = run(ID, "echo", "ran")
    check(r.returncode != 0 and "ran" not in r.stdout and "could not be set apart" in r.stderr,
          "without the right to set it apart, the command isn't run at all", r)

if os.path.exists(LIMIT) and os.geteuid() == 0:
    root = ()
else:
    root = ("podman", "unshare")
    if not (os.path.exists(LIMIT) and shutil.which("podman") and shutil.which("setpriv") and
            subprocess.run([*root, *SETPRIV, "true"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0):
        root = None
if root is None:
    print("  --: this account can't hand out user IDs here (no root, no podman), so the rest can't be tried")
else:
    with open(LIMIT) as fh:
        before = fh.read()
    r = python("""
import ctypes, os
print(os.getuid(), os.getgid(), os.getgroups())
print(os.getpid(), os.getsid(0), [p for p in os.listdir("/proc") if p.isdigit()])
print([line.split()[1] for line in open("/proc/self/status") if line.startswith(("Cap", "NoNewPrivs"))])
libc = ctypes.CDLL(None, use_errno=True)
for flags in (0x10000000, 0x10000000 | 0x40000000, 0x40000000, 0x20000):
    print(libc.unshare(flags), end=" ")
try:
    open("%s", "w")
except OSError as e:
    print(type(e).__name__)
raise SystemExit(7)
""" % LIMIT, root)
    out = r.stdout.splitlines() + [""] * 4
    check(r.returncode == 7, "the command's own exit code comes through", r)
    check(out[0] == "%s %s [%s]" % (ID, ID, ID) or out[0] == "%s %s []" % (ID, ID), "it runs under the ID it was given", out[0])
    check(out[1] == "1 1 ['1']", "it sees no process but itself, and has no hold on the terminal", out[1])
    check(out[2] == str(["0" * 16] * 5 + ["1"]), "it has no privileges and can gain none", out[2])
    check(out[3] == "-1 -1 -1 -1 PermissionError", "it can't make a namespace, or lift the limit that stops it", out[3])
    with open(LIMIT) as fh:
        check(fh.read() == before, "everybody else's limit stays as it was")

    # What a hijacked download would do: leave something behind that changes its process
    # ID all the time, belongs to no session, and acts once the download has ended.
    with tempfile.TemporaryDirectory() as d:
        os.chmod(d, 0o777)
        leave = """
import os, sys, time
if os.fork() == 0:
    os.setsid()
    end = time.time() + 1.5
    while time.time() < end:
        if os.fork():
            os._exit(0)
    open(sys.argv[1], "w").close()
    os._exit(0)
time.sleep(0.2)
"""
        late = os.path.join(d, "late")
        r = python(leave, root, late)
        time.sleep(2.5)
        check(r.returncode == 0 and not os.path.exists(late), "nothing it started outlives it", r)
        # The same without the process space: proves that this would have been noticed.
        subprocess.run([*root, *SETPRIV, sys.executable, "-I", "-c", leave, late], stdin=subprocess.DEVNULL)
        time.sleep(2.5)
        check(os.path.exists(late), "(and without set_apart.py, it does)")
        subprocess.run([*root, "rm", "-f", late])

    # The lines of update.sh, which runs as root, in a script that gets ended half-way.
    with open(os.path.join(os.path.dirname(TOOL), os.pardir, "update.sh"), encoding="utf-8") as fh:
        text = fh.read()
    lines = [re.search(r"^%s.*?%s\n" % edges, text, re.M | re.S) for edges in
             ((r"apart\(\) \{", r"^\}"), (r"end_apart\(\) \{", r"\}"), (r"clear_download\(\) \{", r"^\}"), (r"trap clear_download", r"EXIT[^\n]*"))]
    check(all(lines), "update.sh's own lines for it are found")
    script = """
set -eEu; export SECRET=1; CHECKOUT=$1 FETCH_UID=%s FETCHDIR=$2; echo $$ > "$2.pid"
""" % ID + "".join(m.group(0) for m in lines if m) + """
if [ "$3" = env ]; then apart python3 -I -c 'import os; print(sorted(os.environ.items()))'; exit; fi
apart python3 -I -c 'if True:
    import os, time
    if os.fork() == 0: os.setsid()
    while True: open("%d" % os.getpid(), "a").write("."); time.sleep(0.1)'
"""
    for how in ("env", "TERM", "KILL"):
        with tempfile.TemporaryDirectory() as d:
            os.chmod(d, 0o755)
            work = os.path.join(d, "work")
            os.mkdir(work)
            os.chmod(work, 0o777)
            p = subprocess.Popen([*root, "bash", "-c", 'cd "$2"; . /dev/fd/3 3<<< "$0"', script, os.path.join(os.path.dirname(TOOL), os.pardir), work, how],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
            if how == "env":
                out = p.communicate(timeout=60)
                check(out[0] == "[('HOME', '%s/run'), ('LC_ALL', 'C.UTF-8'), ('PATH', '/usr/local/bin:/usr/bin:/bin')]\n" % work,
                      "update.sh's download gets none of that script's environment", out)
                continue
            sizes = lambda: [os.path.getsize(os.path.join(work, f)) for f in os.listdir(work)] if os.path.isdir(work) else None
            end = time.time() + 30
            while len(sizes()) < 2 and p.poll() is None and time.time() < end:
                time.sleep(0.1)
            both = len(sizes())
            with open(work + ".pid") as fh:
                os.kill(int(fh.read()), getattr(signal, "SIG" + how))
            p.wait(timeout=60)
            time.sleep(0.5)
            left = sizes()
            time.sleep(1)
            check(both == 2 and p.returncode != 0 and sizes() == left and (left is None or how == "KILL"),
                  "if update.sh is ended by SIG%s, so is its download%s" % (how, "" if how == "KILL" else ", and its folder is gone"), (both, p.returncode, left, sizes()))
            subprocess.run([*root, "rm", "-rf", work])

    # A download that never ends, with a limit of 2 seconds instead of 8 minutes.
    with open(TOOL, encoding="utf-8") as fh:
        text = fh.read()
    with open(os.path.join(os.path.dirname(TOOL), os.pardir, "deploy", "systemd", "webswr-update.service"), encoding="utf-8") as fh:
        whole = int(re.search(r"^TimeoutStartSec=(\d+)$", fh.read(), re.M).group(1))
    limit = re.search(r"^SECONDS = (\d+) \* 60$", text, re.M)
    check(limit and 2 * 60 * int(limit.group(1)) < whole - 600, "two downloads that never end leave 10 minutes of the job's time for the rest")
    with tempfile.TemporaryDirectory() as d:
        os.chmod(d, 0o777)
        quick, still = os.path.join(d, "quick.py"), os.path.join(d, "still")
        with open(quick, "w", encoding="utf-8") as fh:
            fh.write(text.replace(limit.group(0), "SECONDS = 2"))
        began = time.time()
        r = subprocess.run([*root, sys.executable, "-I", quick, ID, *SETPRIV, sys.executable, "-I", "-c", """
import os, signal, sys, time
for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGALRM):
    signal.signal(s, signal.SIG_IGN)
if os.fork() == 0:
    os.setsid()
while True:
    open(sys.argv[1], "a").write(".")
    time.sleep(0.05)
""", still], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
        took, size = time.time() - began, os.path.getsize(still)
        time.sleep(0.5)
        check(r.returncode == 124 and "took longer than 2 seconds" in r.stderr and took < 10 and size == os.path.getsize(still) > 0,
              "a download that never ends is ended, with all it started", (r, took, size))
        subprocess.run([*root, "rm", "-f", still])

    r = run(ID, *SETPRIV, "sh", "-c", "kill -TERM 1; echo going on; exec /no/such/command", root=root)
    check(r.returncode == 127 and r.stdout == "going on\n", "a command that fails is a failure", r)

print("SET APART: all checks passed" if not failed else "SET APART: %d FAILED" % failed)
sys.exit(1 if failed else 0)
