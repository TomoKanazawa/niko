import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium } from "playwright";
import type { AppConfig } from "../types.js";
import { type AppPaths, ensureDir, log } from "../util.js";
import { KEEP_SESSION, launchBrowser } from "./index.js";
import { LOGIN_RE, type SignInInfo, loadSignIn, onLoginPage, saveSignIn } from "./signin.js";

/**
 * The one-time login. The person's own app opens in plain Chrome on the tool's profile: no automation switches, so
 * Chrome behaves as it always does and offers to save the password. Niko watches from outside only for two things:
 * which page the login was on, and, on a login that asks for the name on a page of its own, that name. It never reads
 * a password field.
 */

export function installedChrome(): string | undefined {
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
            join(
              process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
              "Google\\Chrome\\Application\\chrome.exe",
            ),
            join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
            join(
              process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
              "Microsoft\\Edge\\Application\\msedge.exe",
            ),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/opt/google/chrome/chrome",
            "/usr/bin/microsoft-edge",
          ];
  return candidates.find((c) => existsSync(c));
}

export interface LoginWindowOptions {
  /** Use the bundled Chromium (tests). */
  bundledBrowser?: boolean;
  /** No window (tests). */
  headless?: boolean;
  /** Called once the window is up, with a DevTools address a test can drive it through. */
  onOpen?: (cdpUrl: string) => void | Promise<void>;
}

export interface LoginCheck {
  /** The browser's vault holds a login for the app. */
  saved: boolean;
  /** Opening the app now shows it logged in, not its login page. */
  signedIn: boolean;
  info: SignInInfo;
}

const readPort = (profile: string): number | undefined => {
  try {
    const n = Number.parseInt(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0] ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
};

/** What a page shows about its login form, without any field's value except a lone sign-in name. */
const LOOK = `(() => {
  const visible = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  const pass = [...document.querySelectorAll("input[type=password]")].some(visible);
  let name;
  if (!pass) {
    for (const e of document.querySelectorAll("input")) {
      if (!visible(e) || /^(hidden|checkbox|radio|submit|button|password)$/i.test(e.type)) continue;
      if (/email|user|login|account|identifier/i.test(e.type + " " + e.autocomplete + " " + e.name + " " + e.id) && e.value)
        { name = e.value.slice(0, 200); break; }
    }
  }
  return { pass, name };
})()`;

/**
 * Open the app for the person to log in once, and wait until they close the window. Returns what was learnt about
 * the login page. Falls back to the bundled Chromium, through Playwright, when no Chrome or Edge is installed.
 */
export async function loginWindow(
  paths: AppPaths,
  config: AppConfig,
  opts: LoginWindowOptions = {},
): Promise<SignInInfo> {
  ensureDir(paths.profile);
  const exe = opts.bundledBrowser ? chromium.executablePath() : installedChrome();
  if (!exe) {
    log("No Chrome or Edge found; using the bundled Chromium, which keeps logins in a weaker store of its own.");
    const context = await launchBrowser(paths, { bundledBrowser: true });
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(config.startUrl).catch(() => {});
    await new Promise<void>((r) => context.on("close", () => r()));
    return loadSignIn(paths);
  }
  rmSync(join(paths.profile, "DevToolsActivePort"), { force: true });
  const chrome: ChildProcess = spawn(
    exe,
    [
      `--user-data-dir=${paths.profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      KEEP_SESSION,
      // Only so Niko can see which page is open; this is not an automation switch and shows no banner.
      "--remote-debugging-port=0",
      ...(opts.headless ? ["--headless=new"] : []),
      // The bundled Chromium is always run with Playwright's own stand-in keychain (see launchBrowser): the login
      // window must use the same one, or what it saves cannot be read back.
      ...(opts.bundledBrowser ? ["--use-mock-keychain", "--password-store=basic"] : []),
      config.startUrl,
    ],
    { stdio: "ignore" },
  );
  let exited = false;
  chrome.once("exit", () => {
    exited = true;
  });
  let port: number | undefined;
  for (let i = 0; i < 100 && !exited && !(port = readPort(paths.profile)); i++)
    await new Promise((r) => setTimeout(r, 150));
  if (!port) {
    chrome.kill();
    throw new Error("Chrome did not start. Close any Chrome window that uses this tool's profile and try again.");
  }
  const cdpUrl = `http://127.0.0.1:${port}`;
  let browser: Browser | undefined;
  for (let i = 0; i < 20 && !browser; i++)
    browser = await chromium.connectOverCDP(cdpUrl).catch(async () => {
      await new Promise((r) => setTimeout(r, 250));
      return undefined;
    });
  if (!browser) {
    chrome.kill();
    throw new Error("Could not watch the login window.");
  }
  // A test stands in for the person while the window is watched.
  const driving = Promise.resolve(opts.onOpen?.(cdpUrl)).catch((e) => log(`login window: ${(e as Error).message}`));

  const info: SignInInfo = { ...loadSignIn(paths) };
  let nameOnly: string | undefined;
  let emptyPolls = 0;
  while (!exited && browser.isConnected()) {
    const pages = browser.contexts().flatMap((c) => c.pages());
    const open = pages.filter((p) => !p.url().startsWith("devtools://"));
    emptyPolls = open.length ? 0 : emptyPolls + 1;
    // The window was closed, but on a Mac Chrome keeps running with no window: close it ourselves.
    if (emptyPolls >= 3) break;
    for (const p of open) {
      const url = p.url();
      if (!/^https?:/.test(url)) continue;
      const look = (await p.evaluate(LOOK).catch(() => undefined)) as { pass: boolean; name?: string } | undefined;
      if (!look) continue;
      const path = new URL(url).pathname;
      if (look.pass) info.loginUrl = url;
      else if (look.name && LOGIN_RE.test(path)) {
        nameOnly = look.name;
        info.loginUrl ??= url;
      }
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  if (!exited) {
    const cdp = await browser.newBrowserCDPSession().catch(() => undefined);
    await cdp?.send("Browser.close").catch(() => {});
    for (let i = 0; i < 100 && !exited; i++) await new Promise((r) => setTimeout(r, 100));
    if (!exited) chrome.kill();
  }
  await driving;
  if (nameOnly) info.name = nameOnly;
  info.savedAt = new Date().toISOString();
  saveSignIn(paths, info);
  return info;
}

/**
 * After the login window: does the browser's vault hold a login for the app, and is the app logged in now? Reads the
 * vault's list of sites only, never a password.
 */
export async function checkLogin(
  paths: AppPaths,
  config: AppConfig,
  opts: { bundledBrowser?: boolean } = {},
): Promise<LoginCheck> {
  const context = await launchBrowser(paths, { headless: true, bundledBrowser: opts.bundledBrowser });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    let saved = false;
    try {
      await page.goto("chrome://password-manager/passwords");
      await page.waitForTimeout(1500);
      const hosts = config.origins.map((o) => new URL(o).hostname);
      // Each entry's site name sits inside its shadow DOM. Only the site list is read; passwords are not on this page.
      const sites = await page.locator("password-list-item").evaluateAll((items) =>
        items.map((item) => {
          const text: string[] = [];
          const walk = (n: Node) => {
            if (n.nodeType === 3) text.push(n.textContent ?? "");
            const root = (n as Element).shadowRoot;
            if (root) walk(root);
            for (const c of n.childNodes) if (c.nodeName !== "STYLE") walk(c);
          };
          walk(item);
          return text.join(" ");
        }),
      );
      saved = sites.some((s) => hosts.some((h) => s.includes(h)));
    } catch {}
    await page.goto(config.startUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForTimeout(500);
    const signedIn = !(await onLoginPage(page));
    return { saved, signedIn, info: loadSignIn(paths) };
  } finally {
    await context.close().catch(() => {});
  }
}
