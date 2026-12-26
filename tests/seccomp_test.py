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
RULES = {}  # the same by name: for each call, the sets of conditions under which it is allowed
for kind in ("nginx", "tunnel"):
    with open(os.path.join(ROOT, "deploy", "seccomp", kind + ".json"), encoding="utf-8") as fh:
        FILTERS[kind] = json.load(fh)
    RULES[kind] = {}
    for entry in FILTERS[kind]["syscalls"]:
        for name in entry["names"]:
            RULES[kind].setdefault(name, []).append(
                [(c["index"], c["value"], c["valueTwo"]) for c in entry.get("args", [])])


def allows(kind, name, *args):
    """Would this filter let the call through? Arguments not given count as 0."""
    args += (0,) * 6
    return any(all(args[index] & mask == want for index, mask, want in rule)
               for rule in RULES[kind].get(name, ()))


def by_name(names):
    """Calls that are refused whatever their arguments."""
    return [(name,) for name in names.split()]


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
    # 1 is read, 2 write, 4 run. Bits above those (0x1000000: "down to the start of the
    # stack") and above 32 must not change the answer.
    "memory that is writable and runnable": [
        ("mmap", 0, 4096, use | more, 0x22) for use in (6, 7) for more in (0, 0x1000000, HIGH)],
    "making memory runnable later": [("mprotect", 0, 4096, use | more) for use in (4, 5, 6, 7)
                                     for more in (0, 0x1000000, HIGH)]
    + [("pkey_mprotect", 0, 4096, 5, 0), ("personality", 0x400000)] + by_name("pkey_alloc pkey_free remap_file_pages shmat"),
    "commands to devices": [("ioctl", 0, command | more) for more in (0, HIGH) for command in (
        0x5412, 0x541C, 0x5423,  # typing into a terminal, pasting into it, loading a driver for it
        0x8912, 0x8933, 0x89A0,  # network cards and bridges
        0x127D, 0x4C00, 0xAE01, 0x400454CA)],  # disks, loop devices, virtual machines, tunnels
    "a filter of its own, and settings nobody uses": [("seccomp", 1), ("prctl", 22, 2), ("prctl", 22 + HIGH, 2),
        ("prctl", 35), ("prctl", 59), ("prctl", 0x53564D41)]
    + by_name("landlock_create_ruleset landlock_add_rule landlock_restrict_self"),
    "resizing a pipe, and other rare commands to a file": [
        ("fcntl", 3, command | more) for command in (10, 15, 1024, 1026, 1031, 1033) for more in (0, HIGH)],
    "what attacks on the kernel are built from": by_name("""setxattr lsetxattr fsetxattr getxattr lgetxattr fgetxattr
        listxattr llistxattr flistxattr removexattr lremovexattr fremovexattr timerfd_create timerfd_settime
        timerfd_gettime signalfd signalfd4 fallocate sched_setaffinity sched_setscheduler sched_setparam
        sched_setattr ioprio_set"""),
    "message queues, shared memory": by_name("""msgget msgsnd msgrcv msgctl semget semop semctl semtimedop shmget shmctl
        shmdt mq_open mq_unlink mq_notify mq_getsetattr mq_timedsend mq_timedreceive ipc"""),
    "rarely used calls with a history of flaws": by_name("""modify_ldt tee fanotify_init fanotify_mark mbind get_mempolicy
        set_mempolicy set_mempolicy_home_node migrate_pages move_pages"""),
    "sending with unusual flags": [(name,) + (5, 0, 0)[:at] + (flag | 0x4040,) for name, at in
                                   (("sendto", 3), ("sendmsg", 2), ("sendmmsg", 3))
                                   for flag in (1, 0x8000, 0x4000000, 0x20000000)],
    "the network's rarer options": [("setsockopt", 5, 17, 1), ("setsockopt", 5, 1, 60), ("setsockopt", 5, 0, 4)]
    + [("setsockopt", 5, 6, o) for o in (14, 32, 38, 39, 40, 41, 42)]
    + [("setsockopt", 5, 41, o) for o in (6, 32, 54, 55, 57, 59)],
    "acting on the whole computer": by_name("reboot syslog sync syncfs adjtimex clock_adjtime clock_settime settimeofday"),
    "a namespace of its own": [("unshare", 0x10000000), ("clone3",), ("setns",)]
    + [("clone", flag | 17) for flag in (0x20000, 0x2000000, 0x4000000, 0x8000000,
                                         0x10000000, 0x20000000, 0x40000000)],
    "mounting": by_name("""mount umount umount2 pivot_root chroot fsopen fsconfig fsmount fspick move_mount open_tree
        open_tree_attr mount_setattr statmount listmount name_to_handle_at open_by_handle_at"""),
    "the kernel's key store": by_name("add_key request_key keyctl"),
    "reading or changing another program": by_name("""ptrace process_vm_readv process_vm_writev process_madvise
        process_mrelease kcmp pidfd_getfd perf_event_open"""),
    "programs that exist only in memory": by_name("memfd_create memfd_secret"),
    "io_uring, bpf, userfaultfd, vmsplice": by_name("""io_uring_setup io_uring_enter io_uring_register bpf userfaultfd
        vmsplice"""),
    "kernel modules, another kernel": by_name("init_module finit_module delete_module kexec_load kexec_file_load"),
    "POSIX timers": by_name("timer_create timer_settime timer_gettime timer_getoverrun timer_delete"),
    "firewall settings": [("setsockopt", 5, level, 64 + more) for level in (0, 41) for more in (0, 1, HIGH)],
    "programs attached to a socket": [("setsockopt", 5, 1, 26), ("setsockopt", 5, 1, 50), ("setsockopt", 5, 1, 68)],
    "joining a multicast group": [("setsockopt", 5, 0, 35), ("setsockopt", 5, 0, 42),
                                  ("setsockopt", 5, 41, 20), ("setsockopt", 5, 41, 42)],
    "32-bit twins of limited calls": by_name("socketcall mmap2 fcntl64 futex_time64 send"),
}
for label, calls in REFUSED.items():
    through = ["%s: %s%r" % (kind, c[0], c[1:]) for kind in BOTH for c in calls if allows(kind, *c)]
    check(not through, "both: %s%s" % (label, " -- LET THROUGH: " + ", ".join(through) if through else ""))
ONLY = {  # what one of them needs and the other must not have
    "nginx": by_name("connect splice inotify_init inotify_init1 inotify_add_watch inotify_rm_watch"),
    "tunnel": by_name("io_setup io_destroy io_submit io_cancel io_getevents io_pgetevents") + [
        ("ioctl", 5, 0x541B), ("ioctl", 5, 0x5421), ("ioctl", 5, 0x5452)],
}
for kind, label in (("nginx", "opening a connection, watching files"), ("tunnel", "what only nginx uses")):
    through = [c for c in ONLY[kind] if allows(kind, *c)]
    check(not through, "%s: %s%s" % (kind, label, " -- LET THROUGH: %r" % through if through else ""))

# Every kind of socket there is: 46 families, 10 types and the protocols that Linux has.
# TCP is family 2 or 10 (IPv4, IPv6), type 1 and protocol 0 or 6. UDP is type 2.
PROTOCOLS = (*range(24), 33, 41, 47, 50, 51, 58, 103, 108, 115, 132, 136, 137, 143, 255, 262)
TCP, UDP = ({(family, sort, protocol) for family in (2, 10) for protocol in (0, number)}
            for sort, number in ((1, 6), (2, 17)))
OWN_ADDRESSES = {(16, sort, 0) for sort in range(11)}
for kind, label, sockets, pairs, options in (
    ("nginx", "TCP, and pairs for talking to its workers", TCP, {(1, 1)}, set()),
    ("tunnel", "TCP, UDP and a list of its own addresses", TCP | UDP | OWN_ADDRESSES, set(), {(17, 103), (17, 104)}),
):
    found = {(family, sort, protocol) for family in range(47) for sort in range(11) for protocol in PROTOCOLS
             if allows(kind, "socket", family, sort, protocol)}
    paired = {(family, sort) for family in range(47) for sort in range(11) if allows(kind, "socketpair", family, sort)}
    check(found == sockets and paired == pairs, "%s: of all kinds of sockets, only %s%s" % (
        kind, label, "" if found == sockets and paired == pairs else " -- WRONG: %r" % sorted(
            found ^ sockets | paired ^ pairs)[:9]))
    # Levels 0, 1, 6 and 41 are above. These are all others: UDP, SCTP, packets, TLS and so on.
    found = {(level, option) for level in (17, 58, 132, 136, *range(255, 290)) for option in range(128)
             if allows(kind, "setsockopt", 5, level, option)}
    check(found == options, "%s: no options of other kinds of sockets%s" % (
        kind, "" if found == options else " -- WRONG: %r" % sorted(found ^ options)[:9]))

print("\n== calls the programs need ==")
COMMON = """read write readv writev pread64 pwrite64 openat close fstat newfstatat statx
    lseek munmap mremap brk madvise rt_sigaction rt_sigprocmask rt_sigreturn
    sigaltstack dup dup2 dup3 pipe pipe2 execve exit exit_group wait4 waitid
    kill tgkill getpid gettid getppid getuid geteuid getgid getegid set_robust_list
    set_tid_address rseq prlimit64 getrlimit setrlimit sched_yield sched_getaffinity
    nanosleep clock_nanosleep clock_gettime gettimeofday getrandom epoll_create1 epoll_ctl
    epoll_wait epoll_pwait eventfd2 bind listen accept accept4 getsockname getpeername
    getsockopt shutdown recvfrom recvmsg uname getcwd readlink readlinkat faccessat
    faccessat2 access arch_prctl sysinfo setitimer getdents64 sendfile close_range"""
NEEDED = {
    # The shell in nginx's start script is included here.
    "nginx": COMMON + """ open stat lstat mkdir rename unlink rmdir chmod chown umask fork vfork
        setsid poll ppoll select rt_sigsuspend io_setup io_submit io_getevents io_destroy
        ftruncate utimensat fadvise64 pwritev preadv getgroups setpriority""",
    "tunnel": COMMON + """ connect recvmmsg mincore membarrier pidfd_open pidfd_send_signal
        splice copy_file_range inotify_init1 inotify_add_watch""",
}
NONBLOCK = 0x80800  # SOCK_NONBLOCK | SOCK_CLOEXEC
SHARED = [
    ("reserve memory", "mmap", 0, 4096, 0, 0x22), ("read a file from memory", "mmap", 0, 4096, 1, 2, 3),
    ("memory for data", "mmap", 0, 4096, 3, 0x22), ("a program's code, from its file", "mmap", 0, 4096, 5, 2, 3),
    ("make reserved memory usable", "mprotect", 0, 4096, 3), ("make memory read-only", "mprotect", 0, 4096, 1),
    ("a guard page", "mprotect", 0, 4096, 0),
    ("is this a terminal?", "ioctl", 1, 0x5401), ("how wide is it?", "ioctl", 1, 0x5413),
    ("name the program", "prctl", 15), ("allow a crash report", "prctl", 4, 1),
    ("start a thread (musl)", "clone", 0x7D0F00), ("start a thread (Go)", "clone", 0x50F00),
    ("start a process", "clone", 17), ("start a process, vfork style", "clone", 0x4111),
    ("wait and wake", "futex", 0, 0), ("wait and wake (Go)", "futex", 0, 128),
    ("wake (Go)", "futex", 0, 129), ("requeue (musl)", "futex", 0, 131), ("timed wait", "futex", 0, 393),
    ("TCP socket", "socket", 2, 1 | NONBLOCK, 0), ("TCP over IPv6", "socket", 10, 1 | NONBLOCK, 0),
    ("TCP, by number", "socket", 2, 1, 6), ("send", "sendto", 5, 0, 0, 0x4000),
    ("send a message", "sendmsg", 5, 0, 0x4000), ("send messages", "sendmmsg", 5, 0, 1, 0),
] + [("file command %d" % o, "fcntl", 3, o) for o in (0, 1, 2, 3, 4, 5, 6, 7, 8, 1030)] \
  + [("socket option %d" % o, "setsockopt", 5, 1, o) for o in (2, 6, 7, 8, 9, 13, 15, 20, 21, 23, 32, 33, 46)] \
  + [("TCP option %d" % o, "setsockopt", 5, 6, o) for o in (1, 3, 4, 5, 6, 9, 12, 13, 18, 23, 24, 30)] \
  + [("IP option %d" % o, "setsockopt", 5, 0, o) for o in (1, 2, 8, 10, 11, 13, 24, 50)] \
  + [("IPv6 option %d" % o, "setsockopt", 5, 41, o) for o in (16, 23, 25, 26, 49, 50, 66, 67, 76)]
OWN = {
    "nginx": [("master to workers", "socketpair", 1, 1, 0), ("don't wait", "ioctl", 5, 0x5421),
              ("tell me when", "ioctl", 5, 0x5452), ("how much is there to read?", "ioctl", 5, 0x541B)],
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
