#!/usr/bin/env python3
"""Write the two system-call filters in this folder: nginx.json and tunnel.json.

Everything a program does with files, memory or the network goes through system
calls, and a flaw in one of the kernel's calls is the usual way out of a
container. Podman and Docker already refuse the calls that no ordinary container
needs. Each filter here is that same list, minus what this one program never
uses, so whatever Podman refuses is refused here too.

Refresh them about once a year, so that calls Podman has stopped allowing go away
here as well. Podman keeps its current list on any machine it is installed on:

    python3 deploy/seccomp/make_filters.py /usr/share/containers/seccomp.json

Then read the diff, run tests/run.sh (seccomp_test.py checks both files against
calls that must be refused and calls the programs need), and follow "Try them, then
switch them on" in deploy/README.md. Last made from containers-common 0.66.0.
"""
import json
import os
import sys

ALLOW = "SCMP_ACT_ALLOW"
ALL32 = 0xFFFFFFFF
HERE = os.path.dirname(os.path.abspath(__file__))

# Refused in both containers: neither nginx nor cloudflared uses any of these.
REFUSE = {
    # The one with the biggest effect. Inside a namespace of its own a program is
    # "root" again and reaches the firewall, routing and driver code where many
    # kernel break-outs start.
    "namespaces and mounts": """unshare setns clone3 mount umount umount2 pivot_root
        chroot fsopen fsconfig fsmount fspick move_mount open_tree open_tree_attr
        mount_setattr statmount listmount name_to_handle_at open_by_handle_at""",
    "the kernel's key store": "add_key request_key keyctl",
    "looking into other programs": """ptrace process_vm_readv process_vm_writev
        process_madvise process_mrelease kcmp pidfd_getfd perf_event_open""",
    "programs that exist only in memory": "memfd_create memfd_secret",
    # The ordinary ways are limited by argument: see "No new code" below.
    "other ways to make memory runnable": "pkey_mprotect pkey_alloc pkey_free personality",
    "System V and POSIX message queues, shared memory": """ipc shmget shmat shmctl
        shmdt semget semop semctl semtimedop semtimedop_time64 msgget msgsnd msgrcv
        msgctl mq_open mq_unlink mq_notify mq_getsetattr mq_timedsend
        mq_timedsend_time64 mq_timedreceive mq_timedreceive_time64""",
    # Real attacks used CVE-2025-38352 in these. Go falls back to setitimer.
    "POSIX timers": """timer_create timer_settime timer_settime64 timer_gettime
        timer_gettime64 timer_getoverrun timer_delete""",
    "rarely used calls with a history of flaws": """modify_ldt remap_file_pages tee
        fanotify_init fanotify_mark get_mempolicy mbind set_mempolicy
        set_mempolicy_home_node migrate_pages move_pages""",
    # Harmless by themselves, but attacks on the kernel are built from them. Some put
    # chosen data into the kernel's memory. The others help to win a race between two
    # calls: they make one of them wait, or choose the processor it runs on.
    "parts of an attack": """setxattr lsetxattr fsetxattr getxattr lgetxattr
        fgetxattr listxattr llistxattr flistxattr removexattr lremovexattr
        fremovexattr timerfd_create timerfd_settime timerfd_settime64
        timerfd_gettime timerfd_gettime64 signalfd signalfd4 fallocate
        sched_setaffinity sched_setscheduler sched_setparam sched_setattr
        ioprio_set""",
    # Both programs get their limits from outside, this filter among them, and load
    # none of their own into the kernel.
    "limits a program sets itself": """seccomp landlock_create_ruleset
        landlock_add_rule landlock_restrict_self""",
    "acting on the whole machine": """reboot syslog sync syncfs adjtimex
        clock_adjtime clock_adjtime64""",
    # 32-bit twins of calls that are limited by argument below. (32-bit calls are
    # refused as a whole, so this only keeps the lists honest.)
    "32-bit twins": "socketcall futex_time64 mmap2 fcntl64 send",
}
# Refused in one container only.
REFUSE_NGINX = {
    # nginx only answers. Without connect it can't open a connection to anything,
    # on any network, whatever the network settings say.
    "outgoing connections": "connect",
    "moving data between pipes": "splice",
    "watching files for changes": "inotify_init inotify_init1 inotify_add_watch inotify_rm_watch",
}
REFUSE_TUNNEL = {
    "the kernel's own asynchronous file access": """io_setup io_destroy io_submit
        io_cancel io_getevents io_pgetevents io_pgetevents_time64""",
}


# A filter sees a call's arguments as 64-bit numbers, while the kernel reads most
# of them as 32-bit ones. "Not equal to 31" is therefore no protection: 31 with a
# higher bit set passes such a rule and still means 31 to the kernel. So every
# rule below compares exactly the bits the kernel reads, and lists what is
# allowed, never what isn't.
def bits(index, mask, want):
    return {"index": index, "value": mask, "valueTwo": want, "op": "SCMP_CMP_MASKED_EQ"}


def equals(index, value):
    return bits(index, ALL32, value)


def all_but(index, refused, top):
    """Conditions that together allow 0 to top-1, except for `refused`."""
    out, x = [], 0
    while x < top:
        if x in refused:
            x += 1
            continue
        size = 1  # the largest power-of-two block that starts here and fits
        while (x % (size * 2) == 0 and x + size * 2 <= top
               and not refused & set(range(x, x + size * 2))):
            size *= 2
        out.append(bits(index, ALL32 & ~(size - 1), x))
        x += size
    return out


def rule(name, comment, *conditions):
    return {"names": [name], "action": ALLOW, "args": list(conditions), "comment": comment}


def rules_by_argument(kind):
    """The calls that are allowed only with certain arguments."""
    out = [rule("clone", "threads and processes, but no new namespaces", bits(0, 0x7E020000, 0))]

    # No new programs. Memory may be writable or runnable, never both, and none can be
    # made runnable later. The folders a program can write to are mounted noexec, and
    # programs in memory are refused above, so one that an attacker brings along can't
    # run. (2 is write, 4 is run.) One way around it is left, /proc/self/mem. No filter
    # can close that; a boot setting does: "One setting for the server itself" in
    # deploy/README.md.
    for use in (0, 2, 4):
        out.append(rule("mmap", "writable or runnable, never both", bits(2, 2 | 4, use)))
    out.append(rule("mprotect", "never makes memory runnable", bits(2, 4, 0)))

    # Commands to devices. There are thousands, most of them in rarely used drivers.
    # These two ask whether the output goes to a terminal, and how wide that is.
    commands = [("TCGETS", 0x5401), ("TIOCGWINSZ", 0x5413)]
    if kind == "nginx":  # don't wait; tell me when; how much is there to read?
        commands += [("FIONREAD", 0x541B), ("FIONBIO", 0x5421), ("FIOASYNC", 0x5452)]
    for label, command in commands:
        out.append(rule("ioctl", label, equals(1, command)))
    # Settings of the program itself. Left out are, for one, loading a filter of its own
    # (22) and Go's names for pieces of memory (it carries on without them).
    for label, option in (("PR_SET_DUMPABLE", 4), ("PR_SET_NAME", 15), ("PR_GET_NAME", 16)):
        out.append(rule("prctl", label, equals(0, option)))
    # Settings of an open file: 0 to 9 and "copy it" (1030). Left out are, for one,
    # resizing a pipe (1031), a favourite for placing data in the kernel's memory. Go
    # tries that and carries on without it.
    for mask, command in ((~7, 0), (~1, 8), (~0, 1030)):
        out.append(rule("fcntl", "the ordinary commands", bits(1, ALL32 & mask, command)))

    # Waiting and waking. Left out: the priority-inheritance operations (6 to 8 and
    # 11 to 13). Neither program uses them, and GhostLock (CVE-2026-43499) can't be
    # reached without them. 128 and 256 are flags that may be added to any.
    for mask, op in ((~1, 0), (~0, 3), (~1, 4), (~0, 9), (~0, 10)):
        out.append(rule("futex", "waiting and waking", bits(1, ALL32 & mask & ~(128 | 256), op)))

    # TCP for both and UDP for the tunnel. Every other kind of socket is refused,
    # so the kernel never loads the code behind it: AF_ALG (Copy Fail,
    # CVE-2026-31431), SCTP (SCTPhantom, CVE-2026-64564), raw packets and so on.
    kinds = [("TCP", 1, 6)] + ([("UDP", 2, 17)] if kind == "tunnel" else [])
    for label, sort, protocol in kinds:
        for version, family in (("IPv4", 2), ("IPv6", 10)):
            for number in (0, protocol):
                out.append(rule("socket", "%s over %s" % (label, version),
                                equals(0, family), bits(1, 0xF, sort), equals(2, number)))
    if kind == "tunnel":
        out.append(rule("socket", "lists the container's own addresses", equals(0, 16), equals(2, 0)))
    else:
        out.append(rule("socketpair", "how nginx's master talks to its workers", equals(0, 1), bits(1, 0xF, 1)))

    # Sending, with no flags but "don't wait" (0x40) and "no signal" (0x4000). Among the
    # others, MSG_FASTOPEN opens a connection without calling connect, MSG_OOB led out
    # of a browser's sandbox (CVE-2025-38236), and MSG_ZEROCOPY lends the kernel the
    # program's own memory.
    for name, index in (("sendto", 3), ("sendmsg", 2), ("sendmmsg", 3)):
        out.append(rule(name, "without unusual flags", bits(index, ALL32 & ~0x4040, 0)))

    # Socket options, by level. The numbers left out are:
    groups4 = set(range(32, 50))                                # joining multicast groups
    groups6 = {17, 18, 19, 20, 21, 27, 28} | set(range(42, 49))  # the same, and anycast
    headers4, headers6 = {4}, {6, 32, 54, 55, 57, 59}           # extra headers in every packet
    signed = {14, 32} | set(range(38, 43))                      # signed connections, for routers
    for level, number, refused, top in (
        # programs attached to a socket (CVE-2026-52910 is in this code), and 60,
        # SO_ZEROCOPY: see MSG_ZEROCOPY above
        ("SOL_SOCKET", 1, {26, 50, 51, 52, 60, 68}, 128),
        ("IP", 0, groups4 | headers4, 64),
        # 31, TCP_ULP: switches on kernel TLS (Dirty Wrap, CVE-2026-145930)
        ("TCP", 6, {31} | signed, 64),
        # 1, IPV6_ADDRFORM: turns an IPv6 socket into an IPv4 one (CVE-2026-143466)
        ("IPv6", 41, {1, 64, 65} | groups6 | headers6, 128),
    ):
        for condition in all_but(2, refused, top):
            out.append(rule("setsockopt", level + " options", equals(1, number), condition))
    if kind == "tunnel":
        for option in (103, 104):  # sending and receiving several packets at once
            out.append(rule("setsockopt", "UDP options", equals(1, 17), equals(2, option)))
    return out


def names(groups):
    return {name for text in groups.values() for name in text.split()}


def allowed_by(default):
    """What Podman's default allows a container that has no capabilities at all."""
    plain, by_argument, sometimes_refused = set(), set(), set()
    for entry in default["syscalls"]:
        includes = entry.get("includes") or {}
        if includes.get("caps"):
            continue  # needs a capability, and these containers have none
        if includes.get("arches") and not {"amd64", "arm64"} & set(includes["arches"]):
            continue
        if entry["action"] != ALLOW:
            sometimes_refused |= set(entry["names"])
        elif entry.get("args"):
            by_argument |= set(entry["names"])
        else:
            plain |= set(entry["names"])
    return plain, by_argument, sometimes_refused


def make(kind, default):
    plain, by_argument, sometimes_refused = allowed_by(default)
    limited = rules_by_argument(kind)
    handled = {name for entry in limited for name in entry["names"]} | {"socket", "socketpair"}
    refused = names(REFUSE) | names(REFUSE_NGINX if kind == "nginx" else REFUSE_TUNNEL)

    # Stop rather than guess if Podman's list has changed in a way this script
    # doesn't know: a call it allows or refuses depending on the arguments has to
    # be looked at by a person.
    unknown = ((by_argument - plain) | (sometimes_refused & plain)) - handled - refused
    if unknown:
        sys.exit("Podman's default now treats these calls by argument; decide about them in "
                 "rules_by_argument() or REFUSE first: " + ", ".join(sorted(unknown)))
    missing = handled - {"socketpair"} - plain - by_argument
    if missing:
        sys.exit("Podman's default no longer allows: %s -- nginx or cloudflared needs these, so "
                 "check that this is really Podman's list" % ", ".join(sorted(missing)))
    return sorted(plain - handled - refused), limited


def write(path, plain, limited):
    """One line per first letter and per rule, so that a yearly diff stays readable."""
    letters = sorted({name[0] for name in plain})
    lines = [", ".join(json.dumps(name) for name in plain if name[0] == letter) for letter in letters]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write('{\n"defaultAction": "SCMP_ACT_ERRNO",\n"defaultErrnoRet": 38,\n"archMap": [\n')
        fh.write(',\n'.join('  {"architecture": "%s", "subArchitectures": []}' % arch
                            for arch in ("SCMP_ARCH_X86_64", "SCMP_ARCH_AARCH64")))
        fh.write('\n],\n"syscalls": [\n{"action": "%s", "names": [\n  ' % ALLOW)
        fh.write(",\n  ".join(lines) + '\n]},\n')
        fh.write(",\n".join(json.dumps(entry) for entry in limited) + "\n]\n}\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], encoding="utf-8") as source:
        podman_default = json.load(source)
    for which in ("nginx", "tunnel"):
        always, limits = make(which, podman_default)
        write(os.path.join(HERE, which + ".json"), always, limits)
        print("%-11s %d calls allowed, %d rules that depend on the arguments"
              % (which + ".json", len(always), len(limits)))
