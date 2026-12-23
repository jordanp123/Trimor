#!/usr/bin/env python3
"""The two system-call filters in deploy/seccomp/, checked call by call.

A filter can fail in two ways, and neither shows until it matters: it can let
through a call it was meant to refuse, or refuse one the program needs. So this
works out what the kernel would answer for a list of both kinds, using the real
files. It can't replace a run on a real host (deploy/README.md, "The system-call
filters", has the commands), but it catches a slip in the lists within a second.
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, "deploy", "seccomp"))
import make_filters  # noqa: E402

fails = []


def check(cond, msg):
    print(("  ok: " if cond else "  FAIL: ") + msg)
    if not cond:
        fails.append(msg)


FILTERS = {}
for kind in ("nginx", "tunnel"):
    with open(os.path.join(ROOT, "deploy", "seccomp", kind + ".json"), encoding="utf-8") as fh:
        FILTERS[kind] = json.load(fh)


def allows(kind, name, *args):
    """Would this filter let the call through? Arguments not given count as 0."""
    for entry in FILTERS[kind]["syscalls"]:
        if name in entry["names"] and all(
                ((args[c["index"]] if c["index"] < len(args) else 0) & c["value"]) == c["valueTwo"]
                for c in entry.get("args", [])):
            return True
    return False


print("== the files are complete filters, and mean what they say ==")
for kind, filt in FILTERS.items():
    entries = filt["syscalls"]
    plain = [n for e in entries if not e.get("args") for n in e["names"]]
    limited = [e for e in entries if e.get("args")]
    # The file replaces the engine's own filter, so it has to refuse by itself.
    # 38 is "no such call": programs then use the older call they know instead.
    check(filt["defaultAction"] == "SCMP_ACT_ERRNO" and filt["defaultErrnoRet"] == 38
          and all(e["action"] == "SCMP_ACT_ALLOW" for e in entries),
          "%s: refuses everything it doesn't list, with \"no such call\"" % kind)
    check([(a["architecture"], a["subArchitectures"]) for a in filt["archMap"]]
          == [("SCMP_ARCH_X86_64", []), ("SCMP_ARCH_AARCH64", [])],
          "%s: 64-bit calls only (the 32-bit ones would go around the limits)" % kind)
    check(len(plain) == len(set(plain)) and not set(plain) & {n for e in limited for n in e["names"]},
          "%s: no call is allowed both always and conditionally (always would win)" % kind)
    check(all(c["op"] == "SCMP_CMP_MASKED_EQ" and 0 < c["value"] <= 0xFFFFFFFF
              and c["valueTwo"] & ~c["value"] == 0 for e in limited for c in e["args"])
          and all(len({c["index"] for c in e["args"]}) == len(e["args"]) for e in limited),
          "%s: every condition compares only bits the kernel reads, and can be met" % kind)
    # Someone edited one and not the other, or forgot to run the script.
    check(limited == make_filters.rules_by_argument(kind),
          "%s: the conditions are the ones make_filters.py writes" % kind)
    refused = make_filters.names(make_filters.REFUSE) | make_filters.names(
        make_filters.REFUSE_NGINX if kind == "nginx" else make_filters.REFUSE_TUNNEL)
    check(not refused & set(plain), "%s: nothing make_filters.py refuses is allowed" % kind)

HIGH = 1 << 32  # the kernel ignores this bit in a 32-bit argument; a filter must too

print("\n== container-escape flaws found in the kernel in 2026 ==")
BOTH, NGINX, TUNNEL = ("nginx", "tunnel"), ("nginx",), ("tunnel",)
for flaw, where, calls in (
    ("Copy Fail (CVE-2026-31431)", BOTH, [("socket", 38, 5, 0), ("socket", 38 + HIGH, 5, 0)]),
    ("GhostLock (CVE-2026-43499)", BOTH, [("futex", 0, op | flags) for op in (6, 7, 8, 11, 12, 13)
                                          for flags in (0, 128, 256, 384, HIGH)]),
    ("SCTPhantom (CVE-2026-64564)", BOTH, [("socket", f, t, 132) for f in (2, 10) for t in (1, 5)]),
    ("CVE-2026-52910", BOTH, [("setsockopt", 5, 1, o) for o in (51, 52, 51 + HIGH, 52 + HIGH)]),
    ("CVE-2026-143466", BOTH, [("setsockopt", 5, 41, 1), ("setsockopt", 5, 41 + HIGH, 1 + HIGH)]),
    ("Dirty Wrap (CVE-2026-145930)", BOTH, [("setsockopt", 5, 6, 31), ("setsockopt", 5, 6 + HIGH, 31 + HIGH)]),
    ("CVE-2026-143204", NGINX, [("connect", 5)]),
    ("CVE-2026-80521", TUNNEL, [("socket", 1, 1, 0), ("socketpair", 1, 1, 0)]),
):
    for kind in where:
        check(not any(allows(kind, *call) for call in calls), "%s: %s can't be reached" % (kind, flaw))

print("\n== other calls that must be refused ==")
REFUSED = {
    "a namespace of its own": [("unshare", 0x10000000), ("clone3",), ("setns",)]
    + [("clone", flag | 17) for flag in (0x20000, 0x2000000, 0x4000000, 0x8000000,
                                         0x10000000, 0x20000000, 0x40000000)],
    "mounting": [("mount",), ("umount2",), ("pivot_root",), ("fsopen",), ("move_mount",), ("open_tree",)],
    "the kernel's key store": [("add_key",), ("request_key",), ("keyctl",)],
    "reading or changing another program": [("ptrace",), ("process_vm_readv",), ("process_vm_writev",),
                                            ("pidfd_getfd",), ("perf_event_open",)],
    "programs that exist only in memory": [("memfd_create",), ("memfd_secret",)],
    "io_uring, bpf, userfaultfd, vmsplice": [("io_uring_setup",), ("io_uring_enter",), ("bpf",),
                                             ("userfaultfd",), ("vmsplice",)],
    "kernel modules, another kernel": [("init_module",), ("finit_module",), ("delete_module",),
                                       ("kexec_load",), ("kexec_file_load",)],
    "POSIX timers": [("timer_create",), ("timer_settime",), ("timer_delete",)],
    "raw, packet, virtual-machine and cluster sockets": [
        ("socket", 2, 3, 255), ("socket", 2, 3, 1), ("socket", 17, 3, 0), ("socket", 40, 1, 0),
        ("socket", 21, 5, 0), ("socket", 30, 1, 0), ("socket", 2, 1, 262)],
    "firewall and crypto settings": [("socket", 16, 3, 12), ("socket", 16, 3, 21), ("socket", 16, 3, 6),
                                     ("setsockopt", 5, 0, 64 + HIGH), ("setsockopt", 5, 41, 64)],
    "kernel TLS": [("setsockopt", 5, 282, 1), ("setsockopt", 5, 282, 2)],
    "programs attached to a socket": [("setsockopt", 5, 1, 26), ("setsockopt", 5, 1, 50), ("setsockopt", 5, 1, 68)],
    "joining a multicast group": [("setsockopt", 5, 0, 35), ("setsockopt", 5, 0, 42),
                                  ("setsockopt", 5, 41, 20), ("setsockopt", 5, 41, 42)],
    "a connection opened by sending": [("sendto", 5, 0, 0, 0x20000000), ("sendmsg", 5, 0, 0x20000000),
                                       ("sendmmsg", 5, 0, 1, 0x20004000)],
    "32-bit network calls": [("socketcall", 1), ("socketcall", 3)],
}
for label, calls in REFUSED.items():
    through = ["%s: %s%r" % (kind, c[0], c[1:]) for kind in BOTH for c in calls if allows(kind, *c)]
    check(not through, "both: %s%s" % (label, " -- LET THROUGH: " + ", ".join(through) if through else ""))
through = [c for c in (("connect", 5), ("socket", 2, 2, 0), ("socket", 10, 2, 17), ("socket", 16, 3, 0),
                       ("socket", 1, 1, 0), ("splice",)) if allows("nginx", *c)]
check(not through, "nginx: opening a connection, UDP, listing addresses%s" % (through or ""))

print("\n== calls the programs need ==")
COMMON = """read write readv writev pread64 pwrite64 openat close fstat newfstatat statx
    lseek mmap mprotect munmap mremap brk madvise rt_sigaction rt_sigprocmask rt_sigreturn
    sigaltstack ioctl fcntl dup dup2 dup3 pipe pipe2 execve exit exit_group wait4 waitid
    kill tgkill getpid gettid getppid getuid geteuid getgid getegid set_robust_list
    set_tid_address rseq prlimit64 getrlimit setrlimit sched_yield sched_getaffinity
    nanosleep clock_nanosleep clock_gettime gettimeofday getrandom epoll_create1 epoll_ctl
    epoll_wait epoll_pwait eventfd2 bind listen accept accept4 getsockname getpeername
    getsockopt shutdown recvfrom recvmsg uname getcwd readlink readlinkat faccessat
    faccessat2 access prctl arch_prctl sysinfo setitimer getdents64 sendfile close_range"""
NEEDED = {
    # The shell in nginx's start script is included here.
    "nginx": COMMON + """ open stat lstat mkdir rename unlink rmdir chmod chown umask fork vfork
        setsid poll ppoll select rt_sigsuspend io_setup io_submit io_getevents io_destroy
        ftruncate utimensat fadvise64 pwritev preadv getgroups sched_setaffinity""",
    "tunnel": COMMON + """ connect recvmmsg mincore membarrier pidfd_open pidfd_send_signal
        splice copy_file_range inotify_init1 inotify_add_watch""",
}
NONBLOCK = 0x80800  # SOCK_NONBLOCK | SOCK_CLOEXEC
SHARED = [
    ("start a thread (musl)", "clone", 0x7D0F00), ("start a thread (Go)", "clone", 0x50F00),
    ("start a process", "clone", 17), ("start a process, vfork style", "clone", 0x4111),
    ("wait and wake", "futex", 0, 0), ("wait and wake (Go)", "futex", 0, 128),
    ("wake (Go)", "futex", 0, 129), ("requeue (musl)", "futex", 0, 131), ("timed wait", "futex", 0, 393),
    ("TCP socket", "socket", 2, 1 | NONBLOCK, 0), ("TCP over IPv6", "socket", 10, 1 | NONBLOCK, 0),
    ("TCP, by number", "socket", 2, 1, 6), ("send", "sendto", 5, 0, 0, 0x4000),
    ("send a message", "sendmsg", 5, 0, 0x4000), ("send messages", "sendmmsg", 5, 0, 1, 0),
] + [("socket option %d" % o, "setsockopt", 5, 1, o) for o in (2, 6, 7, 8, 9, 13, 15, 20, 21, 23, 32, 33, 46)] \
  + [("TCP option %d" % o, "setsockopt", 5, 6, o) for o in (1, 3, 4, 5, 6, 9, 12, 13, 18, 23, 24, 30)] \
  + [("IP option %d" % o, "setsockopt", 5, 0, o) for o in (1, 2, 8, 10, 11, 13, 24, 50)] \
  + [("IPv6 option %d" % o, "setsockopt", 5, 41, o) for o in (16, 23, 25, 26, 49, 50, 66, 67, 76)]
OWN = {
    "nginx": [("master to workers", "socketpair", 1, 1, 0)],
    "tunnel": [("UDP socket", "socket", 2, 2 | NONBLOCK, 0), ("UDP over IPv6", "socket", 10, 2 | NONBLOCK, 17),
               ("list own addresses", "socket", 16, 3 | 0x80000, 0),
               ("UDP batching", "setsockopt", 5, 17, 103), ("UDP batching", "setsockopt", 5, 17, 104)],
}
for kind in BOTH:
    refused = [n for n in NEEDED[kind].split() if not allows(kind, n)]
    check(not refused, "%s: all %d everyday calls%s" % (kind, len(NEEDED[kind].split()),
                                                       " -- REFUSED: " + " ".join(refused) if refused else ""))
    refused = [label for label, *call in SHARED + OWN[kind] if not allows(kind, *call)]
    check(not refused, "%s: all %d calls that depend on their arguments%s"
          % (kind, len(SHARED + OWN[kind]), " -- REFUSED: " + ", ".join(refused) if refused else ""))

print("\nCONTAINER FILTERS: %s" % ("all checks passed" if not fails else "%d FAILED" % len(fails)))
sys.exit(1 if fails else 0)
