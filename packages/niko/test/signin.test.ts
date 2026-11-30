import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyze } from "../src/analyze/index.js";
import { capture, launchBrowser } from "../src/capture/index.js";
import { checkLogin, loginWindow } from "../src/capture/login.js";
import { type SignInOutcome, loadSignIn, saveSignIn, signIn } from "../src/capture/signin.js";
import { initApp } from "../src/init.js";
import { connect, parseInvite, recordOnce, savedRemote } from "../src/remote/recorder.js";
import { enrollApp, inviteLink, inviteState, issueInvite, serveRecordings } from "../src/remote/server.js";
import type { ServeHandle } from "../src/remote/server.js";
import { installService, listServices, uninstallService } from "../src/remote/service.js";
import { freePorts, markCopyUpdated, up } from "../src/runtime/server.js";
import type { AppConfig } from "../src/types.js";
import { type AppPaths, listCaptures, readEvents } from "../src/util.js";
import { type Clinic, login, startClinic } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "sbx-"));
const PASSWORD = "test-password";

/** Every file under a folder, as paths relative to it. */
function walk(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p, base) : [p.slice(base.length + 1)];
  });
}

/**
 * Put a login in the browser's own password store, the way a person's click on Chrome's "Save" does. Uses the
 * browser's settings page; Niko's code never does this, only tests.
 */
async function saveInBrowser(paths: AppPaths, site: string, user: string, password: string) {
  const context = await launchBrowser(paths, { headless: true, bundledBrowser: true });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto("chrome://password-manager/passwords");
  await page.locator("#addPasswordButton").click({ timeout: 10_000 });
  await page.locator("add-password-dialog #websiteInput input").fill(site);
  await page.locator("add-password-dialog #usernameInput input").fill(user);
  await page.locator("add-password-dialog #passwordInput input").fill(password);
  await page.waitForTimeout(500);
  await page.locator("add-password-dialog #addButton").click({ timeout: 10_000 });
  await page.waitForTimeout(800);
  await context.close();
}

/** A login split over two pages, name first and then password, as many real apps do. */
function startTwoStep(): Promise<{ url: string; server: Server }> {
  const sessions = new Set<string>();
  const page = (b: string) => `<!doctype html><meta charset="utf-8"><title>Two Step</title><body>${b}</body>`;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const sid = /sid=([a-z0-9]+)/.exec(req.headers.cookie ?? "")?.[1];
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const send = (code: number, html: string, h: Record<string, string> = {}) =>
      res.writeHead(code, { "content-type": "text/html", ...h }).end(html);
    if (path === "/login" && req.method === "GET")
      return send(
        200,
        page(
          `<form method="post" action="/login/user"><label>Email <input name="email" autocomplete="username"></label><button>Next</button></form>`,
        ),
      );
    if (path === "/login/user")
      return send(
        200,
        page(
          `<form method="post" action="/login/pass"><input name="email" autocomplete="username" value="${(f.get("email") ?? "").replace(/[^\w@.-]/g, "")}" readonly><label>Password <input name="password" type="password" autocomplete="current-password"></label><button>Sign in</button></form>`,
        ),
      );
    if (path === "/login/pass") {
      if (f.get("password") !== PASSWORD || f.get("email") !== "nurse@clinic.test") return send(401, page("Wrong"));
      const id = Math.random().toString(36).slice(2);
      sessions.add(id);
      return send(302, "", { location: "/home", "set-cookie": `sid=${id}; Path=/; HttpOnly` });
    }
    if (!sid || !sessions.has(sid)) return send(302, "", { location: "/login" });
    return send(200, page("<h1>Home</h1><a href='/home/more'>More</a>"));
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server }),
    ),
  );
}

describe("signing in again from the browser's saved login", () => {
  let clinic: Clinic;
  let paths: AppPaths;
  let config: AppConfig;
  beforeAll(async () => {
    clinic = await startClinic();
    ({ paths, config } = initApp(`${clinic.url}/patients`, { cwd: tmp(), app: "tiny-clinic", realAccount: true }));
    config = { ...config, delaySeconds: 0 };
    await saveInBrowser(paths, clinic.url, "dr.test", PASSWORD);
  });
  afterAll(() => clinic.close());

  it("sees the saved site in the vault, without reading the password", async () => {
    const c = await checkLogin(paths, config, { bundledBrowser: true });
    expect(c.saved).toBe(true);
    expect(c.signedIn).toBe(false);
  });

  it("signs in before recording, and the login request is not in the recording", async () => {
    const outcomes: SignInOutcome[] = [];
    const id = await capture(paths, config, {
      mode: "explore",
      headless: true,
      bundledBrowser: true,
      maxActions: 10,
      onSignIn: (r) => outcomes.push(r),
    });
    expect(outcomes).toEqual([{ result: "signed-in" }]);
    const events = readEvents(join(paths.captures, id));
    const urls = events.filter((e) => e.type === "exchange").map((e) => (e as { url: string }).url);
    expect(urls.some((u) => u.includes("/patients"))).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "exchange" &&
          (e as { method: string }).method === "POST" &&
          /login/.test((e as { url: string }).url),
      ),
    ).toBe(false);
    // The password is in no file Niko wrote: only in the browser's own store, inside its profile.
    for (const f of walk(paths.root).filter((f) => !f.startsWith("profile/")))
      expect(readFileSync(join(paths.root, f), "latin1")).not.toContain(PASSWORD);
    expect(existsSync(join(paths.root, "session-cookies.json"))).toBe(false);
    expect(existsSync(join(paths.captures, id, "har"))).toBe(false);
  });

  it("keeps the session across browser restarts without writing it anywhere", async () => {
    const context = await launchBrowser(paths, { headless: true, bundledBrowser: true });
    const page = context.pages()[0] ?? (await context.newPage());
    const r = await signIn(page, paths, config.startUrl);
    await context.close();
    expect(r.result).toBe("not-needed");
  });

  it("signs in again when the app has dropped the session", async () => {
    clinic.dropSessions();
    const context = await launchBrowser(paths, { headless: true, bundledBrowser: true });
    const page = context.pages()[0] ?? (await context.newPage());
    const r = await signIn(page, paths, config.startUrl);
    expect(r.result).toBe("signed-in");
    expect(new URL(page.url()).pathname).toBe("/patients");
    await context.close();
  });

  it("says when nothing is saved, and does not press anything", async () => {
    const other = initApp(`${clinic.url}/patients`, { cwd: tmp(), app: "tiny-clinic" });
    const context = await launchBrowser(other.paths, { headless: true, bundledBrowser: true });
    const page = context.pages()[0] ?? (await context.newPage());
    const r = await signIn(page, other.paths, other.config.startUrl);
    await context.close();
    expect(r.result).toBe("nothing-saved");
  });
});

describe("a login split over two pages", () => {
  let two: { url: string; server: Server };
  beforeAll(async () => {
    two = await startTwoStep();
  });
  afterAll(() => new Promise<void>((r) => two.server.close(() => r())));

  it("types the kept sign-in name, and the browser fills the password", async () => {
    const { paths } = initApp(`${two.url}/home`, { cwd: tmp(), app: "two" });
    await saveInBrowser(paths, two.url, "nurse@clinic.test", PASSWORD);
    const context = await launchBrowser(paths, { headless: true, bundledBrowser: true });
    const page = context.pages()[0] ?? (await context.newPage());
    expect((await signIn(page, paths, `${two.url}/home`)).result).toBe("nothing-saved");
    saveSignIn(paths, { name: "nurse@clinic.test" });
    const r = await signIn(page, paths, `${two.url}/home`);
    await context.close();
    expect(r.result).toBe("signed-in");
  });

  it("the login window keeps the name from the first page, never the password", async () => {
    const { paths, config } = initApp(`${two.url}/home`, { cwd: tmp(), app: "two" });
    const info = await loginWindow(paths, config, {
      bundledBrowser: true,
      headless: true,
      // Stands in for the person: logs in by hand in the window, then closes it.
      onOpen: async (cdpUrl) => {
        const b = await chromium.connectOverCDP(cdpUrl);
        const p = b.contexts()[0]!.pages()[0]!;
        await p.waitForURL("**/login");
        await p.fill("input[name=email]", "nurse@clinic.test");
        await p.waitForTimeout(1000);
        await p.click("button");
        await p.waitForURL("**/login/user");
        await p.fill("input[name=password]", PASSWORD);
        await p.waitForTimeout(1000);
        await p.click("button");
        await p.waitForURL("**/home");
        await p.close();
        await b.close();
      },
    });
    expect(info.name).toBe("nurse@clinic.test");
    expect(info.loginUrl).toContain("/login");
    expect(loadSignIn(paths).name).toBe("nurse@clinic.test");
    expect(statSync(join(paths.root, "signin.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(paths.root, "signin.json"), "utf8")).not.toContain(PASSWORD);
    const c = await checkLogin(paths, config, { bundledBrowser: true });
    // Logged in, and the session survived the window closing. Nobody clicked "Save", so nothing is in the vault.
    expect(c).toMatchObject({ signedIn: true, saved: false });
  });
});

describe("an invite link and the recorder's own key", () => {
  let clinic: Clinic;
  let server: ServeHandle;
  let serverCwd: string;
  beforeAll(async () => {
    clinic = await startClinic();
    serverCwd = tmp();
    server = await serveRecordings(serverCwd, { port: 0 });
  });
  afterAll(async () => {
    await server.close();
    await clinic.close();
  });

  it("works once, shows a page to the person, and enrols a key that signs every request", async () => {
    const { paths: sp } = enrollApp(`${clinic.url}/`, { cwd: serverCwd, app: "tiny-clinic" });
    const { code } = issueInvite(sp);
    const link = inviteLink(server.url, code);
    expect(parseInvite(`niko-recorder://connect?invite=${encodeURIComponent(link)}`)).toEqual({
      server: server.url,
      code,
    });

    const page = await (await fetch(link)).text();
    expect(page).toContain(new URL(clinic.url).host);
    expect(page).toContain("niko-recorder://connect?invite=");

    const mine = await connect({ invite: link }, tmp());
    expect(inviteState(sp).state).toBe("used");
    const remote = savedRemote(mine.paths)!;
    expect(remote.keyId).toMatch(/^[0-9a-f]{32}$/);
    expect(remote.token).toBeUndefined();
    expect(statSync(join(mine.paths.root, "recorder.json")).mode & 0o777).toBe(0o600);
    // The private key stays here; the receiver holds only the public half.
    const priv = remote.privateKey!.split("\n")[1]!;
    for (const f of walk(serverCwd)) expect(readFileSync(join(serverCwd, f), "utf8")).not.toContain(priv);

    // Used once: a second recorder cannot take it up, and its page says so.
    await expect(connect({ invite: link }, tmp())).rejects.toThrow(/not accepted/);
    expect(await (await fetch(link)).text()).toContain("already been used");

    // Signed requests: accepted when fresh, refused when replayed, tampered with, or old.
    const signed = (ts: number, nonce: string, path = "/app") => {
      const sig = sign(null, Buffer.from(`GET\n${path}\n${ts}\n${nonce}`), remote.privateKey!).toString("base64");
      return { authorization: `Niko-Signature key=${remote.keyId},ts=${ts},nonce=${nonce},sig=${sig}` };
    };
    const h = signed(Date.now(), "a".repeat(32));
    expect((await fetch(`${server.url}/app`, { headers: h })).status).toBe(200);
    expect((await fetch(`${server.url}/app`, { headers: h })).status).toBe(401);
    expect((await fetch(`${server.url}/status`, { headers: signed(Date.now(), "b".repeat(32)) })).status).toBe(401);
    expect(
      (await fetch(`${server.url}/app`, { headers: signed(Date.now() - 10 * 60_000, "c".repeat(32)) })).status,
    ).toBe(401);
    const stranger = generateKeyPairSync("ed25519").privateKey;
    const forged = sign(null, Buffer.from(`GET\n/app\n${Date.now()}\n${"d".repeat(32)}`), stranger).toString("base64");
    expect(
      (
        await fetch(`${server.url}/app`, {
          headers: {
            authorization: `Niko-Signature key=${remote.keyId},ts=${Date.now()},nonce=${"d".repeat(32)},sig=${forged}`,
          },
        })
      ).status,
    ).toBe(401);
  });

  it("refuses an expired invite", async () => {
    const { paths: sp } = enrollApp("https://expired.test/", { cwd: serverCwd, app: "expired" });
    const { code } = issueInvite(sp, -1);
    expect(inviteState(sp).state).toBe("expired");
    await expect(connect({ invite: inviteLink(server.url, code) }, tmp())).rejects.toThrow(/not accepted/);
  });

  it("records through the key, and signs in again by itself when the app logs it out", async () => {
    const { paths: sp } = enrollApp(`${clinic.url}/patients`, { cwd: serverCwd, app: "clinic-two" });
    const mine = await connect({ invite: inviteLink(server.url, issueInvite(sp).code) }, tmp());
    const config = { ...mine.config, delaySeconds: 0 };
    const remote = savedRemote(mine.paths)!;
    await saveInBrowser(mine.paths, clinic.url, "dr.test", PASSWORD);
    const opts = { bundledBrowser: true, maxActions: 30 };

    const first = await recordOnce(mine.paths, config, remote, opts);
    expect(first.state).toBe("recorded");
    await server.idle();
    expect(listCaptures(sp)).toEqual([first.capture]);

    clinic.dropSessions();
    const lines: string[] = [];
    const again = await recordOnce(mine.paths, config, remote, { ...opts, log: (l) => lines.push(l) });
    expect(again.state).toBe("unchanged");
    expect(lines).toContain("Signed in from the browser's saved login.");
  });

  it("stops trying after two failed sign-ins in a row, and tells the receiver", async () => {
    const { paths: sp } = enrollApp(`${clinic.url}/patients`, { cwd: serverCwd, app: "clinic-wrong" });
    const mine = await connect({ invite: inviteLink(server.url, issueInvite(sp).code) }, tmp());
    const config = { ...mine.config, delaySeconds: 0 };
    const remote = savedRemote(mine.paths)!;
    await saveInBrowser(mine.paths, clinic.url, "dr.test", "an-old-password");
    const opts = { bundledBrowser: true, maxActions: 5 };
    expect((await recordOnce(mine.paths, config, remote, opts)).state).toBe("not-logged-in");
    const second = await recordOnce(mine.paths, config, remote, opts);
    expect(second.state).toBe("sign-in-stopped");
    const third = await recordOnce(mine.paths, config, remote, opts);
    expect(third.state).toBe("sign-in-stopped");
    const status = await (await fetch(`${server.url}/status`, { headers: { authorization: "x" } })).status;
    expect(status).toBe(401);
    expect(JSON.parse(readFileSync(join(sp.run, "serve.json"), "utf8")).recorder.state).toBe("sign-in-stopped");
  });
});

describe("the background recorder job", () => {
  it("is written, listed and removed", () => {
    process.env.NIKO_SERVICE_DIR = tmp();
    try {
      const cwd = tmp();
      const file = installService({ app: "tiny-clinic", cwd, node: "/usr/bin/node", cli: "/opt/niko/cli.js" });
      const text = readFileSync(file, "utf8");
      expect(text).toContain("tiny-clinic");
      expect(text).toContain("/opt/niko/cli.js");
      if (process.platform === "darwin") {
        expect(text).toContain("<key>RunAtLoad</key><true/>");
        expect(text).toContain("<key>KeepAlive</key><true/>");
      }
      expect(listServices()).toEqual([{ app: "tiny-clinic", cwd, file }]);
      expect(uninstallService("tiny-clinic")).toBe(true);
      expect(listServices()).toEqual([]);
    } finally {
      Reflect.deleteProperty(process.env, "NIKO_SERVICE_DIR");
    }
  });
});

describe("running copies", () => {
  it("take in a new recording without a restart, and several run at once", async () => {
    const clinic = await startClinic();
    try {
      const cwd = tmp();
      const { paths, config } = initApp(`${clinic.url}/`, { cwd, app: "tiny-clinic" });
      await capture(paths, config, {
        mode: "script",
        headless: true,
        bundledBrowser: true,
        signIn: false,
        script: async (page) => {
          await login(page);
        },
      });
      analyze(paths, config);
      const other = initApp(`${clinic.url}/`, { cwd, app: "second" });
      writeFileSync(other.paths.config, readFileSync(paths.config, "utf8").replace("app: tiny-clinic", "app: second"));
      const { cpSync } = await import("node:fs");
      cpSync(paths.captures, other.paths.captures, { recursive: true });
      analyze(other.paths, other.config);

      const a = await freePorts(18877, 18878, 19333);
      const reloads: string[] = [];
      const one = await up(paths, config, {
        proxyPort: a.proxy,
        controlPort: a.control,
        onReload: (why) => reloads.push(why),
      });
      const b = await freePorts(18877, 18878, 19333);
      expect(b).toEqual({ proxy: 18887, control: 18888, cdp: 19343 });
      const two = await up(other.paths, other.config, { proxyPort: b.proxy, controlPort: b.control });
      try {
        for (const port of [a.control, b.control])
          expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toMatchObject({ ok: true });
        markCopyUpdated(paths, "recording 20260101-000000");
        for (let i = 0; i < 30 && !reloads.length; i++) await new Promise((r) => setTimeout(r, 200));
        expect(reloads).toEqual(["recording 20260101-000000"]);
      } finally {
        await one.stop();
        await two.stop();
      }
    } finally {
      await clinic.close();
    }
  });
});
