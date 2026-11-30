# Niko

An exact working copy of any web app, as a sandbox for testing AI agents.

Record a web app once, then run it as a local mock server that serves the app's own front-end at the app's
original URLs. Browser agents, computer-use agents and tool-calling agents run against the copy instead of the
real thing: no staging environment, no client access, nothing real gets changed, and a reset takes under a
second. The tool tells you which actions in the copy are proven and which are not.

It runs on your machine. Nothing is sent to us. The only outside call is to Anthropic, with your own API key,
and only when a copy is built. If the recording is made on someone else's machine, `niko record` sends it to
your own server and nowhere else.

**Status: early.** Everything below works on the test app in this repo and passes its tests, and it has been run
once on a self-hosted Gitea. It has not yet been run on a large real app. See [docs/STATUS.md](docs/STATUS.md)
for what is built and what is not.

## Documentation

The documentation site is **[docs.useniko.com](https://docs.useniko.com)**. The same pages are in this
repository:

| Read | For |
|---|---|
| [docs/TUTORIAL.md](docs/TUTORIAL.md) | The whole tool in 15 minutes on a bundled test app. No account and no API key needed |
| [docs/GUIDE.md](docs/GUIDE.md) | Using it on your own app: every command, the files, troubleshooting, limits |
| [AGENTS.md](AGENTS.md) | For an AI agent asked to run or test the tool |
| [docs/STATUS.md](docs/STATUS.md) | What is built, what has been run, what is missing |
| [docs/CONTRACT.md](docs/CONTRACT.md), [docs/FORMATS.md](docs/FORMATS.md) | The handler contract and the file formats |

## Quick start

```bash
git clone https://github.com/TomoKanazawa/niko.git && cd niko
pnpm install && pnpm build
alias niko="$PWD/bin/niko"

niko init https://app.example.com     # opens Chrome with its own profile; log in, close the window
niko capture                          # use the app as usual, close the window when done
niko up                               # the copy is running; a Chrome window opens on it
```

No person at the keyboard? `niko init <url> --no-login`, then `niko capture --script session.mjs --headless`.

`niko up` prints a DevTools address. Any agent framework that can attach to a running Chrome (Playwright,
Browser Use, Stagehand, Puppeteer) uses the copy at the app's real URLs with no code change:

```ts
const browser = await chromium.connectOverCDP("http://127.0.0.1:9333");
```

## When the login is on someone else's machine

Often the app can only be reached with a login that belongs to someone else: a client, a customer, a colleague
in another office. Then the recording and the copy live on two machines.

```
Customer's machine                         Your server
------------------                         -----------
Niko Recorder      -- scrubbed -->         niko serve
(background, read-    recording            (builds and checks the copy)
 only, signs in from  over https           niko up
 the computer's own                        (the sandbox)
 password store)                                ^
      |                                    your developers
      v                                    and their agent
 the real app
```

On your server, register the app and start the receiver:

```bash
niko init https://app.example.com --remote --server https://niko.yourcompany.com   # prints a one-time invite link
niko serve --max-usd 20                       # builds each recording, $20 at most per app
```

Email the invite link to the customer. They download Niko Recorder from the page it opens, click Connect, log in
once and click Save when Chrome offers to save the password. That is all they ever do. From then on it runs in
the background, re-checks the app every hour, sends a new recording only when the app changed, and signs in
again by itself when the app logs it out. Your running copy takes each new recording in by itself.

- **The login never leaves the machine it was made on.** Niko never sees the password: Chrome keeps it in the
  computer's own password store and fills it in. The session stays in that Chrome; what is sent has cookies,
  tokens and passwords replaced by placeholders.
- **It only reads.** Nothing that changes the app is sent, whoever clicks.
- **The recording does go to your server**, with the app's data in it. Send it only where you are allowed to.
- **Without `--max-usd` nothing is spent**: each recording updates a replay copy.

More in the guide: [Record on one machine, build on another](docs/GUIDE.md#10-record-on-one-machine-build-on-another).

## Two kinds of copy

| | Replay copy | Stateful copy |
|---|---|---|
| Made by | `niko capture` | `niko build` (a coding agent, your API key) |
| Reads | Exactly what was recorded | Any record, from a database |
| Writes | Answered as recorded; nothing changes | Change the database; later reads show it |
| Never-recorded request | `501` with `X-Niko: uncaptured` | Same |
| Cost | Free | Model usage, capped by `--max-usd` |

## Commands

| Command | What it does |
|---|---|
| `niko init <url>` | Set up an app under `.niko/` and log in once |
| `niko capture` | Record your own session. `--script <file>` runs a scripted one; `--explore` crawls by itself with writes blocked |
| `niko policy` | Show or change which endpoints count as reads and which as writes |
| `niko scrub` | Strip secrets; `--pii` also replaces personal data; `--review` shows the result |
| `niko analyze` | Group requests into endpoints and classify them. No model |
| `niko build` | Generate the database and handlers, then check them |
| `niko verify` | Check the copy against the recordings. No model |
| `niko report` | The ledger: which endpoints and actions are verified, replayed-only, inferred or uncaptured |
| `niko up` / `reset` / `down` | Run the copy, restore its data, stop it |
| `niko drift` | Re-check the live app, read-only, and report what changed. `--update` refreshes the copy |
| `niko schedule daily` | Run the drift check every day |
| `niko adopt` | Take in a login a person made in their own browser, so no password is stored |
| `niko init <url> --remote` / `niko serve` | On your server: register an app recorded elsewhere (prints an invite link), and receive its recordings |
| `niko status` | Each app's invite, recorder, recordings and running copy |
| `niko recorder install` / `niko record` | On the machine with the login: take up the invite, record read-only in the background and send the scrubbed recording to `niko serve` |
| `niko doctor` | Check this machine |

While the copy runs, a control port answers `POST /reset`, `GET /state` (the database as JSON, for test
assertions), `GET /log` (every request your agent made, including uncaptured ones) and `GET /ledger`.

## How it stays honest

- **Labels.** Each endpoint gets one: *verified* (it answered correctly for a record the builder never saw, or a
  read after a write matched), *replayed-only* (it reproduces one recording), *inferred*, *uncaptured*, *external*.
- **The builder never sees the test.** Half the recorded instances of each endpoint are held back. Only
  deterministic code compares the copy with the recordings; a model writes code but never grades it.
- **Exploration cannot write.** Two independent gates: one judges the control before a click, one judges the
  request before it leaves the browser. Unknown requests other than GET are blocked by default.
- **Secrets never reach the model.** Cookies, tokens and passwords are replaced by placeholders before analysis.

## Responsible use

Use Niko only on applications you own or have permission to test. You are responsible for complying with the
terms of service of any application you record, with applicable privacy and data-protection law, and for the
data you collect. Niko is provided "as is", without warranty of any kind; see [LICENSE](LICENSE).

## Everything is a file you can edit

`.niko/<app>/` holds the recordings, `policy.yaml`, the analysis, and the copy itself: `schema.sql`, `seed.sql`,
one TypeScript file per endpoint under `routes/`, and `ledger.json`. Formats are in
[docs/FORMATS.md](docs/FORMATS.md); the handler contract is in [docs/CONTRACT.md](docs/CONTRACT.md). If the copy
is wrong for your app, fix the file and run `niko verify`.

## Develop

```bash
pnpm install
pnpm --filter useniko exec playwright install chromium
pnpm build && pnpm test
node fixtures/tiny-clinic/server.mjs      # the test app, http://127.0.0.1:4010
```

Requires Node 22.13+, pnpm 9 and Google Chrome. The builder needs `@anthropic-ai/claude-agent-sdk` and
`ANTHROPIC_API_KEY`.

### The documentation site

The files in `docs/` are also built into a website with [VitePress](https://vitepress.dev):

```bash
pnpm docs:dev        # preview at http://localhost:5173, reloads as you edit
pnpm docs:build      # writes the site to docs/.vitepress/dist
```

`AGENTS.md` stays at the repository root and is copied into the site on each build. The site is published at
docs.useniko.com with `pnpm docs:deploy` (maintainers only; it needs the project's Cloudflare login). To
host a copy anywhere that serves static files, use the build command `pnpm docs:build` and the output folder
`docs/.vitepress/dist`.

## Rules for this repo

- Never commit captures, certificates or keys (`.niko/` is git-ignored).
- No recordings of other companies' software and no bot-detection evasion in this repository.
- Development targets are the test app here or our own test systems with fictional data.

## Licence

Apache-2.0. The Claude Agent SDK, used by `niko build`, is a separate product under Anthropic's terms.
