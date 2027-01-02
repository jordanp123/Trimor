# WebSWR — rootless Podman deployment

Everything needed to run WebSWR under **rootless Podman** with systemd
[Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)
units: containers become real user services with boot ordering,
restart-on-failure, journald logs and a daily auto-update timer. `install.sh`
does the wiring.

The repo root also ships an equivalent Docker Compose deployment
(`docker-compose.yaml` + `update.sh`). **This directory is the Podman path** —
you want one or the other, not both running at once.

**Changing either deployment?** Change both. `tests/deploy_parity.py` compares
them on every run of the test suite and fails if they drift.

**Why rootless:** the container hardening is identical either way (read-only
rootfs, all capabilities dropped, no-new-privileges, non-root user,
internal-only network for nginx). The gain is that no root-owned daemon is in
the path and **the daily update job stops running as root** — so a compromise of
your git remote or the data pipeline lands as one unprivileged user instead of
root. This stack is an easy rootless fit because it **publishes no ports** (the
tunnel dials out), so there is no bind-below-1024 problem.

Requires **Podman 5+** and cgroups v2. Subuid sizing matters here — see below.

### User namespaces and `/etc/subuid`

Both containers carry `UserNS=auto:size=65536`, so Podman gives **each one its
own private, non-overlapping range of host UIDs**. A process escaping one
container therefore lands in a namespace that doesn't overlap the other
container's — or any other stack's on the same host.

That costs subuids: **containers × size**, i.e. `2 × 65536 = 131072` for this
stack — *twice* the 65536 a distro typically allocates. Check what the deploy
account has:

```sh
grep "^$USER:" /etc/subuid /etc/subgid
```

If it is short, the containers simply fail to start. Widen the range in both
files, then:

```sh
podman system migrate                 # re-map existing containers to the new range
systemctl --user daemon-reload
systemctl --user restart webswr-website.service webswr-cloudflared.service
```

Two related constraints: `APP_UID`/`TUNNEL_UID` in `config.webswr` must be
**below** `size=` (a UID with nowhere to land inside the mapping cannot start —
`install.sh` refuses the install rather than let it fail at 05:00), and if the
host runs several rootless stacks, **each account needs its own non-overlapping
range** (`cat /etc/subuid` to confirm).

> **Status: this is what the project's own server runs.** The Docker Compose
> deployment is maintained alongside it and the two are held in lockstep by
> `tests/deploy_parity.py` (part of `sh tests/run.sh`), which fails the suite if
> a hardening flag, UID, limit, network rule or deploy-script invariant lands in
> one and not the other.

## Layout

```
deploy/
  install.sh                     installs + wires everything (run this)
  quadlet/                       -> ~/.config/containers/systemd/
    webswr-backend.network         internal-only network (nginx: no egress)
    webswr-outbound.network        outbound network (tunnel only, internet only)
    webswr-website.build           builds the site image from the webroot
    webswr-website.container       nginx service
    webswr-cloudflared.container   tunnel service
  systemd/                       -> ~/.config/systemd/user/
    webswr-update.service          the daily refresh
    webswr-update.timer            05:00 + up to 15m jitter, catches up if missed
  bin/
    webswr-update.sh             -> ~/.local/bin/
  seccomp/                       -> ~/.config/webswr/ (the two .json files)
    nginx.json, tunnel.json        the system calls each program may make
    try.sh                         tries both, and the tunnel's network, before they go live
    make_filters.py                makes both from Podman's own list
```

Units are prefixed `webswr-` because Quadlet units are flat and per-user —
generic names would collide with another project's units on the same host.

## Install

```sh
# 1. Webroot: holds config.webswr and (after the first update) the assembled
#    site. The git checkout lives inside it.
mkdir -p ~/webswr && cd ~/webswr
git clone https://github.com/jordanp123/Trimor.git
cp Trimor/config.webswr.example config.webswr    # edit if you want non-stock values

# 2. Install the units, timer and updater
./Trimor/deploy/install.sh
```

Then follow the **Next steps** it prints: create the tunnel-token secret, enable
lingering, list the key(s) allowed to deploy and check the clone you just made
against that list (steps 3 and 4 of [Signed commits](#signed-commits-the-deploy-gate)
— the updater refuses to run without the list), run the updater once (it
assembles the webroot, fetches data, builds and starts everything), and enable
the timer.

`install.sh` is safe to re-run — after editing a unit, pulling a new version, or
moving the webroot. It restarts nothing. Changed units take effect when the
containers restart: `systemctl --user restart webswr-website webswr-cloudflared`.
A changed [filter](#the-system-call-filters) waits for the next nightly run.
Flags: `--yes` to accept the detected webroot, `--base-dir PATH` (or
`WEBSWR_BASE=PATH`) to point elsewhere, `--help` for usage.

**It does the interpolation Quadlet can't.** Quadlet files are systemd units, so
they don't expand `${VAR}`. `install.sh` reads your `config.webswr` once and
writes `APP_UID`, `TUNNEL_UID`, `STACK_NAME` and `SUBPATH` into the units, plus
rewrites the `%h/webswr` placeholder to your real webroot. `config.webswr` stays
the single source of truth for both deployments; nothing is hand-edited.

## Migrating an existing Docker deployment

The safe path, because **two cloudflared connectors on one tunnel token is a
supported HA configuration** and both stacks serve byte-identical content: run
them side by side, verify, then retire Docker. Nothing is destructive until the
last step, and rollback is one command throughout.

**1. Create the deploy user** (leave `/root/webswr` untouched):

```sh
sudo useradd -m -s /bin/bash webswr
sudo loginctl enable-linger webswr
```

**2. Copy — don't move — the webroot:**

```sh
sudo cp -a /root/webswr /home/webswr/webswr
sudo chown -R webswr:webswr /home/webswr/webswr
```

**3. As the new user, move the token into a podman secret and install:**

```sh
sudo -iu webswr
sed -n 's/^TUNNEL_TOKEN=//p' ~/webswr/.env | tr -d '\r\n' \
  | podman secret create webswr-tunnel-token -
podman secret ls
~/webswr/Trimor/deploy/install.sh --yes
# the trust list, then check the checkout against it: steps 3 and 4 of
# "Signed commits" below
systemctl --user start webswr-update.service     # assembles, builds, starts
journalctl --user -u webswr-cloudflared -n 30    # expect a second connector to register
```

Docker keeps serving throughout; traffic simply splits between the two
connectors.

**4. Prove the Podman side is really serving** by stopping Docker briefly:

```sh
cd /root/webswr && sudo docker compose stop
curl -sI https://your.domain/webswr/ | head -1
```

Anything wrong? `sudo docker compose start` restores in seconds.

**5. Enable the timer and remove the root cron line:**

```sh
systemctl --user enable --now webswr-update.timer
sudo crontab -e     # delete the old update.sh line
```

**6. After a few clean days**, retire Docker: `sudo docker compose down` in
`/root/webswr`, then remove the old webroot (and its `.env`, once you are sure
the secret is working).

**Rollback** at any point before step 6: `systemctl --user stop
webswr-website.service webswr-cloudflared.service`, then `docker compose up -d`
in `/root/webswr`. The original webroot, `.env` and cron line are all still
intact — that is why step 2 copies rather than moves.

Two side effects worth knowing: rootless `podman system prune` only touches that
user's own image store, so this stack **stops sweeping other stacks'** stopped
containers the way the host-wide `docker system prune -a` did; and the daily job
no longer runs as root.

## The daily refresh

`bin/webswr-update.sh` is the rootless counterpart of the repo-root `update.sh`:
same `config.webswr` parsing and validation, same logging (start banner,
closing line with exit code, deployed commit + image ids), same fetch ordering
and symlink-guarded copy-back.
It differs only where rootless requires it: there is no `chown`, and the data download
gets its [separate user ID](#the-data-download-is-set-apart) from Podman. It refuses
to run as root. Like `update.sh`, it deploys only commits signed by a key you
have listed — see [Signed commits](#signed-commits-the-deploy-gate).

```sh
systemctl --user start webswr-update.service      # run it now
journalctl --user -u webswr-update -f             # watch
systemctl --user list-timers webswr-update.timer  # when is it next due?
```

Run it directly with `WEBSWR_BASE=/path/to/webroot ~/.local/bin/webswr-update.sh`
if your webroot is not `~/webswr` (the timer needs nothing extra — the unit
carries the path).

**The log** starts a new file every week. `~/webswr/update.log` always leads to the
current one, and earlier ones are in `~/webswr/logs/`, named after their Monday; the
newest 60 are kept. A night adds about 150 lines. For shorter or longer files, set
`LOG_PERIOD` in `config.webswr` to `day` or `month`, which takes effect with the next
run.

```sh
tac ~/webswr/update.log | sed '/=== update run started/q' | tac   # only the latest run
grep -hE '=== (OK|ABORTED|.*NOT UPDATED)' $(ls -tr ~/webswr/logs/*.log) | tail -30 # one line per run
ls ~/webswr/logs                                                  # earlier weeks
```

**The last line of a run** says how it went:

| Last line | Meaning |
|---|---|
| `=== OK …` | Everything is up to date: images, site code and data. |
| `=== DATA NOT UPDATED (exit 3) …` | Images and site code are up to date, and nginx and the tunnel work. The data is still the last good one. A few lines further up, `!! THE DATA WAS NOT UPDATED:` says why. |
| `=== CODE NOT UPDATED (exit 4) …` | New commits were refused or could not be had; the line says which. Images and data are up to date, and nginx and the tunnel work. The site's code is still that of the last commit that worked. **Look into this one**, above all if it says `a commit was refused` or `the history on GitHub was rewritten`. |
| `=== CODE AND DATA NOT UPDATED (exit 5) …` | Both of the above. Only the images are up to date. |
| `=== NGINX NOT UPDATED (exit 6) …` | The tunnel is up to date. nginx is not, and neither are the site's code and data, which are in the same image. The line says why, and adds `no new code` or `no new data` if that failed too. |
| `=== TUNNEL NOT UPDATED (exit 7) …` | The other way round: nginx is up to date, with the site's code and data, except for what the line adds. |
| `=== NGINX AND TUNNEL NOT UPDATED (exit 8) …` | Both of the above, each with its reason. |
| `=== ABORTED …` | The run stopped at something that it can't work around, such as a full disk. Lines with `FATAL` or `Error` say what. The line adds what had not been updated by then, as in `and the code was not updated`. |

In the lines about nginx and the tunnel, `is back on the last image that worked` means that
it runs, and **`it DOES NOT WORK` means that it is down**, so look at that one right away.
`, with a WARNING (line above)` in any but the last means what it says. systemd shows the
job as failed after all but the first (`systemctl --user --failed`), until a run succeeds.

**A new image or filter has to prove itself.** A container can start on it and still
not work, so the script keeps looking: the container has to stay up, and it has to
do its job within a minute. For the site that means answering a request from
another container; for the tunnel, reporting a connection to Cloudflare. If it
doesn't, the last image and [filter](#the-system-call-filters) that worked are put
back and checked in the same way, and the last line of the log says `NGINX NOT UPDATED` or
`TUNNEL NOT UPDATED`. What to know about it:

- **nginx and the tunnel don't wait for each other.** Whatever goes wrong with one, the
  other still gets its update, its check and its way back. That also goes for an image that
  can't be downloaded or built: that container is then left alone and keeps running on what
  it has. A download gets ten minutes, so a registry that never answers can't hold up the
  other one either.
- The log names the container and the reason, and prints its latest messages, each
  behind a `|` so that none can pass for a line of the run itself.
- The last images that worked carry the name `last-good` (`podman images | grep
  last-good`). It moves on only after a new image has passed.
- **It doesn't put back a unit.** If a changed unit is what broke the container, the
  older image fails too, and the log says so. That is why `install.sh` asks you to
  restart the containers while you can watch if it changed one.
- The container that asks the site for a page is thrown away afterwards. It runs the
  image on trial, so it is locked in like the others: no privileges, nothing to
  write to, little memory, the tunnel's filter, and 30 seconds to finish.
- **Restarting the server** starts the images that are in use, or after a failed night
  the last ones that worked. Nothing is built or downloaded, so it doesn't need Docker
  Hub. Only if there is no site image at all, as on a first install, does the site's
  unit build one, which nothing checks.
- If the check itself can't be run, the new image stays, and the log says
  `WARNING … could not be checked`. A new filter then stays on trial: until a check
  succeeds, a later run can still go back to the old one.

**If only the data fails**, the rest goes on. A source may be offline, a check may refuse
a figure, or the download can't be [set apart](#the-data-download-is-set-apart). None of
these is a reason to put off a security update, so nginx, the tunnel and new signed
commits still go live, with the usual checks and the same way back. Nothing of the failed
download is used. The new site image gets the data that the site has now, which the script
takes from the last image that worked and checks again. If that data fails the check, is
older than the repository's or doesn't exist yet, it takes the repository's. If that fails
too, there is nothing to build the site with, so nginx stays as it is and only the tunnel is
updated (`NGINX NOT UPDATED`). The log says which data it was:

```
!! THE DATA WAS NOT UPDATED: the market data could not be downloaded, or was refused. …
data: 1871-2025, downloaded on 2026-12-30 (2 days ago), which the site had already
=== DATA NOT UPDATED (exit 3) 2027-01-01T09:04:11Z; images and site code are up to date ===
```

A night or two of this is usually a source that is down. If the lines above name figures
that changed, look at them: [Once a year](../README.md#once-a-year) says what to do.

Data that isn't updated keeps its date, so once it is more than three days old the page
itself shows a notice that its automatic update has probably stopped.

**If only the code fails**, the rest goes on as well. That is so when a commit fails the
[signature gate](#signed-commits-the-deploy-gate), the history was rewritten, GitHub can't
be reached, or the list of trusted keys is missing or can't be relied on. None of the new
commits is used for anything. nginx, the tunnel and the data are updated with the code that
is live, with the usual checks and the same way back:

```
FATAL: commit 1f0c… is not signed -- refusing to deploy
!! no new code in this run: a commit was refused. It goes on with the commit that is live, 634c…
…
!! THE CODE WAS NOT UPDATED: a commit was refused. The site stays on commit 634c…
=== CODE NOT UPDATED (exit 4) 2027-01-02T05:04:11Z: a commit was refused; images and data are up to date ===
```

- **The page doesn't show this**, because its data is fresh. Only the log and systemd do.
- **It stays that way** every night until the repository is in order again. A signed commit on
  top of a refused one doesn't help; the refused one has to go.
- **"The commit that is live"** is the last one with which the site was seen to work. The
  script notes it in the checkout (`git -C ~/webswr/Trimor show-ref --verify refs/webswr/live`) and
  takes its files from git's own store. Changes in the checkout that were never committed
  aren't part of it.
- **The run still stops** (`ABORTED`) if there is no such commit: before the first successful
  run, or after the checkout was deleted or cloned anew. Then nothing here has passed the gate
  and been seen to work, so there is nothing to go on with.
- **A download of commits** gets three minutes and 64 MB, so that nobody can hold the run up
  with one that never ends or fills the disk. This repository has about 2 MB. If your fork
  has more, raise `ulimit -f` in both update scripts.

Every run also logs how long ago the nginx base image was last rebuilt. That
normally happens weekly, so once it is more than 30 days the line becomes a
`WARNING` and the closing line repeats it: the image has probably moved
or been retired, and pulling it no longer brings security fixes. The deploy
itself carries on. The warning only goes to the log, because the public page is
no place to announce it, so look now and then:

```sh
grep -E 'base image|=== (OK|ABORTED|.*NOT UPDATED)' ~/webswr/update.log | tail -2
```

A commit by itself never changes the installed script, units or filters. When one
changes anything in `deploy/`, re-run `install.sh` once that commit has been
deployed. If it changed a unit, restart the containers while you can watch. If it
changed a filter, [try it first](#try-them-then-switch-them-on).

**Undoing a commit** works the same way: revert it, sign and push that, and let the
nightly job bring it. If it touched `deploy/`, re-run `install.sh` afterwards. The
installed script uses `tools/set_apart.py` and `tools/only_data.py` from the checkout, so
after undoing the commits that added those, every run ends in `ABORTED` until you have
re-run `install.sh`. The site stays up meanwhile.

### The data download is set apart

The download scripts read web pages and a workbook from the internet, the only
untrusted input on this server. They therefore don't run as the deploy account but
under a user ID of their own: number 60000 of the extra IDs that `/etc/subuid` gives
the account for its containers, which neither container uses. That ID has no
privileges and owns only a throwaway folder in `/tmp`. It also runs in a process space
of its own, made by `tools/set_apart.py`: it sees no other process, and when it ends,
the kernel ends everything it started.

- **It can't reach** the tunnel token, the list of trusted keys, the update script, or
  anything else that only the deploy account may read or change.
- **It can't make** a namespace. In one of those it would be root and reach parts of the
  kernel that are closed to it otherwise, which many kernel break-outs need.
- **It still can reach** the internet, your local network, services on the server itself
  such as SSH, and files that every user of the server may read.
- **Before anything is downloaded**, the script checks that the separation works. If
  it doesn't, there is no download, and the run goes on [without new
  data](#the-daily-refresh).
- **It can't hold up the run.** Each of the two scripts has eight minutes, and is ended
  with everything it started if it takes longer.
- **Before anything is published**, the files are copied to a folder the download can't
  enter, and `tools/only_data.py` checks that those copies hold data and nothing else.
  Two of them run as scripts in every visitor's browser. It also compares the figures
  with the committed ones once more, since a download that somebody has taken over would
  skip its own checks, and the date in the files must not lie ahead, or the page could not
  tell later that its data is old. The findings stand just above the closing line of the
  log, for example `data: 1871-2025, checked again after the download`.

The Docker `update.sh` does all this too, except for the check before the download.

This needs no setting up, and no more IDs than the containers need already. Every run
logs `data download: set apart, under user ID 60000`. If something is wrong, the log
can say one of these. In each case the run went on without new data, and nothing of the
download was published:

| Message | Meaning |
|---|---|
| `could not be given a user ID and process space of its own` | `podman unshare`, `tools/set_apart.py` or `setpriv` failed; the line above says why. Check the account's line in `/etc/subuid` and `/etc/subgid`, and run `podman system migrate` if you changed one. |
| `chown: … Invalid argument` | The same: the account has fewer than 60000 extra IDs. |
| `the data download could read …` | That file or a folder above it is open to other users. `chmod 750 ~` and `chmod 700 ~/.config/webswr` close them. |
| `already runs under ID 60000` | Another container of this account uses that ID. Change `APART_ID` in `deploy/bin/webswr-update.sh`. |
| `holds something other than data` | The download produced a file it never should. Find out why before the next run. |
| `holds other figures than it should` | The download let figures through that its own checks should have refused (the lines above name them). Treat it like the one above. |
| `it took longer than 480 seconds` | A source sends its data very slowly, or a script hangs. Look again after the next run. |
| `the data that the site has now can't be used` | Said only when there is no new data. The reason follows, and the run used the repository's data instead. |

## The tunnel's network

The tunnel needs the internet, and nothing else outside its container but nginx. On an
ordinary network it could also connect to this server (Podman shows it to containers as
`169.254.1.2`, with SSH and everything else that listens on all addresses) and to every
machine on your local network. On `webswr-outbound` it can't: all private addresses are
routed to an address nobody has. So whoever takes over cloudflared can't go on from there.

**If the same tunnel also carries other services** of this server or your local network,
they would stop working. In the Cloudflare dashboard, the tunnel's public hostnames
should all point to `http://website:8080` (or `http://WebSWR:8080`).

Earlier versions had a network called `webswr-egress`. To switch, once the commit that
brings the new one has been deployed:

1. Install the new units, and make the network. Nothing restarts yet:

   ```sh
   ~/webswr/Trimor/deploy/install.sh --yes
   systemctl --user start webswr-outbound-network.service
   ```

2. Try it with a second copy of the tunnel, which takes a minute or two:

   ```sh
   ~/webswr/Trimor/deploy/seccomp/try.sh
   ```

   It should say `it leads to the internet`, `it doesn't lead to this server` and, in
   the end, `Both programs work with these filters and networks`.

3. Switch. This interrupts the site for a few seconds, like every nightly run:

   ```sh
   systemctl --user restart webswr-cloudflared
   ```

   Do this right away, or go back as below. Otherwise the next nightly run does it, and
   that can't put an older unit back.

To go back, until `install.sh` is run again:

```sh
sed -i 's/webswr-outbound/webswr-egress/' ~/.config/containers/systemd/webswr-cloudflared.container
systemctl --user daemon-reload
systemctl --user restart webswr-egress-network webswr-cloudflared
```

For that, the old `webswr-egress.network` stays in `~/.config/containers/systemd/`. It
does no harm there, and the nightly clean-up removes the network itself. If making the
new network fails because its addresses are `already used`, pick others in
`deploy/quadlet/webswr-outbound.network`.

## The system-call filters

Containers share the host's kernel, so a flaw in the kernel is the usual way out
of one. A program reaches the kernel only through system calls, and Podman
already refuses those that no ordinary container needs. The two files in
`seccomp/` go further: each lists what *its* program may call, which is Podman's
own list minus more than 100 calls that nginx or cloudflared never makes, and a
dozen others are limited to the forms they use. The most important effects:

- **Neither can create a namespace.** Inside one of its own, a program is "root"
  again and can reach the firewall and driver code where many kernel break-outs
  start.
- **nginx can't open a connection**, to anything. It only answers. That holds
  even if the network settings were wrong.
- **No new programs.** No memory can be writable and runnable at once, or made
  runnable later. The few folders a program can write to are mounted `noexec`, and
  programs that exist only in memory are refused. So whoever takes over nginx has to
  make do with what its image holds: a shell and its small tools. One gap needs
  [a setting on the server](#one-setting-for-the-server-itself).
- Mounting, the kernel's key store, looking into other programs, most commands to
  devices, and the rarer kinds of sockets are refused as well.

It is a second line of defence, not a replacement for kernel updates: a flaw in a
call that the program does need stays open until the host is patched.

The filters in use are in `~/.config/webswr/`, outside the webroot and the checkout,
and only `install.sh` brings new ones there, so a commit alone can't change them. A
new one waits beside the one in use until the next update run. That run puts it in
force, because it also checks the container and can put the old one back. (The Docker
deployment reads them from the webroot instead; see the end of the next section.)

### Try them, then switch them on

Do this the first time, and again whenever the files change. The commit that
contains them has to be on the server already.

1. Try them. This starts a second copy of both containers with the filters, checks
   that both work and that the filters really refuse things, and removes the
   copies. It takes a minute or two and doesn't touch the live containers.

   ```sh
   ~/webswr/Trimor/deploy/seccomp/try.sh
   ```

2. If it ends with "Both programs work with these filters and networks", install them. Nothing
   restarts yet:

   ```sh
   ~/webswr/Trimor/deploy/install.sh --yes
   ```

3. The next nightly run puts them in force, with the restart it does every night
   anyway. To have it now instead, start that run yourself:

   ```sh
   systemctl --user start webswr-update.service
   ```

   Afterwards, read the end of the log. You want `running and working` twice, then
   `=== OK` (or `=== DATA NOT UPDATED`, which has nothing to do with the filters):

   ```sh
   grep -E 'new system-call|running and working|FATAL|WARNING|=== (OK|ABORTED|.*NOT UPDATED)' ~/webswr/update.log | tail -5
   ```

4. Check that they are in force. The first command should list the two `.json` files
   and nothing that ends in `.new` or `.before`. The next two should each show one
   of those names, and the last one should say `Function not implemented`:

   ```sh
   ls ~/.config/webswr
   podman inspect WebSWR --format '{{.HostConfig.SecurityOpt}}'
   podman inspect cloudflared-tunnel-WebSWR --format '{{.HostConfig.SecurityOpt}}'
   podman exec WebSWR unshare -U true
   ```

**The Docker deployment** has nothing to install: the `update.sh` run that brings a
new or changed filter also puts it in force, checks it, and goes back if need be. It
tries a filter that failed again every night, until a commit changes it. Do the very
first run that brings filters by hand and watch it, because the script that can go
back only takes over in the run after it.

### If a container doesn't work with its filter

A refused call fails with `Function not implemented`, and the program usually logs
that. The update run has then gone back to the old filter already, and stays with it
until `install.sh` brings another. To do without a filter of its own and go back to
Podman's, put a `#` in front of `SeccompProfile=` in the installed unit
(`~/.config/containers/systemd/webswr-website.container` or
`webswr-cloudflared.container`), then:

```sh
systemctl --user daemon-reload
systemctl --user restart webswr-website webswr-cloudflared
```

That lasts until `install.sh` is run again. If a new version of either program
really does need another call, take it off the list in `make_filters.py`, make the
files again as below, and commit them.

### Once a year: make them again

Now and then Podman stops allowing a call, usually because of an attack. The two
files don't notice that by themselves. Podman's current list is
`/usr/share/containers/seccomp.json` on any machine that has a recent Podman. Copy
it to where you work on the repo if that is another machine, and in your checkout
run, with the path to that copy:

```sh
python3 deploy/seccomp/make_filters.py /usr/share/containers/seccomp.json
git diff deploy/seccomp      # calls that are gone are fine; read any that are new
python3 tests/seccomp_test.py
```

Commit the result, and once it is on the server go through the four steps above.

### One setting for the server itself

"No new programs" has one gap that a filter can't close. Every program may open its own
memory as a file, `/proc/self/mem`, and Linux lets it write there even where that
memory is read-only, its own code included. Debuggers need this. Nothing in these
containers does, but it is a setting of the whole server, so `install.sh` leaves it
to you. Everything works without it.

See what your server allows now. This takes one byte of its own read-only memory and
writes the same byte back, so it changes nothing:

```sh
python3 -c '
import os
at = next(int(line.split("-")[0], 16) for line in open("/proc/self/maps") if " r--p " in line)
mem = os.open("/proc/self/mem", os.O_RDWR)
byte = os.pread(mem, 1, at)
try: os.pwrite(mem, byte, at); print("open")
except OSError: print("closed")'
```

If it says `open`, add `proc_mem.force_override=ptrace` to the kernel's boot options.
How depends on the system. Two common ones:

- **Debian, Ubuntu:** in `/etc/default/grub`, add it inside the quotes of
  `GRUB_CMDLINE_LINUX_DEFAULT`, with a space before it. Then run `sudo update-grub`.
- **Fedora, RHEL:** `sudo grubby --update-kernel=ALL --args=proc_mem.force_override=ptrace`

It takes effect when the server restarts, so do that when it suits you, and run the
test again: it should say `closed`. Debuggers still work. If it still says `open`, the
kernel is too old to know the setting (6.12 does, and so do some older ones), and it
does no harm there.

## Signed commits (the deploy gate)

The nightly job deploys whatever is on the repo's branch, so without a check a
stolen GitHub login would reach every visitor by the next morning. Both update
scripts therefore refuse to deploy a commit unless it is **signed by a key you
listed on the server**. Someone holding your GitHub account can push code, but
they cannot produce that signature: the private key never leaves the machine
you commit from, and the server only ever holds the public half.

On every run, before anything else is touched:

- The trust list is `~/.config/webswr/allowed_signers` for the account the job
  runs as (`/root/.config/webswr/allowed_signers` for the Docker `update.sh`).
  It lives outside the webroot and the checkout, so no commit — signed or not —
  can edit it, and the script refuses one that another user could write.
- **Every** commit between the deployed one and the new tip must verify, not
  just the tip. A foreign commit stays refused even after a signed one lands on
  top of it — say, after you pulled it down without noticing.
- A first clone made by the updater is verified at its tip before it becomes
  the checkout.
- A rewritten history (a force-push) is refused outright.
- Only SSH signatures count. Git doesn't get to start another program on any other
  kind, GitHub's own on commits from its web editor included.
- On any refusal the checkout stays where it is, and `update.log` names the commit
  and the reason. The run goes on [with the code that is live](#the-daily-refresh), so that
  nginx and the tunnel still get their updates, and ends in `CODE NOT UPDATED`. A run with
  nothing new to deploy refreshes the market data and rebuilds as usual.

Setting it up has three parts: a signing key where you commit, a trust list on
the server, and the gated update script. Steps marked **signing machine** run
where you make your commits. Everything else runs **on the server, as the
account that runs the stack**: the one where `podman ps` lists the WebSWR
containers (root, for the Docker `update.sh`). The server steps need no
`sudo`: they all work inside that account's own home directory, and a folder
created there with `sudo` would belong to root and lock the account out of it.

### 1. Sign your commits (signing machine)

Make a dedicated SSH key, used only for signing. A passphrase is optional; with
one, git asks for it on each commit.

```sh
ssh-keygen -t ed25519 -C "WebSWR commit signing" -f ~/.ssh/webswr_signing
```

Then, inside your checkout of the repo, turn signing on for this repo only:

```sh
git config gpg.format ssh
git config user.signingkey ~/.ssh/webswr_signing
git config commit.gpgsign true
```

Every commit you make here is now signed automatically. Only the `.pub` file
ever needs to leave this machine; never copy `~/.ssh/webswr_signing` (the file
without `.pub`) anywhere.

Optionally, let git check your own signatures, so you can confirm a commit is
signed before you push it (`>>` appends, so an existing `allowed_signers` file
keeps its other keys):

```sh
printf 'webswr-signer namespaces="git" %s\n' "$(cat ~/.ssh/webswr_signing.pub)" >> ~/.ssh/allowed_signers
git config gpg.ssh.allowedSignersFile ~/.ssh/allowed_signers
git log --show-signature -1
```

### 2. Build the trust-list line (signing machine)

```sh
printf 'webswr-signer namespaces="git" %s\n' "$(cat ~/.ssh/webswr_signing.pub)"
```

It prints one long line. Copy all of it:

```
webswr-signer namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA…(the rest of the key)… WebSWR commit signing
```

- `webswr-signer` is only a label. Git doesn't match it against anything, so
  there is no need to put your email or name in it.
- `namespaces="git"` limits the key to signing git commits.
- The key is the public half, so it is safe to paste into a terminal or a file.

### 3. Create the trust list (server)

```sh
mkdir -p ~/.config/webswr && chmod 700 ~/.config/webswr
```

Replace `PASTE-THE-LINE-HERE` with the line from step 2, keeping the single
quotes around it:

```sh
echo 'PASTE-THE-LINE-HERE' > ~/.config/webswr/allowed_signers
chmod 644 ~/.config/webswr/allowed_signers
cat ~/.config/webswr/allowed_signers
```

`cat` should print exactly one line, starting `webswr-signer namespaces="git"
ssh-ed25519`. To trust more than one signer, add one line per key with `>>`
(`echo '…' >> ~/.config/webswr/allowed_signers`); a second `>` would replace
the list rather than add to it. Deploying
commits that someone else signs (the upstream repo rather than your own fork,
say) means listing *their* public key; deploying from a fork whose commits you
sign yourself keeps you in control of who can deploy.

### 4. Check the list against the checkout (server)

This asks git whether the commit currently checked out passes, using the same
list the update script will use:

```sh
git -C ~/webswr/Trimor -c gpg.ssh.allowedSignersFile="$HOME/.config/webswr/allowed_signers" verify-commit HEAD
```

| You see | Meaning |
|---|---|
| `Good "git" signature for webswr-signer with ED25519 key …` | Everything matches. |
| `Good "git" signature with ED25519 key …` then `No principal matched.` | The commit is signed, but by a key that isn't in your list. Redo steps 2 and 3. |
| No output at all | The commit is not signed. |

The paths above are the standard layout. If yours differs, `systemctl --user
cat webswr-update.service | grep WEBSWR_BASE` shows your webroot (`%h` means
your home directory), and the checkout is the `CHECKOUT_DIR` named in its
`config.webswr`.

### 5. Turn the gate on

**An existing deployment**, where the update script installed on the server
predates the gate:

1. Push a signed commit that contains this version. The installed script has no
   gate yet, so the nightly run deploys it as usual (or start one now with
   `systemctl --user start webswr-update.service`). Once
   `git -C ~/webswr/Trimor log -1 --oneline` shows that commit, it has arrived.
2. Do steps 3 and 4 on the server. If step 4 prints nothing, that commit was
   made before signing was set up. That is harmless here, since commits already
   on the server are never rechecked, but make sure your next one is signed.
3. Install the new update script, and confirm it is the one in place (any
   number above 0 means it is):

   ```sh
   ~/webswr/Trimor/deploy/install.sh --yes
   grep -c 'signed-commit gate' ~/.local/bin/webswr-update.sh
   ```

4. Run it once and read the result:

   ```sh
   systemctl --user start webswr-update.service
   grep -E 'signed-commit gate|FATAL|=== (OK|ABORTED|.*NOT UPDATED)' ~/webswr/update.log | tail -3
   ```

   You want `signed-commit gate: no new commits; staying at …` followed by
   `=== OK`. "No new commits" is correct: the commit you pushed was deployed in
   step 1. From your next push on, the line reads `1 new commit(s), all signed
   by a trusted key`.

**A fresh install:** follow [Install](#install), and do steps 3 and 4 before the
updater's first run. Step 4 is not optional here. The gate takes whatever is
already checked out as its starting point and verifies every commit after it,
so the clone you made by hand must show `Good "git" signature for …` before it
is ever deployed.

**The Docker `update.sh`** runs from the checkout, so its gate goes live on the
first run after it pulls this version, with no install step. Do steps 3 and 4
as root before that run.

### If a run says FATAL

The site keeps running on the last code that passed, and the last line says
[how far the run got](#the-daily-refresh). The `FATAL` line in `update.log` says why:

| Message | Fix |
|---|---|
| `no trusted-signer list at …` | The file isn't in this account's home: the wrong account, or a typo in the path. |
| `belongs to another user` or `is writable by other users` | Recreate the list as the account that runs the stack (step 3, without `sudo`). |
| `git X.Y cannot verify SSH commit signatures` | The server's git is older than 2.34. Upgrade it. |
| `ssh-keygen (OpenSSH) is required` | Install the OpenSSH client package. |
| `commit … is not signed` | That commit was made without signing (step 1), or in GitHub's web editor. |
| `commit … is signed by a key that is not in …` | Signed, but not by a listed key. Check the line from step 2, or whose commit it is. |
| `upstream no longer contains the deployed commit` | The history was rewritten (a force-push). Find out why before deploying anything. |
| `GitHub could not be reached, or what it sent could not be stored` | The line above has git's own message. Look again after the next run. |
| `the download from GitHub was cut off after 3 minutes` | The same, or somebody has pushed something very large. |
| `the checkout's branch has no upstream to deploy from` | The branch was renamed or deleted on GitHub. If that wasn't you, treat it like rewritten history. |
| `no commit from this checkout has been live yet` | The run stopped. Nothing has passed yet that it could go on with: fix what the line above it says. |

**If you don't know a refused commit**, somebody else can push to your repository. Change
your GitHub password, look through its sessions, tokens and deploy keys, and then take the
commit out: `git push --force-with-lease` the last one you know. The server accepts that as
long as the commit its checkout is on is still in the history, and the next run is a normal
one again.

### Deploying a commit you didn't sign, on purpose

A GitHub web edit or a merged pull request isn't signed by your key. Inspect it,
then move the checkout past it by hand; later runs only verify commits after
that point.

```sh
cd ~/webswr/Trimor && git fetch && git log -p HEAD..@{u}   # read what you are accepting
git merge --ff-only <commit>
```

It goes live with the next run that gets through the gate. A run that doesn't, because
GitHub is offline or yet another commit is refused, stays with the one that was live before.

## The tunnel token

The Docker deployment keeps the token in `.env`. The Podman units read a
**podman secret** instead, injected as `TUNNEL_TOKEN` at container start — the
same variable cloudflared already reads, so nothing about its consumption
changes.

What this actually buys, stated honestly:

- The token **leaves the deploy directory**. It is no longer in the webroot, the
  build context, a backup of either, or in any unit file — the realistic ways a
  secret in a project directory escapes.
- Rotation and inventory become managed operations (`podman secret ls`,
  `inspect`, `rm`) instead of hand-editing a dotfile.
- `webswr-update.sh` fails fast with instructions if the secret is missing,
  rather than letting the tunnel container fail to start later.

What it does **not** buy: podman's default secret driver stores secrets
base64-encoded in the user's container storage — **not encrypted**. Anyone who
can read that user's files (or is root) can still recover the token. This is
better scoping and hygiene, not encryption at rest. For real at-rest protection,
point podman at an external driver (e.g. `pass` or a KMS).

**Rotation** — after issuing a new token in the Cloudflare dashboard:

```sh
podman secret rm webswr-tunnel-token
printf '%s' 'NEW-TOKEN' | podman secret create webswr-tunnel-token -
systemctl --user restart webswr-cloudflared.service
journalctl --user -u webswr-cloudflared -n 20
```

Always `printf '%s'`, never `echo`: a trailing newline is stored verbatim and
cloudflared rejects the token with a confusing auth error.

## Verifying the isolation actually holds

The architecture's central claim is that **nginx has no route off the host** —
it can answer the tunnel and nothing else. That is worth proving rather than
assuming, especially after a migration (the rootless network stack is netavark,
not Docker's bridge, so an earlier check doesn't carry over).

Two things hold it back: its network has no way out, and
[its filter](#the-system-call-filters) refuses to open connections at all. The
filter would hide a mistake in the network, so the network is tested from a
throwaway container beside nginx that doesn't have the filter.

A bare "did it fail?" check is not enough: a probe that never ran produces the
same non-zero exit as a blocked one. So this runs a **positive control first**
(the site's port, which must succeed) and reports elapsed seconds for both. It
also targets raw IPs rather than names — that keeps DNS failure from
masquerading as a routing failure, and leaves nothing for a terminal to mangle
into a markdown link.

```sh
SITE=$(podman inspect WebSWR --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
podman run --rm --network webswr-backend --entrypoint sh localhost/webswr-website:latest -c 'S=$(date +%s); nc -z -w3 "$1" 8080; A=$?; M=$(date +%s); nc -z -w3 1.1.1.1 443; B=$?; E=$(date +%s); echo "site(control): exit=$A in $((M-S))s | internet: exit=$B in $((E-M))s"' sh "$SITE" 2>&1

# ...while the site itself keeps serving through the tunnel:
curl -sI https://your.domain/webswr/ | head -1
```

Reading the result:

| site (control) | internet | verdict |
| --- | --- | --- |
| `exit=0` | `exit=1` in 0s | **Pass, strongest form** — no route exists, so the kernel refused immediately (`ENETUNREACH`) and no packet was sent |
| `exit=0` | `exit=1` in ~3s | **Pass** — packets were emitted and silently dropped downstream |
| `exit=1` | anything | **Void** — the probe couldn't even reach the site, so the second column means nothing |
| anything | `exit=0` | **Fail** — nginx's network has a route off the host |

That tests the network. To see that nginx itself is on that network and no other,
count the routes its container has. It should say `1 route(s), 0 to the internet`:

```sh
podman exec WebSWR awk 'NR > 1 { n++; if ($2 == "00000000") d++ } END { print n+0 " route(s), " d+0 " to the internet" }' /proc/net/route
```

The tunnel's network is the other way round: it must lead to the internet, but not to
this server. [`try.sh`](#the-tunnels-network) tests that, with Podman's default network
for comparison.

And the filter: from inside nginx's container not even its own port can be
reached. This should end in `Function not implemented`:

```sh
podman exec WebSWR wget -q -O /dev/null http://127.0.0.1:8080/
```

Worth re-running whenever Podman, the host kernel, or the network config
changes. A few more one-liners for the same reason:

```sh
podman inspect WebSWR --format '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}'
podman top WebSWR huser user            # host UID vs in-container UID (UserNS mapping)
podman secret ls                        # the token exists and is dated
systemctl --user list-timers webswr-update.timer
```

**Host hygiene** for a machine running several service accounts: keep the deploy
account's home unreadable by its siblings (`chmod 750 /home/webswr`), and note
that only their owner can read the update logs (0600), for the same reason.

## Gotchas

- **Tunnel DNS name.** Compose resolved the site as both `website` (service
  name) and `WebSWR` (container name). `webswr-website.container` sets
  `NetworkAlias=website` so both keep working — point your tunnel's ingress rule
  at one of them on port 8080 (e.g. `http://website:8080`).
- **Rootless `--cpus`** needs cgroups v2 CPU delegation. If the container fails
  to start citing cgroups, drop `--cpus=1` from `PodmanArgs=`; the memory and
  pids limits work regardless.
- **Leave `AutoUpdate=` out of these units.** The updater already pulls the tunnel
  image every night, and it checks that the tunnel works on it and goes back if
  not. `podman auto-update` and its timer would swap the image without any of
  that. They touch only containers whose unit has that line, so you can still use
  them for others under the same account.
- **The `.build` unit** exists so a cold `systemctl --user start
  webswr-website.service` works without a manual build. Once there is an image it does
  nothing (systemd calls it "skipped"), so a restart of the site doesn't pick up changed
  files: run the updater for that. The updater rebuilds the same tag with `--pull` each
  morning, which is what keeps the nginx base image patched for as long as upstream keeps
  rebuilding it (the updater warns when that stops — see
  [The daily refresh](#the-daily-refresh)).
- **SELinux** (Fedora/RHEL): these units mount no host volumes, so the usual
  `:z`/`:Z` relabeling issue does not arise.
- **Rootful Podman** works too: put the units in `/etc/containers/systemd/`, use
  `systemctl` without `--user`, and adjust the updater (it refuses to run as
  root as shipped). You keep the systemd integration but lose the rootless
  benefit that motivates this setup.

## Just want it running?

`podman-compose up -d` will usually run the repo's `docker-compose.yaml`
unchanged. That is the quickest path; this directory is the more idiomatic,
systemd-native destination. (`podman compose`, with a space, often hands the work
to `docker-compose`, and that can't pass the system-call filters on to Podman: the
containers then don't start.)
