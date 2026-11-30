#!/usr/bin/env node
// Build "Niko Recorder.app" for macOS: the program a person installs on the machine that can log in to an app.
//
// The app holds its own Node and Niko, so the person needs no terminal. Opening it, or clicking the "Connect" link on
// an invite page (a niko-recorder:// address), runs `niko recorder open`, which takes up the invite, opens the login
// window once and installs the background job.
//
//   node scripts/package-recorder.mjs                       ad-hoc signed: runs on this Mac; other Macs warn
//   NIKO_SIGN_IDENTITY="Developer ID Application: ..." node scripts/package-recorder.mjs
//                                                          signed for distribution; then notarize (printed below)
//
// Output: dist-recorder/Niko Recorder.app and dist-recorder/Niko-Recorder-macos.zip
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.error("The recorder app is built on a Mac (it needs osacompile and codesign).");
  process.exit(1);
}
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(repo, "dist-recorder");
const stage = join(out, "stage");
const app = join(out, "Niko Recorder.app");
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", cwd: repo, ...opts });

rmSync(out, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

console.log("Building Niko...");
run("pnpm", ["--filter", "useniko", "build"]);
console.log("Collecting Niko with its runtime dependencies...");
run("pnpm", ["--filter", "useniko", "deploy", "--prod", join(stage, "niko")]);
// A recorder never builds, so the model SDK (most of the size) stays out. `niko build` says how to add it.
const nm = join(stage, "niko", "node_modules");
for (const d of readdirSync(join(nm, ".pnpm")))
  if (/^@anthropic-ai\+|^@modelcontextprotocol\+/.test(d))
    rmSync(join(nm, ".pnpm", d), { recursive: true, force: true });
rmSync(join(nm, "@anthropic-ai"), { recursive: true, force: true });

// The app itself is a small AppleScript program: it can receive niko-recorder:// links, which a plain script cannot.
const script = join(stage, "main.applescript");
writeFileSync(
  script,
  `on run
	my runNiko({"recorder", "open"})
end run

on open location theURL
	my runNiko({"recorder", "open", "--invite", theURL})
end open location

on runNiko(argv)
	set res to (POSIX path of (path to me)) & "Contents/Resources/"
	set cmd to quoted form of (res & "node") & " " & quoted form of (res & "niko/dist/cli.js")
	repeat with a in argv
		set cmd to cmd & " " & quoted form of (a as text)
	end repeat
	set logFile to (POSIX path of (path to home folder)) & "Library/Logs/Niko Recorder.log"
	try
		do shell script cmd & " >> " & quoted form of logFile & " 2>&1"
	on error msg
		display dialog "Niko Recorder could not finish: " & msg buttons {"OK"} default button 1 with title "Niko Recorder"
	end try
end runNiko
`,
);
run("osacompile", ["-o", app, script]);

const res = join(app, "Contents", "Resources");
cpSync(join(stage, "niko"), join(res, "niko"), { recursive: true, verbatimSymlinks: true });
copyFileSync(process.execPath, join(res, "node"));
chmodSync(join(res, "node"), 0o755);

const plist = join(app, "Contents", "Info.plist");
const pb = (cmd) => {
  try {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", cmd, plist], { stdio: "ignore" });
  } catch {}
};
pb("Delete :CFBundleIdentifier");
pb("Add :CFBundleIdentifier string com.useniko.recorder");
pb("Set :CFBundleName Niko Recorder");
pb("Delete :CFBundleURLTypes");
pb("Add :CFBundleURLTypes array");
pb("Add :CFBundleURLTypes:0 dict");
pb("Add :CFBundleURLTypes:0:CFBundleURLName string com.useniko.recorder");
pb("Add :CFBundleURLTypes:0:CFBundleURLSchemes array");
pb("Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string niko-recorder");
pb(
  `Add :CFBundleShortVersionString string ${JSON.parse(execFileSync("node", ["-p", "JSON.stringify(require('./packages/niko/package.json').version)"], { cwd: repo, encoding: "utf8" }))}`,
);

const identity = process.env.NIKO_SIGN_IDENTITY;
console.log(identity ? `Signing with ${identity}...` : "Signing ad hoc (this Mac only; other Macs will warn)...");
run("codesign", [
  "--force",
  "--deep",
  ...(identity ? ["--options", "runtime", "--timestamp", "--sign", identity] : ["--sign", "-"]),
  app,
]);

const zip = join(out, "Niko-Recorder-macos.zip");
run("ditto", ["-c", "-k", "--keepParent", app, zip]);
rmSync(stage, { recursive: true, force: true });
console.log(`\nBuilt ${app}\n  and ${zip}`);
console.log("Offer the zip on invite pages with: niko serve --recorder-app dist-recorder/Niko-Recorder-macos.zip");
if (identity)
  console.log(
    `Notarize before sending it to anyone:\n  xcrun notarytool submit "${zip}" --keychain-profile <profile> --wait\n  xcrun stapler staple "${app}"`,
  );
if (!existsSync(join(res, "niko", "node_modules", "playwright")))
  console.warn("Warning: playwright is missing from the app.");
