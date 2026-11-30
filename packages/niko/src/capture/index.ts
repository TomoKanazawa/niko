import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BrowserContext, type Page, chromium } from "playwright";
import YAML from "yaml";
import { parseRequest } from "../analyze/cluster.js";
import { scrubCapture } from "../scrub/index.js";
import type { AppConfig, ExchangeEvent, Manifest, Policy } from "../types.js";
import { type AppPaths, TOOL_VERSION, contentType, ensureDir, log, writeJson } from "../util.js";
import { explore } from "./explore.js";
import { guessFromShape, judgeRequest } from "./gate.js";
import { PACED_TYPES, Pacer, RateWatch, type RobotsRules, disallowedBy, robotsRules } from "./pace.js";
import { NOTICE_SCRIPT } from "./pagescript.js";
import { Recorder } from "./recorder.js";
import { type SignInOutcome, signIn } from "./signin.js";

export interface CaptureOptions {
  mode: "human" | "explore" | "script";
  headless?: boolean;
  /** Use the bundled Chromium instead of installed Chrome (tests, CI). */
  bundledBrowser?: boolean;
  allowWrites?: boolean;
  maxActions?: number;
  probe?: boolean;
  screenshots?: boolean;
  label?: string;
  /** The app's data was reset to its starting state before this session. The checker then starts it from the seed. */
  afterReset?: boolean;
  startUrl?: string;
  /** Script mode: drive the page yourself. */
  script?: (page: Page, helpers: { recorder: Recorder; context: BrowserContext }) => Promise<void>;
  /** Stop writes at the network even outside exploration (drift checks). */
  gate?: boolean;
  /** Stored in the manifest instead of `mode` (drift checks are kept out of the build corpus). */
  manifestMode?: Manifest["mode"];
  /** Human mode: resolves when the user is done. Default: the browser window is closed. */
  until?: (context: BrowserContext) => Promise<void>;
  /** Seconds between page and data requests to the live app. Overrides the app's config and robots.txt. */
  delaySeconds?: number;
  /** Delete the saved login when the capture ends. */
  forgetAfter?: boolean;
  /** Before recording, sign in again from the browser's saved login when the app shows its login page. Default on. */
  signIn?: boolean;
  /** Told what the sign-in pass did. */
  onSignIn?: (r: SignInOutcome) => void;
}

/** Delete the saved login: the tool's Chrome profile and the session cookies kept beside it. */
export function forgetSession(paths: AppPaths): boolean {
  const cookies = join(paths.root, "session-cookies.json");
  const had = existsSync(paths.profile) || existsSync(cookies);
  rmSync(paths.profile, { recursive: true, force: true });
  rmSync(cookies, { force: true });
  return had;
}

/**
 * Open the tool's browser profile.
 *
 * Installed Chrome is used with the computer's own password vault (Playwright's mock keychain and plain password
 * store are switched off), so a login saved there by a person can be filled in again by the browser itself.
 * Chrome is told to restore the last session, which keeps cookies with no expiry date across restarts; nothing of
 * the session is written by Niko. A session handed over with `niko adopt` is taken into the profile on the next
 * launch and its file deleted.
 */
export async function launchBrowser(paths: AppPaths, opts: { headless?: boolean; bundledBrowser?: boolean }) {
  const context = await launchContext(paths, opts);
  const file = join(paths.root, "session-cookies.json");
  if (existsSync(file)) {
    try {
      await context.addCookies(JSON.parse(readFileSync(file, "utf8")));
      rmSync(file, { force: true });
    } catch {}
  }
  return context;
}

/** Browser switches shared by every launch of the tool's profile. */
export const KEEP_SESSION = "--restore-last-session";

async function launchContext(paths: AppPaths, opts: { headless?: boolean; bundledBrowser?: boolean }) {
  ensureDir(paths.profile);
  // The profile holds a live login. Only the user may read it, even if the folder was made by an older version.
  for (const dir of [paths.root, paths.profile]) chmodSync(dir, 0o700);
  const common = {
    headless: opts.headless ?? false,
    serviceWorkers: "block" as const,
    viewport: { width: 1366, height: 900 },
    args: [KEEP_SESSION],
  };
  if (!opts.bundledBrowser) {
    try {
      return await chromium.launchPersistentContext(paths.profile, {
        ...common,
        channel: "chrome",
        ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic"],
      });
    } catch (e) {
      log(`Installed Chrome not usable (${(e as Error).message.split("\n")[0]}); using bundled Chromium.`);
    }
  }
  // The full Chromium build: the stripped-down headless one has no password manager.
  return chromium.launchPersistentContext(paths.profile, { ...common, channel: "chromium" });
}

export function loadPolicy(paths: AppPaths): Policy {
  const file = join(paths.root, "policy.yaml");
  return existsSync(file) ? ((YAML.parse(readFileSync(file, "utf8")) as Policy) ?? {}) : {};
}

export function savePolicy(paths: AppPaths, policy: Policy) {
  const sorted = Object.fromEntries(Object.entries(policy).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    join(paths.root, "policy.yaml"),
    `# Read/write decision per endpoint. Edit "decision" (read | write | unknown) and set by: user to make it stick.\n${YAML.stringify(sorted)}`,
  );
}

export function newCaptureId() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
}

/** Record one capture of the live app. Returns the capture id. */
export async function capture(paths: AppPaths, config: AppConfig, opts: CaptureOptions): Promise<string> {
  const id = newCaptureId();
  const dir = ensureDir(join(paths.captures, id));
  const startUrl = opts.startUrl ?? config.startUrl;
  const policy = loadPolicy(paths);
  const strict = config.realAccount === true;
  if (strict && opts.allowWrites)
    throw new Error("This app is set up as a real account (--real-account): writes are never let through.");
  const gated = strict || opts.mode === "explore" || opts.gate === true;
  const allowWrites = strict ? false : (opts.allowWrites ?? !gated);

  const context = await launchBrowser(paths, { headless: opts.headless, bundledBrowser: opts.bundledBrowser });
  const manifest: Manifest = {
    toolVersion: TOOL_VERSION,
    id,
    origins: config.origins,
    startUrl,
    startedAt: new Date().toISOString(),
    browser: context.browser()?.version(),
    viewport: { width: 1366, height: 900 },
    mode: opts.manifestMode ?? opts.mode,
    allowWrites,
    episodes: 1,
    scrub: "none",
    label: opts.label,
    afterReset: opts.afterReset || undefined,
  };
  writeJson(join(dir, "manifest.json"), manifest);

  const recorder = new Recorder(context, dir, 1, config.origins);
  recorder.source = opts.mode === "human" ? "human" : opts.mode === "explore" ? "agent" : "script";
  recorder.screenshots = opts.screenshots ?? false;

  // Pacing: a real account must not look like an attack, and many sites block fast clients.
  // Real-account mode also keeps out of what the site's robots.txt disallows: often exactly its action links.
  let delay = opts.delaySeconds ?? config.delaySeconds;
  let robots: RobotsRules = { disallow: [] };
  if (strict) {
    robots = await robotsRules(context, new URL(startUrl).origin);
    if (delay === undefined) {
      delay = robots.delay ?? 2;
      log(
        `Pacing: one page or data request every ${delay} s${robots.delay !== undefined ? " (the site's robots.txt)" : ""}. Change it with --delay.`,
      );
    }
  }
  const pacer = new Pacer((delay ?? 0) * 1000);
  const rate = new RateWatch(config.origins, strict);
  rate.attach(context);

  // Sign in again from the browser's saved login before anything records or gates: the login request is never
  // recorded, and the gate would stop it as a write. Its page loads are paced like any other.
  if (opts.signIn !== false) {
    try {
      const r = await signIn(context.pages()[0] ?? (await context.newPage()), paths, startUrl, () => pacer.wait());
      opts.onSignIn?.(r);
    } catch (e) {
      opts.onSignIn?.({ result: "failed", reason: (e as Error).message.split("\n")[0]! });
    }
    await pacer.wait();
  }

  // Network gate. Off for a person or script on a system you own; in exploration, drift checks and real-account
  // mode it blocks anything that is not known to be a read.
  if (gated || pacer.intervalMs > 0) {
    await context.route("**/*", async (route) => {
      const req = route.request();
      const body = req.postData() ?? "";
      const ct = req.headers()["content-type"] ?? "";
      let key = "";
      try {
        key = parseRequest(req.method(), req.url(), ct, body).key;
      } catch {
        return route.continue();
      }
      const inScope = config.origins.includes(new URL(req.url()).origin);
      const robotsRule = strict && inScope ? disallowedBy(robots, req.url()) : undefined;
      const verdict = robotsRule
        ? { allow: false as const, reason: `robots.txt disallows ${robotsRule}` }
        : inScope && gated
          ? judgeRequest(
              { method: req.method(), url: req.url(), contentType: ct, body, resourceType: req.resourceType() },
              key,
              policy,
              { allowWrites, strict },
            )
          : { allow: true as const, reason: inScope ? "not gated" : "out of scope" };
      if (!policy[key] && inScope && !["GET", "HEAD", "OPTIONS"].includes(req.method()))
        policy[key] = guessFromShape(req.method(), req.url(), ct, body);
      if (verdict.allow) {
        if (inScope && PACED_TYPES.has(req.resourceType())) await pacer.wait();
        return route.continue();
      }
      recorder.blocked(req, verdict.reason);
      recorder.note("gate", `blocked ${req.method()} ${req.url()} (${verdict.reason})`);
      // Tell the person (or the script's author) in the page, so a click that did nothing is not a mystery.
      if (opts.mode !== "explore" && !["image", "ping", "beacon"].includes(req.resourceType()))
        try {
          // After the stopped load has settled: evaluating in a frame while its navigation is pending hangs.
          const frame = req.frame();
          setTimeout(
            () => void frame.evaluate(`(${NOTICE_SCRIPT})(${JSON.stringify(verdict.reason)})`).catch(() => {}),
            100,
          );
        } catch {}
      // A stopped page load answers "204 No Content", which leaves the current page where it is.
      if (req.isNavigationRequest()) return route.fulfill({ status: 204, body: "" });
      return route.abort("blockedbyclient");
    });
  }

  await recorder.start();
  const page = context.pages()[0] ?? (await context.newPage());
  let closedByUser = false;
  context.on("close", () => {
    closedByUser = true;
  });

  try {
    recorder.markAction(page, "navigate", startUrl);
    await page.goto(startUrl, { waitUntil: "domcontentloaded" });
    await recorder.settle();
    await recorder.snapshot(page, "start");

    if (opts.mode === "script") {
      if (!opts.script) throw new Error("script mode needs a script");
      await opts.script(page, { recorder, context });
    } else if (opts.mode === "explore") {
      const result = await explore(page, recorder, {
        origins: config.origins,
        maxActions: opts.maxActions ?? config.budgets.exploreActions,
        allowWrites,
        strict,
        shouldStop: () => !!rate.reason,
        refuseLink: (href) => {
          const rule = strict ? disallowedBy(robots, href) : undefined;
          return rule ? `robots.txt disallows ${rule}` : undefined;
        },
      });
      writeJson(join(dir, "coverage.json"), result.coverage);
    } else {
      log("Recording. Use the app as usual, then close the browser window to finish.");
      await (opts.until ? opts.until(context) : new Promise<void>((resolve) => context.on("close", () => resolve())));
    }

    if (rate.reason) recorder.note("gate", `stopped asking the live app: ${rate.reason}`);
    if (rate.reason)
      log(
        `Stopped asking the live app for more: ${rate.reason}. What was recorded so far is kept. Wait a while, then run again with a longer --delay.`,
      );
    if (!closedByUser) {
      await recorder.flush();
      if (opts.probe !== false && !rate.reason)
        await probePass(context, recorder, config.origins, strict ? { limit: 50, pacer, policy } : {});
      const last = context.pages().find((p) => !p.isClosed());
      if (last) await recorder.snapshot(last, "end");
    }
  } catch (e) {
    // A session that failed part-way is not a capture: leave nothing half-written behind.
    await recorder.stop().catch(() => {});
    if (!closedByUser) await context.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally {
    await recorder.stop().catch(() => {});
    if (!closedByUser) await context.close().catch(() => {});
    if (opts.forgetAfter && forgetSession(paths)) log("The saved login was deleted (--forget-after).");
  }

  // Remember what the gate learned, and what a human session showed.
  for (const x of recorder.exchanges) {
    if (["GET", "HEAD", "OPTIONS"].includes(x.method) || !config.origins.includes(safeOrigin(x.url))) continue;
    const body = recorder.bodies.text(x.reqBody);
    const key = parseRequest(x.method, x.url, contentType(x.reqHeaders), body).key;
    if (!policy[key]) policy[key] = guessFromShape(x.method, x.url, contentType(x.reqHeaders), body);
  }
  savePolicy(paths, policy);

  manifest.endedAt = new Date().toISOString();
  writeJson(join(dir, "manifest.json"), manifest);
  await scrubCapture(paths, id, config.scrub);
  return id;
}

const safeOrigin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};

/**
 * Probe pass: ask for every safe GET once more with the live session. Whatever differs between the first
 * answer and the probe, with no write in between, is volatile (timestamps, tokens).
 */
async function probePass(
  context: BrowserContext,
  recorder: Recorder,
  origins: string[],
  opts: { limit?: number; pacer?: Pacer; policy?: Policy } = {},
) {
  const limit = opts.limit ?? 400;
  const seen = new Set<string>();
  const targets: ExchangeEvent[] = [];
  for (const x of [...recorder.exchanges].reverse()) {
    if (x.method !== "GET" || x.status !== 200 || x.blocked || !origins.includes(safeOrigin(x.url))) continue;
    if (!["document", "xhr", "fetch"].includes(x.resourceType)) continue;
    if (/log-?out|sign-?out|logoff/i.test(x.url) || seen.has(x.url)) continue;
    // Real-account mode: the probe asks the live app directly, outside the browser's gate, so judge it again.
    if (opts.policy && !judgeRequest({ ...x, contentType: "", body: "" }, "", opts.policy, { strict: true }).allow)
      continue;
    seen.add(x.url);
    targets.push(x);
    if (targets.length >= limit) break;
  }
  let n = 0;
  for (const x of targets.reverse()) {
    try {
      const headers: Record<string, string> = {};
      for (const [k, v] of x.reqHeaders) if (/^(accept|x-requested-with|x-csrf.*|referer)$/i.test(k)) headers[k] = v;
      // Twice in a row: the two answers have no write between them for certain, so any difference is volatile.
      n++;
      for (const pass of ["a", "b"]) {
        await opts.pacer?.wait();
        const res = await context.request.get(x.url, { headers, maxRedirects: 0, timeout: 15_000 });
        const body = await res.body().catch(() => Buffer.alloc(0));
        recorder.write({
          type: "probe",
          id: `r${n}${pass}`,
          ts: Date.now(),
          of: x.id,
          status: res.status(),
          resHeaders: res.headersArray().map((h) => [h.name, h.value]),
          resBody: res.status() === 200 ? recorder.bodies.put(body) : undefined,
        });
      }
    } catch {}
  }
  log(`Probe pass: ${n} of ${targets.length} safe GETs repeated.`);
}
