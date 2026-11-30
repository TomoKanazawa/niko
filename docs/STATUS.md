# Status (2026-11-19)

Version 0.1.0. 64 automated tests pass on the test apps `fixtures/tiny-clinic` and `fixtures/tiny-news`. One public site
(demo.playwright.dev/todomvc, HTTPS) was recorded and replayed with the network disabled, with no console errors.

## Built and tested

| Stage | What works |
|---|---|
| Capture | A person's session, a scripted session (`--script`), or the crawl; the browser's HTTP cache and the app's Cache API storage are emptied first so every file is recorded; `--after-reset` for test systems whose data was put back. Chrome with its own profile; every HTTP exchange with bodies; WebSocket frames; clicks, typing, submits; page snapshots (HTML + accessibility tree); HAR as a second copy; probe pass; session cookies kept between runs |
| Explore | Automatic crawl with no model. UI gate and network gate; a 60-action run on the test app changed nothing in it |
| Scrub | Cookies, tokens, passwords become placeholders. `--pii`: labelled fields and patterns replaced by consistent fakes |
| Analyze | Endpoint clusters with `{id}` path templates (a segment is an id when it looks like one, takes many values, or the app's JSON names it as one), a `{path}` endpoint for a single-page app's shell, six classes, volatile fields, value flow, held-out split, a small OpenAPI file, endpoints named in JS but never seen |
| Run | Replica behind a local intercepting proxy (HTTP and HTTPS) at the original URLs; Chrome launched with a DevTools port; a second client attached and used it; reset, state, log, ledger endpoints |
| Stateful copy | Handler contract, SQLite, hand-written replica of the test app passes L1, L2 and L3 |
| Verify | Deterministic comparison (JSON, HTML as DOM, volatile masks), ledger per endpoint and per action, replica hash check |
| Build | Supervisor with steps, saved state, resume, budget stop, repair loop, tool restrictions. Tested with a scripted stand-in for the model |
| Real-account mode | `init --real-account`: every capture gated (person, script, crawl); token-carrying links, social verbs, image pings and beacons refused; page stays put with a notice; pacing from robots.txt; stop on 429/503 or a slow-down page; `forget` and `--forget-after`; coverage.json per crawl. On tiny-news, a crawl and a script that votes, hides, comments, favorites and logs out change nothing |
| Stopped writes | Kept as endpoints with no answer (`analysis/blocked.json`); the builder writes inferred handlers for them, labelled `inferred`. Not yet run with a real model |
| Drift | Read-only re-check with the saved login; API shape, form fields and controls compared; severity; session-expiry stop; daily schedule file. A change is measured against the newest recording, so once it has been taken in (`--update`, or a recorder's re-send) it is not reported again |
| Login hand-off | `niko adopt <file>` or `--serve`: reuse a session a person made in their own browser instead of logging in here. Cookies are kept only for the app's origin, written `0600`, and checked against a recorded logged-in page before they are trusted. The receiver binds to `127.0.0.1` and needs a bearer token. `niko drift --wait <minutes>` holds it open for a fresh login. No password is stored. On the clinic app, a dropped session is recovered from an adopted one and drift then runs, with no re-login in the tool |

| Record on one machine, build on another | `niko record` on the machine with the login, `niko init --remote` and `niko serve` on yours. The recorder is always in real-account mode, makes the first recording by crawl (or `--human`), then re-checks every hour and sends a new recording only for changes an agent would notice, each set of changes once. Only the scrubbed recording travels, as a pack whose file names are checked one by one and whose bodies must match their hashes; https only, except to localhost. One token per app, kept as a hash; a token cannot file a recording under another app. The receiver analyzes each recording and, with `--max-usd`, builds within a total per app. On the clinic app: the session id is in no file on the receiving side, a changed app is re-sent once and its changed endpoints handed to the builder, an expired login is reported and nothing is sent. The receiving side was tested with a stand-in for the builder, and run by hand without `--max-usd`: a page recorded on one folder was served by `niko up` from the other |
| Signing in again from the saved login | The login window is plain Chrome on the tool's profile, so Chrome offers to save the password into the computer's own store; Niko only watches which page the login is on. Every capture and drift check that lands on the login page lets Chrome fill the saved login in and presses Enter, before anything is recorded or gated, paced like the rest. Niko checks a field is filled (`:autofill`), never its value. A two-page login types the kept sign-in name. A recorder retries a check once after signing in, and stops after two failed sign-ins in a row. The session lives only in the profile (`--restore-last-session`); no HAR file and no `session-cookies.json` are written |
| Invites and recorder keys | `niko init --remote` and `niko invite` print a one-time link that expires; the recorder makes an ed25519 key pair, sends the public half once, and signs every request (timestamp and nonce, replay refused). The invite page tells the person what to do and offers the recorder download (`niko serve --recorder-app`). Tokens still work (`niko invite --token`) |
| Background recorder | `niko recorder install --invite <link>`: login window, a check that Chrome saved the login, and a LaunchAgent (macOS), logon task (Windows) or systemd user unit (Linux) that keeps `niko record` running from login. `niko recorder login`, `status`, `uninstall`. `pnpm package:recorder` builds `Niko Recorder.app` for macOS, which opens `niko-recorder://` invite links. A recorder keeps no raw recording, and `pseudonyms.json` keeps secrets by hash only |
| Copies that keep up, several at once | A running `niko up` reloads within seconds when a recording is received or a build finishes (`--no-follow` to keep it). A second `niko up` takes the next free ports, 10 above. `niko status` shows each app's invite, recorder, recordings, last job and running copy |

## Not yet run

- **`niko build` on a real app.** It ran with a real model on the test clinic only (2026-11-11, twice): all 11
  handlers written, 23 of 23 checks pass, 8 endpoints verified and 6 replayed-only, one repair cycle, about $1.10 and
  three minutes per run. The first run exposed two faults, both fixed: the agents could not run the check from their
  working folder, and a step could end without writing its handler. On 2026-11-18 it ran on a Gitea 1.23 in
  Docker (29 endpoints, $10 cap): the data model and ten handlers were written for about $4 before a handler for
  a large server-built page used up its $0.50 share and the SDK's budget error ended the whole build. Fixed: such a
  step is now retried once with twice the share, then left on replay, and the build continues. Resumed twice, the
  build wrote all 29 handlers and ran two repair cycles for about $18 in all, ending at 141 of 213 checks with 6
  handlers failing. Two faults in the tool were behind most of that, both fixed: the checker ran every write at
  the clock of the last capture instead of the write's recorded time (so timestamps, heat maps and orderings
  could never match, and the model wrote workarounds for it), and multipart forms, which Gitea posts with
  fetch, were not parsed, so the new-issue handler saw an empty form. After those fixes, eleven hand edits to
  the generated files (icon paths, a label colour, filter links, counts) took the copy to 213 of 213 checks
  with 21 endpoints verified, and a new issue typed into the copy's browser is stored with its own title.
  The SDK stops a step only after the turn that passes its budget, so a build can end a little over `--max-usd`.
  On 2026-11-19 it ran on a Grafana 11.6 in Docker, a single-page app over a JSON API: 122 endpoints recorded, of
  which twelve needed a handler (three writes, the page shell, and the reads that change or take parameters),
  built with `--cluster` for $2.70 under a $10 cap; the rest stay on replay. 111 of 111 checks pass, 70 endpoints
  verified; a dashboard starred and another saved through the copy's browser are stored, shown on their pages and
  in search, and gone after a reset, with nothing uncaptured in the log. Six faults in the tool came out of it,
  all fixed: the capture hung on a response that never ends (an open stream) and now gives up after a bounded
  wait; a profile's browser cache and Cache API storage hid the files the app already had, so they are emptied
  when a capture starts; slug-like ids (`billing-queue`) were not templated, and are when the app's JSON names them;
  the shell of a single-page app was one endpoint per address, and is now `GET /{path}`; the held-out check kept
  back records whose content appears nowhere else, which no builder can write; and a redirect into the login or
  token-refresh page shadowed the shell. Eight small hand edits to the generated files finished the copy (two sort
  orders, a field type, one dashboard's panels, a timestamp precision, the id sequence, two head links).
- **A large real app** (OpenEMR, OpenMRS). Expect problems with iframes, pop-up windows and server-built pages.

## Not built (in the plan, missing here)

| Item | Now |
|---|---|
| Model-guided exploration and form filling | The crawler clicks safe links and buttons only |
| Write learning on a named test record (`--allow-writes-on`) | Use `--explore --allow-writes` on systems you own, or a human session |
| Language-model detection of personal data | Field names and patterns only; a name that appears only in free text is missed. `scrub --review` lists candidates |
| Handlers for endpoints never observed (`inferred`) | They answer `501 uncaptured` |
| Triage agent | Failures go to the repair step as deterministic descriptions |
| Container isolation of the builder | Tool and path restrictions plus a hash check. Not a hard guarantee |
| L4 live comparison and the parity benchmark | Not started |
| WebSocket and server-sent-event replay | Recorded; the copy rejects WebSocket connections. An open stream (`EventSource`, `text/event-stream`, a body still arriving two seconds after its headers) is ignored while the recorder waits for a page to settle, so a live-update feed no longer adds the 10-second cap to every crawl step |
| Date shifting for `--today` | `--today` only switches to the real clock |
| Dockerfile, compose file, GitHub Action, Windows scheduling, pixel diff | Not started |
| The recorder app on Windows and Linux, and a signed build | `pnpm package:recorder` builds a macOS app, signed for the building Mac only unless `NIKO_SIGN_IDENTITY` is set; notarizing needs an Apple Developer account. On Windows and Linux the machine needs Node and `niko recorder install`; their background jobs (logon task, systemd user unit) are written but not tried on a real machine |
| A person's click on Chrome's "Save" | Chrome is opened as plain Chrome, so it offers to save as usual, and `niko login` checks afterwards that the vault has the site. The click itself has not been made by a person in a test; tests put the login in the vault through Chrome's own settings page |
| Across two real machines | Run between folders on one machine, with installed Chrome and the Mac's keychain on the recording side. Not across two machines or through a TLS proxy |
| `niko serve` building with a real model | The wiring is tested with a stand-in. `niko serve --max-usd` has not been run with a real model |
| Telemetry | None. The tool sends nothing |

## Changes from the plan

- One package instead of ten. Simpler to publish and to read.
- The recorder uses Playwright's network events, not a raw DevTools session. Response bodies are requested as soon
  as the response starts; a body the browser dropped is filled in from the probe pass.
- SQLite is Node's built-in module, so there is no native dependency.
- The proxy library listens on all interfaces; requests from other machines are refused in code.
