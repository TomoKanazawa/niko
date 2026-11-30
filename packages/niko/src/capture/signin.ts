import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { type AppPaths, readJson } from "../util.js";

/**
 * Signing in again without a person, and without Niko ever holding the password.
 *
 * The person logs in once in the tool's own Chrome and lets Chrome save the login in the computer's password vault.
 * When the app later shows its login page, Chrome fills the saved login in by itself. Niko checks only that a field
 * was filled (the `:autofill` state), never what is in it, and presses Enter. On a login split over two pages
 * (name first, then password) Niko types the sign-in name, which it keeps on this machine; never the password.
 */

export const LOGIN_RE = /(^|[/_.-])(login|signin|sign-in|sso|authenticate)([/_.-]|$)/i;

/** What Niko remembers about the login, on this machine only. Never a password. */
export interface SignInInfo {
  /** The login page the person used. */
  loginUrl?: string;
  /** The sign-in name, kept only for logins that ask for it on a page of its own. */
  name?: string;
  savedAt?: string;
}

const infoFile = (paths: AppPaths) => join(paths.root, "signin.json");

export function loadSignIn(paths: AppPaths): SignInInfo {
  try {
    return existsSync(infoFile(paths)) ? readJson<SignInInfo>(infoFile(paths)) : {};
  } catch {
    return {};
  }
}

export function saveSignIn(paths: AppPaths, info: SignInInfo) {
  writeFileSync(infoFile(paths), `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
}

export interface SignInOutcome {
  /**
   * not-needed: the app was not showing its login page. signed-in: the browser's saved login got us in.
   * nothing-saved: the login page showed but the browser filled nothing in. failed: we pressed Enter and are still
   * on the login page.
   */
  result: "not-needed" | "signed-in" | "nothing-saved" | "failed";
  reason?: string;
}

const PASSWORD = "input[type=password]";
const NAME_FIELD =
  "input:not([type=password]):not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([readonly]):not([disabled])";

/** The app is showing a login page: its address says so, or it asks for a password. */
export async function onLoginPage(page: Page): Promise<boolean> {
  try {
    if (LOGIN_RE.test(new URL(page.url()).pathname)) return true;
  } catch {}
  return (
    (await page
      .locator(`${PASSWORD}:visible`)
      .count()
      .catch(() => 0)) > 0
  );
}

/** A field the browser filled in from its saved logins: the password if there is one, else the name. */
async function filledField(page: Page, waitMs: number): Promise<Locator | undefined> {
  const pass = page.locator(`${PASSWORD}:autofill`);
  const name = page.locator(`${NAME_FIELD}:autofill`);
  for (const end = Date.now() + waitMs; ; ) {
    if (await pass.count().catch(() => 0)) return pass.first();
    if (await name.count().catch(() => 0)) return name.first();
    if (Date.now() > end) return undefined;
    await page.waitForTimeout(250);
  }
}

/** On a page that asks for the name alone: its empty name field. */
async function emptyNameField(page: Page): Promise<Locator | undefined> {
  if (await page.locator(`${PASSWORD}:visible`).count()) return undefined;
  const fields = page.locator(`${NAME_FIELD}:visible`);
  for (let i = 0; i < Math.min(await fields.count(), 10); i++) {
    const f = fields.nth(i);
    const hint = await f
      .evaluate((el) => {
        const e = el as HTMLInputElement;
        return `${e.type} ${e.autocomplete} ${e.name} ${e.id} ${e.value ? "filled" : ""}`;
      })
      .catch(() => "");
    if (/\bfilled$/.test(hint)) continue;
    if (/email|user|login|account|identifier/i.test(hint)) return f;
  }
  return undefined;
}

async function press(page: Page, field: Locator, pace: () => Promise<void>) {
  await pace();
  const before = page.url();
  await field.press("Enter");
  await page.waitForURL((u) => u.href !== before, { timeout: 8000 }).catch(() => {});
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await page.waitForTimeout(500);
}

/**
 * Open the app and, if it shows its login page, sign in from the browser's saved login. Runs before anything is
 * recorded, so the login request never ends up in a recording.
 */
export async function signIn(
  page: Page,
  paths: AppPaths,
  startUrl: string,
  /** Waited on before each page load, so a paced capture stays paced. */
  pace: () => Promise<void> = async () => {},
): Promise<SignInOutcome> {
  await pace();
  await page.goto(startUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  if (!(await onLoginPage(page))) return { result: "not-needed" };
  const info = loadSignIn(paths);
  let pressed = false;
  // A login takes at most a few pages: name, password, perhaps a "stay signed in?" question.
  for (let i = 0; i < 4 && (await onLoginPage(page)); i++) {
    const filled = await filledField(page, i === 0 ? 3000 : 2000);
    if (filled) {
      pressed = true;
      await press(page, filled, pace);
      continue;
    }
    const nameField = info.name ? await emptyNameField(page) : undefined;
    if (nameField && info.name) {
      pressed = true;
      await nameField.fill(info.name);
      await press(page, nameField, pace);
      continue;
    }
    break;
  }
  if (!(await onLoginPage(page))) return { result: "signed-in" };
  return pressed
    ? { result: "failed", reason: "the saved login was filled in and sent, and the app is still asking to log in" }
    : {
        result: "nothing-saved",
        reason: "the app showed its login page and the browser had no saved login to fill in",
      };
}
