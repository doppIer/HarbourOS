// What the admin answered to "should <container> sleep when idle?", kept by
// container name (compose recreates containers with new ids, names stay).
// Only decides whether HarbourOS asks again; turning sleep on is still a
// setting on the app, so nothing here starts or stops anything.
import fs from "node:fs";
import path from "node:path";
import { env } from "../env.js";

export type Decision = "always-on" | "yes" | { snoozeUntil: number };
const SNOOZE = 7 * 86400e3;
const file = () => path.join(env.dataDir, "ondemand.json");

let cache: Record<string, Decision> | null = null;
export function decisions(): Record<string, Decision> {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(file(), "utf8")).decisions ?? {}; } catch { cache = {}; }
  return cache!;
}

export function setDecision(name: string, d: "always-on" | "yes" | "snooze" | "clear") {
  const all = { ...decisions() };
  if (d === "clear") delete all[name];
  else all[name] = d === "snooze" ? { snoozeUntil: Date.now() + SNOOZE } : d;
  fs.mkdirSync(env.dataDir, { recursive: true });
  const tmp = file() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ decisions: all }, null, 2) + "\n");
  fs.renameSync(tmp, file());
  cache = all;
  return all;
}
