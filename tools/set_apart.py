#!/usr/bin/env python3
"""set_apart.py ID COMMAND... -- run COMMAND in a process space of its own.

For the nightly data download, the one part of that job that reads what strangers wrote.
Needs root, or what `podman unshare` makes of an ordinary account. COMMAND is setpriv,
which gives up every privilege before it starts the download. It gets

- process IDs of its own. It sees no other process, and when it ends, the kernel ends
  everything it started. (Looking for leftovers by user ID can miss one that keeps
  replacing itself.)
- user IDs of its own, with a limit of 0 on making more such spaces. Inside one,
  anybody is root and gets at parts of the kernel that are closed otherwise. Many
  kernel flaws can only be used that way.
- a few minutes. A download that never ends would keep the nightly job from updating
  nginx and the tunnel until systemd ends the whole job.

If any of this fails, COMMAND isn't run. The exit code is COMMAND's own.
"""
import ctypes
import os
import signal
import sys
import time

NEWNS, NEWUSER, NEWPID = 0x20000, 0x10000000, 0x20000000  # <linux/sched.h>
NOSUID_NODEV_NOEXEC, REC, PRIVATE = 2 | 4 | 8, 0x4000, 0x40000  # <linux/mount.h>
PDEATHSIG = 1  # <linux/prctl.h>
LIMIT = "/proc/sys/user/max_user_namespaces"
# For each of the two download scripts. With every source slow to answer, one needs about 4.
SECONDS = 8 * 60


def kernel(name, *args):
    libc = ctypes.CDLL(None, use_errno=True)  # Python has unshare() only since 3.12
    if getattr(libc, name)(*args) != 0:
        code = ctypes.get_errno()
        raise OSError(code, "%s: %s" % (name, os.strerror(code)))


def write(path, text):
    fd = os.open(path, os.O_WRONLY)
    try:
        os.write(fd, text.encode())  # at once: the kernel takes a list of IDs only whole
    finally:
        os.close(fd)


def spaces_allowed():
    """Can this computer make spaces with their own user IDs, or is that switched off?"""
    try:
        with open(LIMIT) as fh:
            return int(fh.read()) > 0
    except FileNotFoundError:
        return False


def start(work):
    """Run work() in a new process."""
    pid = os.fork()
    if pid == 0:
        try:
            work()
        except BaseException as e:
            print("FATAL: %s could not be set apart: %s" % (sys.argv[2], e), file=sys.stderr, flush=True)
        os._exit(125)
    return pid


def end_with_parent():
    kernel("prctl", PDEATHSIG, signal.SIGKILL, 0, 0, 0)


def result(pid):
    status = os.waitpid(pid, 0)[1]
    return 128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status)


def time_is_up(*_):
    raise TimeoutError


def main(uid, command):
    own_ids = spaces_allowed()
    ready, tell_ready = os.pipe()
    mapped, tell_mapped = os.pipe()

    def middle():
        os.close(ready)
        os.close(tell_mapped)
        kernel("unshare", NEWNS | NEWPID | (NEWUSER if own_ids else 0))
        end_with_parent()
        os.write(tell_ready, b"x")
        if os.read(mapped, 1) != b"x":
            return  # the reason has been printed already
        if own_ids:
            write(LIMIT, "0")  # this is the new space's own limit
        os._exit(result(start(first)))

    def first():  # process 1 of the new space
        end_with_parent()
        os.setsid()  # no hold on the terminal, if somebody runs the job by hand
        kernel("mount", None, b"/", None, REC | PRIVATE, None)
        kernel("mount", b"proc", b"/proc", b"proc", NOSUID_NODEV_NOEXEC, None)
        os.execvp(command[0], command)

    pid = start(middle)
    signal.signal(signal.SIGALRM, time_is_up)
    signal.alarm(SECONDS)
    try:
        os.close(tell_ready)
        os.close(mapped)
        if os.read(ready, 1) == b"x":
            if own_ids:  # the same numbers inside as outside
                for ids in ("uid_map", "gid_map"):
                    write("/proc/%d/%s" % (pid, ids), "0 0 1\n%d %d 1\n" % (uid, uid))
            os.write(tell_mapped, b"x")
        os.close(tell_mapped)
        return result(pid)
    except TimeoutError:
        os.kill(pid, signal.SIGKILL)  # which ends everything in the new space
        os.waitpid(pid, 0)
        time.sleep(1)  # the kernel needs a moment for that
        print("FATAL: it took longer than %d seconds, so it was ended" % SECONDS, file=sys.stderr)
        return 124


if __name__ == "__main__":
    if len(sys.argv) < 3 or not sys.argv[1].isdigit() or int(sys.argv[1]) == 0:
        sys.exit("usage: set_apart.py ID COMMAND...   (ID is a number, and not 0)")
    try:
        sys.exit(main(int(sys.argv[1]), sys.argv[2:]))
    except OSError as e:
        sys.exit("FATAL: %s could not be set apart: %s" % (sys.argv[2], e))
