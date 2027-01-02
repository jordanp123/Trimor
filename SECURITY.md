# Security

WebSWR is built to be safe even when a user is **actively hostile** — trying to
inject code, crash the page, or exhaust the browser. This document describes the
threat model, the properties that make the design safe, and the specific
mitigations in the code.

## Threat model

WebSWR is a **static, client-side application**. There is no backend, no
database, no authentication, and the app ships **no fetch/XHR/WebSocket code**
— nothing the user enters is ever transmitted. That removes most of the usual
web attack surface outright:

- No server-side code → no SQL injection, no RCE, no auth bypass, no SSRF.
- No network code in the app → no API to abuse, no data exfiltration by the
  app, and CSP blocks every cross-origin request as a backstop.
- No accounts or cookies of ours → no session/CSRF issues.

The realistic attacker is therefore someone who crafts a **malicious share link**
and gets a victim to open it, hoping to (a) run script in the victim’s browser
(XSS) or (b) hang/crash the victim’s browser (client-side DoS). The only
attacker-controlled input channel is the **URL hash** (the “Copy link” state).
Everything else is the user’s own typed input.

## What makes it safe

**No dynamic code execution, no HTML injection.**
There is no `eval`, no `new Function`, no `setTimeout`/`setInterval` with string
arguments, and no `innerHTML` / `outerHTML` / `insertAdjacentHTML` /
`document.write` anywhere in the runtime code. All DOM is constructed with
`createElement` and `textContent`; the only HTML in the document is the static
shell and Help text, which contain no user data. (Verified by grep; a regression
would show up immediately.)

**Strict Content-Security-Policy**, sent as a header by the deployment (see
Deployment), with a `<meta>` copy in `index.html` for hosts that send none:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self';
object-src 'none'; child-src 'none'; base-uri 'none'; form-action 'none';
frame-ancestors 'none';
```

`frame-ancestors` is in the header only: browsers ignore it in a `<meta>`
policy (and log an error saying so on every load), so the copy in `index.html`
leaves it out.

- `script-src 'self'` with **no `'unsafe-eval'`** — even if an injection were
  found, the browser would refuse to run eval’d script. (The header policy also
  blocks all inline script except a per-request nonce; see Deployment.)
- `connect-src 'self'` — every **cross-origin** `fetch`/XHR/WebSocket is
  blocked. Same-origin is allowed solely so the hosting CDN's bot-detection
  beacon (a POST to `/cdn-cgi/*`, answered at the edge) can work for
  security/WAF purposes; the app itself contains no network code, and the
  origin server rejects every non-GET/HEAD request with a 405.
- `frame-ancestors 'none'` — cannot be framed (clickjacking). Header only, as
  above; a copy served from a host that sends no CSP header has no framing
  protection, which is the hosting operator's to add.
- `base-uri 'none'`, `form-action 'none'`, `object-src 'none'` — close common
  bypasses.

**Zero runtime dependencies.** There is no `node_modules`, no bundler, no CDN,
no web fonts — nothing in the supply chain to be compromised. The only scripts
are first-party and same-origin, so Subresource Integrity is unnecessary. The
Web Worker loads its modules with `importScripts` of same-origin files only.

**Untrusted input (the URL hash) is parsed defensively.**
`atob` → `decodeURIComponent` → `JSON.parse` all run inside a `try/catch`; a
malformed hash is silently ignored. The parsed object is consumed against a
**whitelist** of known input ids; values are written only to form fields
(`input.value`, which never executes) and coerced to numbers for the engine.
There is **no recursive merge** of the parsed object into anything, so
`__proto__`/`constructor` payloads cannot pollute prototypes. Only plain
strings, numbers and booleans are read; any other value counts as absent, and a
row that isn't a list is skipped. (An object whose `toString` isn't a function
makes `String()` throw, and once stopped the restore partway: every later field
and all income/expense rows were silently dropped. Random hostile links hit
that 14 times in 100.)

**Unknown choice values are put back to the default.** A value a dropdown
doesn't offer used to leave it blank while the run fell back to a default
nobody could see: strategy `"x"` hid the spending field and ran constant-dollar
on an amount the reader couldn't see, under a "100%" headline. The restore now
resets any such value to the field's default, so the field shows what runs;
`validate()` refuses a strategy it has no panel for; and `tests/select_parity.py`
keeps the allowed values equal to the `<option>`s in `index.html`.

**Monte Carlo can't be cherry-picked through a link.** A link carries the seed
and the trial count, and at 100 trials a link's author could try seeds until a
small run looked good (a plan whose rate is 80.4% showed 93%). At least 2,000
trials run whatever a link asks, and every Monte Carlo rate shows its 95%
margin beside it, on screen and in the printed report.

**Out-of-range numbers are refused, not run.** A share link is not only an
injection or DoS channel: it can also carry numbers that make a failing plan
look safe. Run as typed, a negative fee, a negative spending ceiling, a negative
withdrawal rate or a 250% guardrail cut each produced a "100%" success rate, and
a 200%/−100% allocation ran as a leveraged portfolio. `validate()` therefore
checks every engine input that is in use against its meaningful range
(allocations, fees, tax, each strategy's parameters, floor and ceiling, fixed
inflation, block length) and refuses the run with a message naming the field —
never clamping silently, so what runs is always what is on screen. Income and
expense rows are held to the same rule: a negative amount (a link's −$5,000
pension once ran as +$5,000 of income), a missing or fractional year, or a last
year before the first is refused, naming the row. A blank or unreadable
spending figure is asked for rather than run as $0. As a last line
of defence the engine fails any year whose arithmetic is not a number, so a
`NaN` can never be scored as "survived".

## Denial-of-service bounds

Because everything is client-side, a “DoS” can only target the visitor’s own
browser — but a hostile link could still try to hang or OOM it. Every value
derived from untrusted input is bounded **before** it can size a loop or an
allocation:

| Vector | Bound | Where |
|---|---|---|
| Income / adjustment rows | ≤ **50** each | `applyState` slices the arrays |
| Retirement length (N) | ≤ dataset length (155 years with data through 2025; one more each year) | `validate()` + clamp in `buildParams` |
| Starting portfolio | finite, ≤ $10T | `validate()` (rejects `Infinity`) |
| Monte Carlo trials | ≤ **200,000** (and ≥ 2,000, against cherry-picked seeds) | `clampTrials` **and** a hard cap inside `mc.run` |
| Money-field comma formatting | ≤ **40** characters; longer is left as typed (the separator regex is quadratic: 32,001 digits froze the page for 8.8 s per field) | `formatMoneyValue` |
| Monte Carlo a share link may start on its own | ≤ **3,000,000** trial-years (trials × years) | `LINK_MC_BUDGET` in `run()` |
| Bisection solvers | ≤ **40** iterations, capped in the engine (28–30 by default, 18–22 for Monte Carlo) | `solveSpending`, `solveGuardrail` |

The caps are applied in **two independent layers** (the UI and the engine), so
the compute core stays safe even if it’s ever called directly. The heaviest run
the engine allows (200,000 trials × 155 years) was measured at about 52 s and
2.4 GB, enough to kill a phone tab, so a share link cannot start it by itself:
opening a link runs Monte Carlo automatically only up to 3,000,000 trial-years
(about 250 MB measured), and anything heavier waits for the reader to start it.

These bounds are exercised by an automated test: `tests/security_test.js` loads
the whole app with a hostile hash (100,000 income rows, `years: 1e9`,
`initialValue: 1e400`, `trials: 1e9`) and asserts the app neither hangs nor
renders bogus results. `tests/fuzz_links.py` adds 41 more hostile links, each a
fresh page load: five hand-built worst cases (every field poisoned, null, 5,000
digits long or the wrong type, and the exact shape of the half-applied-restore
bug) plus a seeded random batch. Each must be refused or run cleanly, leave no
dropdown blank, and restore completely: every row that is a list becomes a row,
and every plain value reaches its field (money fields, which the page reformats
with commas, aside). Run against the code before the restore fix, 24 of the 41
fail. Run it all with `sh tests/run.sh`.

## Privacy

- No telemetry, analytics, cookies, or fingerprinting.
- The only browser storage used is `localStorage["swr-theme"]` (light/dark).
- “Copy link” encodes your scenario into the URL hash so you can bookmark/share
  it. **That link contains your financial inputs** — share it deliberately. The
  hash is never sent anywhere by the app (there is no network code); it only
  matters if *you* paste the link somewhere.
- `<meta name="referrer" content="no-referrer">` avoids leaking the URL via the
  Referer header on any navigation.

## Out of scope

- **Hosting.** The security of the static host/CDN that serves the files
  (TLS config, access control, integrity of the deployed bytes) is the operator’s
  responsibility. See Deployment.
- **The data pipeline** (`tools/fetch_data.py`, `tools/fetch_cape.py`) never
  runs in the browser app — it runs on the host (the developer’s machine or a
  server-side cron) before the image is built. It fetches only pinned public
  sources over certificate-verified HTTPS with redirects refused and response
  sizes capped, validates the parsed numbers against independent anchors,
  writes atomically, and exits non-zero on any doubt — so nothing of a failed
  fetch is published, and the site keeps its last-known-good data. Because the
  data reaches visitors with no person in the loop, it also refuses any change
  to figures it has already shipped (every series, and the CAPE history) until
  an operator reviews and accepts it: a source that rewrote the past — by
  mistake or because someone got into it — would otherwise bend every result.
  One figure may move: real estate in the newest year shipped, an estimate that the
  source corrects a year later, by up to two percentage points from the committed
  value, and the log reports it. A year with no shipped value yet must have a figure
  for every series, each inside a plausible range; until it does, it is left out.
  Big ERN's sheet may move today's CAPE only within a
  margin that widens with the age of Shiller's newest data. One URL is
  not pinned: each upload of Robert Shiller's workbook gets a new address, so
  `tools/shiller.py` reads it from his page, and accepts it only on the pinned
  file host, under his account, with the expected file name. The workbook is a
  binary `.xls` parsed by the stdlib-only, bounds-checked `tools/xls.py`, and its
  columns must match fixed historical values before anything is used.
  The scripts run under a user ID of their own that can't read the deploy account's
  secrets or change its files, and their output is published only if it is plain
  data: see "The data download is set apart" below.

## Deployment hardening (recommended)

Deployment settings live in `config.webswr` (server-local, gitignored — see
`config.webswr.example`). It holds **no secrets**: paths, container UIDs/names
and the URL path only. The single secret is the Cloudflare `TUNNEL_TOKEN`: the
rootless Podman deployment (`deploy/`, what this project's server runs) keeps it
in a **podman secret**, outside the deploy directory entirely; the Docker
deployment keeps it in `.env` (root-owned, `chmod 600`), which the update script
re-asserts on every run. Both stacks apply identical container hardening, and
`tests/deploy_parity.py` fails the suite if they drift apart.

**Only signed commits deploy.** The nightly job builds whatever the GitHub
repo's branch holds, so both update scripts refuse to deploy unless every new
commit is signed by an SSH key listed in a server-local trust list
(`~/.config/webswr/allowed_signers`). The list lives outside the webroot and the
checkout, so no commit can edit it, and the script refuses one that another
user could write. A stolen GitHub login can push code but cannot sign it. Every
commit since the deployed one must verify, not just the tip, so a foreign commit
stays refused after a signed one lands on top of it; a first clone is verified
before it becomes the checkout; and a force-pushed history is refused outright.
Only SSH signatures count, so git never starts another program on what a stranger
wrote. `tests/signed_deploy_test.sh` runs the gate's exact code against real
signed, unsigned and foreign-signed commits. Setup: "Signed commits" in
`deploy/README.md`.

**A refused commit doesn't hold up security updates, and gets nowhere by that.** Whoever can
push could otherwise keep nginx and cloudflared on old versions with a single unsigned
commit. So if the gate refuses, GitHub can't be reached or the trust list can't be relied
on, the run goes on with the code that is live: both images and the data are updated, with
the usual checks. That code is the last commit with which the site was seen to work. The
script notes it under a name of its own in the checkout, which a push can't reach, and looks
it up by exactly that name (a tag can be called the same). It takes the files from git's
store into an empty folder, and the build, the download scripts and the checks of the data
all come from there. Nothing that was downloaded that night is in it, and the checkout
doesn't move, so the same commit is refused again the next night, whatever lies on top of it.
The download itself is limited to three minutes and 64 MB, because it happens before
anything is verified. The log's last line says `CODE NOT UPDATED` and why, and the job counts
as failed. The page shows nothing, since its data is fresh. If nothing from this checkout has
been live yet, as on a first install, the run stops instead. `tests/update_run_test.sh` tries
this with commits that change every file a deployment uses.

**The data download is set apart.** The download scripts parse what other people's
servers send, so a flaw in that parsing must not open up the rest. Both update scripts
run them under a user ID that owns only a throwaway folder (`FETCH_UID` under Docker,
one of the account's spare container IDs under Podman), without privileges. It can't
read the tunnel token or change the list of trusted keys or the update script. The
Podman script checks that before it downloads anything, and does without the download
if it isn't so. The download also gets a process space of its own
(`tools/set_apart.py`): nothing it starts can outlive it and change the files later,
and it can't make namespaces, which many kernel break-outs need. Two of the resulting
files run as scripts in every visitor's browser, so `tools/only_data.py` refuses them
unless they are comments, one assignment of plain JSON and, for the CAPE file, one
fixed line. It also repeats the history and range checks above, against the committed
data, because a download that somebody has taken over would skip its own, and it
refuses files dated in the future, with which the page's notice about old data would
never appear. It works on the copies that are then published, which the download can't
reach. What is left: that ID can still use the network, the server's own services
included, and where there is nothing to compare with, false but plausible numbers
would pass. Those are a year that isn't in the committed data yet, real estate's
newest year within its two points, today's CAPE and the last three years of its
history. `tests/only_data_test.py`, `tests/set_apart_test.py` and
`tests/update_run_test.sh` cover this.

**Trouble with the data doesn't hold up security updates.** If a source is offline, a check
refuses a figure, or the download can't be set apart or takes too long, nothing of it is
used, and the nightly run goes on: nginx, cloudflared and new signed commits still go
live. The new image then gets the data of the last one that worked, which passes through
`tools/only_data.py` again, or the signed repository's if that is newer or the site's
fails. The log's last line says `DATA NOT UPDATED` instead of `OK` and the job counts as
failed, so this can't pass for a full success, and the data keeps its date, so the page
still says so once it is more than three days old.

**A base image that stops being updated is reported.** The nightly rebuild pulls
the nginx image afresh, but that brings security fixes only while its publisher
keeps updating that address: a pull from a retired one succeeds all the same. So
both update scripts log when the image was last rebuilt, and warn once that is
more than 30 days ago or can't be determined (`tests/base_image_age_test.sh` runs
that code). The Dockerfile gives the image's full address, registry included, so
the host's own registry settings can't decide where it comes from.

**Each container may make only the system calls its program needs.** Containers
share the host's kernel, so a kernel flaw is the usual way out of one, and it is
reached through system calls. Podman and Docker already refuse the calls that no
ordinary container needs. `deploy/seccomp/` holds a stricter list for each
program: Podman's own minus more than 100 calls that nginx or cloudflared never
makes, with memory, sockets, commands to devices and a few other calls limited to
the forms they use. Neither can create a namespace, the first step of many kernel
break-outs. nginx can't open a connection at all, so its isolation no longer rests
on the network settings alone. In the Podman deployment the lists sit outside the
webroot and the checkout, like the list of trusted keys, and only `install.sh`
brings new ones.
`tests/seccomp_test.py` works out what the kernel would answer, both for calls
that must be refused (those behind this year's kernel break-outs among them) and
for calls the programs can't do without; `deploy/seccomp/try.sh` tries both lists
on the real host. This is a second line of defence: a flaw in a call that a
program does need stays open until the host is patched.

**No new programs in the containers.** Whoever takes over a program usually wants to
run one of their own next, for instance to attack the kernel. Here the filesystem is
read-only, the few writable folders are mounted `noexec`, programs that exist only in
memory are refused, and no memory can be writable and runnable at once or made
runnable later. That leaves what is already there, which in nginx's image includes a
shell and its small tools. One gap, a program writing to its own memory through
`/proc/self/mem`, can only be closed on the server, with a boot setting: "One setting
for the server itself" in `deploy/README.md`.

**The tunnel gets to the internet and no further.** cloudflared is the one program here
that faces the outside and may open connections. In the Podman deployment, its outbound
network sends every private address to one that nobody has, so a hijacked tunnel can't
go on to the server's own services (SSH, for one) or to the local network.
`tests/deploy_parity.py` checks those routes, and `deploy/seccomp/try.sh` tries them on
the real host. Docker Compose has no such setting. There, block the private ranges for
the `egress` network in the host's firewall: in the `DOCKER-USER` chain for the local
network, and in `INPUT` for the server itself.

**A new image or filter has to prove itself.** Both images are refreshed every night,
and a new one can start and still not work, as can a program with a new filter. So
each container has to stay up on it and do its job (the site answers, the tunnel
reports a connection) within a minute. Otherwise the last image and filter that
worked are put back, and the log and the exit status say which of the two was not
updated. Neither holds the other back: whether an image can't be downloaded, can't be
built or doesn't work, the other one still gets its update. A restart of the server starts the
images that passed, and builds or downloads nothing. The container that asks the site
for a page runs the image on trial, so it is locked in like the others and gets 30
seconds. `tests/update_run_test.sh` runs both update scripts from start to finish
through more than 100 situations, with stand-ins for Podman and Docker.

**What an image says or asks for is not trusted either.** The log of a run quotes a
container that doesn't work. Such text is cut short, stripped of control characters
(which a terminal would obey) and marked as the container's, so it can neither fill
the log nor pass for the run's closing line. An image also names the folder its program
starts in, and Podman before 5.7.1 could be made to create an empty one outside the
container that way. Here that folder is fixed (`/`).

**Nothing to spare, in builds or at run time.** Building the site's image only
copies files, so builds get no network and, under Podman, no privileges, in case a
base image ever brings build commands of its own along (`ONBUILD`). nginx can write
only to three size-limited in-memory folders mounted `noexec`, and the tunnel
nowhere; Docker also leaves both a 64 MB `/dev/shm`, likewise `noexec`. The
tunnel's status page, which cloudflared otherwise shows to every container on its
networks, can be read only from inside its own container.

The app is safe opened directly, but when hosting it, also send these as **HTTP
response headers** (a header CSP is stronger than the `<meta>` fallback, and
`frame-ancestors` — the clickjacking protection — only works as a header).
`nginx.conf` sets all of them at the origin, plus `Cache-Control:
no-cache` (filenames aren't content-hashed and the CAPE data changes daily, so
nothing may be cached as immutable):

```
Content-Security-Policy: default-src 'none'; script-src 'self' 'nonce-<per-request>'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
Strict-Transport-Security: max-age=63072000; includeSubDomains
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Opener-Policy: same-origin
```

The `nonce` is generated fresh per response (`$request_id` in nginx.conf; HTML
is `no-cache`, so nonces are never reused). The app ships no inline scripts of
its own — the nonce exists so an edge proxy's injected script (e.g. Cloudflare
bot detection, which stamps the response's nonce onto its injection) can run
without resorting to `unsafe-inline`. The `<meta>` CSP fallback in index.html
carries `unsafe-inline` instead (a `<meta>` policy cannot express per-request
nonces), but it only governs deployments with **no** CSP header — when the
header is present, browsers enforce the intersection of both policies and the
strict nonce rule wins.

**What the nonce trusts.** A valid nonce is full trust: the injected script runs
with the same access as the app's own code. Verified against the live site,
Cloudflare's script loads `main.js` into a hidden iframe that is reachable from
the page, and from inside it both `parent.location.hash` (the share state, which
holds the user's figures) and the page's input fields are readable. The app
itself never sends either anywhere, and the script is a bot-scoring tool rather
than a data collector, but its beacon payload cannot be inspected from here — so
the user-facing copy deliberately claims only what *this app* does, never what
the CDN's script does or doesn't read. Keep it that way: switching the injection
off is the only change that would make a whole-page privacy claim true.

Serve over HTTPS, and prefer an immutable/static host. No server-side runtime is
required or recommended.

## Reporting

This is an educational project. If you find a security issue, please open an
issue describing it (or contact the maintainer privately for anything sensitive)
rather than sharing a working exploit publicly.
