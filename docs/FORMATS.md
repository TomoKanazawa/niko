# File formats

Everything lives under `.niko/<app>/` on your machine. The types are in `packages/niko/src/types.ts`.

```
niko.config.yaml      start URL, origins in scope, models, budgets
policy.yaml              read or write decision per endpoint; `by: user` entries are never overwritten
pseudonyms.json          real value -> replacement; secrets as "sha256:<hash of the value>" -> replacement, so the
                         table never holds a live session. Never leaves the machine
session-cookies.json     only briefly: a session from `niko adopt`, taken into profile/ and deleted at the next start
profile/                 Chrome profile used only by this tool. It holds the login: Chrome keeps session cookies
                         across restarts (--restore-last-session), and its saved password is in the computer's own
                         password store
signin.json              { loginUrl?, name?, savedAt? }: the login page, and the sign-in name for a login that asks
                         for it on a page of its own. Never a password. 0600
recorder.json            on a recording machine: { server, keyId, privateKey (PKCS#8 PEM) } or { server, token },
                         uploaded ids, lastChanges, signInFailures, last round. 0600
invite.json              on a receiver: { hash, createdAt, expiresAt, usedAt? } of the app's open invite. 0600
recorders/<keyId>.json   on a receiver: { keyId, publicKey (SPKI DER, base64), addedAt } per enrolled recorder
run/copy-updated.json    { at, why }: written after each received recording or build; a running copy reloads on change
captures/<id>/
  manifest.json          when, how, scrub status, and afterReset when the app's data had been put back first
  episodes/1.jsonl       one event per line: action, exchange, ws, snapshot, probe, console, dialog, popup, gate
  bodies/<sha256>        request and response bodies, stored once
  snapshots/             <id>.html and <id>.aria.txt per snapshot
  scrubbed/              the same, with secrets (and optionally personal data) replaced. Analysis, the builder
                         and the copy read only this
analysis/
  clusters.json          endpoints: method, host, path template ({id}: one segment; {path}: the rest of the address), class, counts, exchange ids
  volatile.json          per endpoint: fields that change with no change of data
  flow.json              values from one endpoint's response that appear in another's request
  split.json             build set, held-out set, read-after-write checks
  spec.yaml              OpenAPI for the JSON endpoints
  code-endpoints.json    paths named in the app's JavaScript but never observed
replica/
  schema.sql  seed.sql   the copy's database; seed.db is rebuilt from them
  routes/*.ts            one handler per endpoint (docs/CONTRACT.md)
  templates/*.ts         shared response builders
  ledger.json            label and evidence per endpoint and per action
  replica.json           what it was built from and what the build cost
build/                   builder input (build set only) and state.json for resume
held-out/                ids the builder must not see
drift/                   drift.json, drift-report.md
run/                     the running copy's database and Chrome profile; serve.json on a receiving server
recorder.json            on a recording machine: receiver address, token, recordings already sent. Treat like a password
upload-token.sha256      on a receiving server: the hash of the token this app's recorder must send
incoming/                on a receiving server: a recording while it is being received; empty otherwise
```

## Packs

A pack is one recording on its way from `niko record` to `niko serve`. It is a gzipped stream: the line
`NIKOPACK1`, then for each file a 2-byte name length, the name, an 8-byte size and the bytes, ended by a name
length of zero. It may hold only these names, and the receiver refuses anything else:

```
manifest.json
coverage.json            the crawl's link coverage, when the recording was a crawl
policy.yaml              the recorder's read/write decisions; added where the receiver has none of its own
drift.json               present when the recording was made because the app changed: the keys of the changed endpoints
scrubbed/episodes/<n>.jsonl
scrubbed/bodies/<sha256>  refused when the content does not match the name
scrubbed/snapshots/<file>
```

The raw recording, `pseudonyms.json`, `signin.json`, `recorder.json` and `profile/` are never in a pack. A
recorder deletes the raw recording once the scrubbed one exists.

## Recorder requests

A recorder that took up an invite signs each request to the receiver with its ed25519 key:

```
Authorization: Niko-Signature key=<keyId>,ts=<ms since 1970>,nonce=<32 hex>,sig=<base64>
```

`sig` is the signature of `<METHOD>\n<path>\n<ts>\n<nonce>`. The receiver refuses a timestamp more than five
minutes off, and a nonce it has seen in the last ten minutes. `keyId` is the first 32 hex characters of the
SHA-256 of the public key. Taking up an invite is `POST /invite/<code>` with `{ "publicKey": <SPKI DER, base64> }`;
it answers `{ app, startUrl, origins, keyId }` once, and `410` after that or after the invite expires.
`GET /invite/<code>` is the page the person sees.
On the receiver a recording therefore has only `manifest.json`, `coverage.json`, `drift.json` and `scrubbed/`,
and `niko scrub` leaves it as it is.

## Request classes

| Class | Meaning | Served by |
|---|---|---|
| static | Same bytes every time | Stored body |
| read | Depends on stored data | Handler, or the latest recording of the same request |
| write | Changes stored data | Handler, or the recording (nothing changes) |
| session | Login, logout, keep-alive | The recorded success, whatever was typed |
| noise | Analytics, telemetry | Empty `204` |
| external | An address outside the origins in scope | `502` |
| uncaptured | Never observed | `501`, header `X-Niko: uncaptured` |

## Ledger labels

| Label | Rule |
|---|---|
| verified | Passed on evidence the builder did not see: another instance (L2) or a read after a write (L3) |
| replayed-only | Reproduces recordings; no evidence it generalises |
| inferred | A handler exists but a check fails, or it was written without any recording |
| uncaptured | Answers `501` |
| external | Effects outside the app (analytics); always simulated |
