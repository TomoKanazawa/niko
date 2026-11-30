import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { ensureDir } from "../util.js";

/**
 * Running the recorder out of sight: a per-user background job that starts with the computer and keeps
 * `niko record` running. macOS uses a LaunchAgent, Linux a systemd user unit, Windows a logon task.
 */

const LABEL = "com.useniko.recorder";
const safe = (app: string) => app.replace(/[^a-z0-9.-]/gi, "-");
export const serviceLabel = (app: string) => `${LABEL}.${safe(app)}`;

/** Where the background recorder keeps its folder when none is given. */
export function recorderHome(): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Niko Recorder");
  if (process.platform === "win32")
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Niko Recorder");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "niko-recorder");
}

/** Where job definitions go. NIKO_SERVICE_DIR moves them (tests). */
function serviceDir(): string {
  if (process.env.NIKO_SERVICE_DIR) return ensureDir(process.env.NIKO_SERVICE_DIR);
  if (process.platform === "darwin") return ensureDir(join(homedir(), "Library", "LaunchAgents"));
  if (process.platform === "win32") return ensureDir(join(recorderHome(), "tasks"));
  return ensureDir(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user"));
}

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface ServiceSpec {
  app: string;
  /** The folder whose .niko/ holds the app. */
  cwd: string;
  /** node, and the path of cli.js. */
  node: string;
  cli: string;
}

export interface InstalledService {
  app: string;
  cwd: string;
  file: string;
}

const fileFor = (app: string) =>
  join(
    serviceDir(),
    process.platform === "darwin"
      ? `${serviceLabel(app)}.plist`
      : process.platform === "win32"
        ? `${serviceLabel(app)}.json`
        : `niko-recorder-${safe(app)}.service`,
  );

/** Write the job definition. Returns its file. With `start`, also turn it on now. */
export function installService(spec: ServiceSpec, opts: { start?: boolean } = {}): string {
  const file = fileFor(spec.app);
  const logFile = join(spec.cwd, ".niko", spec.app, "recorder.log");
  const args = [spec.node, spec.cli, "record", "--app", spec.app];
  if (process.platform === "darwin") {
    writeFileSync(
      file,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(serviceLabel(spec.app))}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${xml(spec.cwd)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>300</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`,
    );
    if (opts.start) {
      const domain = `gui/${userInfo().uid}`;
      try {
        execFileSync("launchctl", ["bootout", `${domain}/${serviceLabel(spec.app)}`], { stdio: "ignore" });
      } catch {}
      execFileSync("launchctl", ["bootstrap", domain, file], { stdio: "ignore" });
    }
    return file;
  }
  if (process.platform === "win32") {
    writeFileSync(file, JSON.stringify({ app: spec.app, cwd: spec.cwd, args }, null, 2));
    if (opts.start) {
      const name = `Niko Recorder ${safe(spec.app)}`;
      const run = `cmd /c cd /d "${spec.cwd}" && ${args.map((a) => `"${a}"`).join(" ")} >> "${logFile}" 2>&1`;
      execFileSync("schtasks", ["/Create", "/F", "/SC", "ONLOGON", "/TN", name, "/TR", run], { stdio: "ignore" });
      execFileSync("schtasks", ["/Run", "/TN", name], { stdio: "ignore" });
    }
    return file;
  }
  writeFileSync(
    file,
    `[Unit]
Description=Niko Recorder for ${spec.app}

[Service]
WorkingDirectory=${spec.cwd}
ExecStart=${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}
Restart=always
RestartSec=300
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target
`,
  );
  if (opts.start) {
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    execFileSync("systemctl", ["--user", "enable", "--now", `niko-recorder-${safe(spec.app)}.service`], {
      stdio: "ignore",
    });
  }
  return file;
}

/** Stop the job and remove its definition. Returns false when there was none. */
export function uninstallService(app: string): boolean {
  const file = fileFor(app);
  if (!existsSync(file)) return false;
  try {
    if (process.platform === "darwin")
      execFileSync("launchctl", ["bootout", `gui/${userInfo().uid}/${serviceLabel(app)}`], { stdio: "ignore" });
    else if (process.platform === "win32")
      execFileSync("schtasks", ["/Delete", "/F", "/TN", `Niko Recorder ${safe(app)}`], { stdio: "ignore" });
    else
      execFileSync("systemctl", ["--user", "disable", "--now", `niko-recorder-${safe(app)}.service`], {
        stdio: "ignore",
      });
  } catch {}
  rmSync(file, { force: true });
  return true;
}

/** The background recorders set up on this machine. */
export function listServices(): InstalledService[] {
  const dir = serviceDir();
  const out: InstalledService[] = [];
  for (const f of readdirSync(dir)) {
    const file = join(dir, f);
    const text = (() => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    })();
    if (process.platform === "darwin" && f.startsWith(`${LABEL}.`) && f.endsWith(".plist")) {
      const args = [...text.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
      const app = args[args.indexOf("--app") + 1];
      const cwd = /<key>WorkingDirectory<\/key><string>([^<]*)<\/string>/.exec(text)?.[1];
      if (app && cwd) out.push({ app: unxml(app), cwd: unxml(cwd), file });
    } else if (process.platform === "win32" && f.startsWith(`${LABEL}.`) && f.endsWith(".json")) {
      try {
        const j = JSON.parse(text) as { app: string; cwd: string };
        out.push({ app: j.app, cwd: j.cwd, file });
      } catch {}
    } else if (f.startsWith("niko-recorder-") && f.endsWith(".service")) {
      const app = / --app (\S+)/.exec(text)?.[1];
      const cwd = /^WorkingDirectory=(.*)$/m.exec(text)?.[1];
      if (app && cwd) out.push({ app, cwd, file });
    }
  }
  return out;
}

const unxml = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
