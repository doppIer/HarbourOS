// Wake on request: an app that sleeps when idle (idleStopMinutes > 0) can also
// be opened straight from the browser, not only from inside HarbourOS.
// HarbourOS listens on a port of its own for the app (WAKE_PORTS, default
// 7091-7099). A request there starts the app's containers if they are stopped
// (showing a short "starting" page meanwhile), then forwards everything, HTTP
// and WebSockets, to the app. Every request counts as activity, so the idle
// watcher in apps.ts leaves the app running while someone uses it.
//
// Off by default: an app gets a wake port only once an admin turns on
// "Stop when idle" for it. Rules, the same as the frame proxy plus a few more:
// - Only signed-in HarbourOS users get through, and only they can wake an app.
// - HarbourOS's own cookies are removed before forwarding.
// - Which containers start comes only from the app's saved config, never from
//   the request. HarbourOS and its Docker proxy are never part of an app.
// - Waking is limited: one start per app at a time, a cool-down after a failed
//   start, and at most MAX_WAKING apps starting at once.
// - Incoming X-Forwarded-* headers are dropped and set again by HarbourOS.
// - Every wake and idle stop is written to data/ondemand.log.
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { apps } from "../db.js";
import { env } from "../env.js";
import type { AppConfig } from "../protocol.js";
import { userFromCookieHeader, withoutOurCookies } from "../auth.js";
import { appStatus, ensureStarted, touch } from "./apps.js";
import { appContainers } from "../docker/stacks.js";

const [lo, hi] = (process.env.WAKE_PORTS ?? "7091-7099").split("-").map(Number);
const MAX_WAKING = 3;
const FAIL_COOLDOWN = 30_000;
const servers = new Map<number, { server: http.Server; appId: string; target: string }>();
const failedAt = new Map<string, number>();
const sockets = new Map<string, number>(); // app id -> open WebSockets

// ---------- audit log ----------
const logFile = () => path.join(env.dataDir, "ondemand.log");
/** One JSON line per wake / idle stop; rotated at 1 MB, one old file kept. */
export function audit(action: "wake" | "sleep" | "wake-failed", app: AppConfig, who?: string) {
  try {
    const f = logFile();
    if (fs.existsSync(f) && fs.statSync(f).size > 1024 * 1024) fs.renameSync(f, f + ".1");
    fs.appendFileSync(f, JSON.stringify({ t: new Date().toISOString(), action, app: app.id, name: app.name, by: who ?? "idle watcher" }) + "\n");
  } catch (e) { console.warn("ondemand log:", (e as Error).message); }
}
export function readAudit(limit = 100): unknown[] {
  try {
    return fs.readFileSync(logFile(), "utf8").trim().split("\n").slice(-limit).reverse()
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ---------- which apps get a wake port ----------
/** Sleeps when idle and has containers to start: the only apps that get a wake port. */
export function wakeable(a: AppConfig) {
  return a.startOnDemand && a.idleStopMinutes > 0 && !a.alwaysOn && /^https?:\/\//.test(a.url) && (a.containers.length > 0 || !!a.composeProject);
}

// ---------- the "starting" page (static: nothing from the request is shown) ----------
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page(res: http.ServerResponse, status: number, title: string, text: string, refresh: boolean) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "2",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'", "x-content-type-options": "nosniff",
  });
  res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="2">' : ""}
<title>${esc(title)}</title><style>body{margin:0;height:100vh;display:grid;place-items:center;background:#111214;color:#e8e6e3;font:15px system-ui,sans-serif}
div{text-align:center;max-width:420px;padding:24px}b{display:block;font-size:18px;font-weight:500;margin-bottom:8px}span{color:#8b8d93}
i{display:inline-block;width:18px;height:18px;border:2px solid #3f3db8;border-top-color:transparent;border-radius:50%;animation:r 1s linear infinite;margin-bottom:14px}
@keyframes r{to{transform:rotate(1turn)}}</style></head><body><div>${refresh ? "<i></i>" : ""}<b>${esc(title)}</b><span>${esc(text)}</span></div></body></html>`);
}

type Wake = "ready" | "starting" | "busy" | "failed";
/** Start the app if needed; never waits. Decides from saved config only. */
function wake(appId: string, who: string): Wake {
  const a = apps.get(appId);
  if (!a || !wakeable(a)) return "failed";
  const st = appStatus(a);
  if (st === "running") return "ready";
  if (st === "starting") return "starting";
  if (Date.now() - (failedAt.get(appId) ?? 0) < FAIL_COOLDOWN) return "failed";
  const waking = apps.all().filter((x) => appStatus(x) === "starting").length;
  if (waking >= MAX_WAKING) return "busy";
  if (!appContainers(a).length) return "failed";
  audit("wake", a, who);
  ensureStarted(appId).then(() => failedAt.delete(appId)).catch(() => { failedAt.set(appId, Date.now()); audit("wake-failed", a, who); });
  return "starting";
}

/** Request headers for the app: no HarbourOS cookies, X-Forwarded-* set by us only. */
function forwardHeaders(req: http.IncomingMessage) {
  const h: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!/^x-forwarded-|^forwarded$|^x-real-ip$/i.test(k)) h[k] = v;
  const cookie = withoutOurCookies(req.headers.cookie);
  if (cookie) h.cookie = cookie; else delete h.cookie;
  h["x-forwarded-for"] = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  h["x-forwarded-proto"] = "http";
  if (req.headers.host) h["x-forwarded-host"] = req.headers.host;
  return h;
}

function start(port: number, appId: string, target: URL) {
  const server = http.createServer((req, res) => {
    const user = userFromCookieHeader(req.headers.cookie);
    if (!user) { page(res, 401, "Sign in to HarbourOS first", "Open HarbourOS, sign in, then come back to this address.", false); return; }
    const a = apps.get(appId);
    if (!a) { page(res, 404, "App not found", "This app was removed from HarbourOS.", false); return; }
    const w = wake(appId, user.email);
    if (w !== "ready") {
      if (w === "failed") page(res, 503, `${a.name} couldn't start`, "Check its logs in HarbourOS. It will try again in half a minute.", false);
      else if (w === "busy") page(res, 503, "Other apps are starting", `${a.name} starts as soon as they're up.`, true);
      else page(res, 503, `Starting ${a.name}…`, "This page reloads by itself when it's ready.", true);
      return;
    }
    touch(appId);
    const up = http.request({ host: target.hostname, port: target.port || 80, method: req.method, path: req.url, headers: forwardHeaders(req) }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.statusMessage, r.headers);
      r.pipe(res);
    });
    up.on("error", () => { if (!res.headersSent) page(res, 502, `Can't reach ${a.name}`, "It's running, but didn't answer. Try again in a moment.", true); else res.end(); });
    req.pipe(up);
  });

  server.on("upgrade", (req, sock, head) => {
    const user = userFromCookieHeader(req.headers.cookie);
    if (!user) { sock.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return; }
    // Same-site pages on other ports would otherwise get the user's session here: only the app's own page may connect.
    const origin = req.headers.origin;
    let ok = !origin;
    try { if (origin) ok = new URL(origin).host === String(req.headers.host ?? ""); } catch {}
    if (!ok) { sock.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    if (wake(appId, user.email) !== "ready") { sock.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n"); return; }
    touch(appId);
    const headers = forwardHeaders(req);
    const up = net.connect(Number(target.port || 80), target.hostname, () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(headers).filter(([, v]) => v != null)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`).join("\r\n") + "\r\n\r\n");
      if (head.length) up.write(head);
      sock.pipe(up).pipe(sock);
    });
    sockets.set(appId, (sockets.get(appId) ?? 0) + 1);
    let closed = false;
    const done = () => { if (closed) return; closed = true; sockets.set(appId, Math.max(0, (sockets.get(appId) ?? 1) - 1)); };
    sock.on("close", done); up.on("close", done);
    up.on("error", () => sock.destroy()); sock.on("error", () => up.destroy());
  });
  server.on("error", (e) => console.warn(`Wake proxy on :${port}:`, (e as Error).message));
  server.listen(port, "0.0.0.0");
  servers.set(port, { server, appId, target: target.href });
}

/** Give each wakeable app a port and keep the listeners in step with the config. */
export function syncWakeProxies() {
  const want = apps.all().filter(wakeable);
  const used = new Set(want.map((a) => a.wakePort).filter(Boolean));
  for (const a of want) {
    if (a.wakePort && a.wakePort >= lo && a.wakePort <= hi) continue;
    let given: number | undefined;
    for (let p = lo; p <= hi; p++) if (!used.has(p)) { used.add(p); given = p; break; }
    if (given) apps.put({ ...a, wakePort: given });
    else console.warn(`No free wake port for ${a.name} (WAKE_PORTS ${lo}-${hi} all taken).`);
  }
  const map = new Map<number, AppConfig>();
  for (const a of apps.all()) if (wakeable(a) && a.wakePort) map.set(a.wakePort, a);
  for (const [port, s] of servers) {
    const a = map.get(port);
    if (!a || a.id !== s.appId || new URL(a.url).origin + "/" !== s.target) { s.server.close(); servers.delete(port); }
  }
  for (const [port, a] of map) if (!servers.has(port)) start(port, a.id, new URL(new URL(a.url).origin));
}

// An open WebSocket (a live dashboard, a terminal) is use too, even with no requests.
setInterval(() => { for (const [id, n] of sockets) if (n > 0) touch(id); }, 30_000).unref();
