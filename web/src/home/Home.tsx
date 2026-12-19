import { useEffect, useState } from "preact/hooks";
import { stats, containers, apps, dialog, isAdmin, CONTAINER_DRAG, appHost, type App } from "../store";
import { api } from "../lib/ws";
import { Icon } from "../icons/Icon";
import { Tile, loadLayout, saveLayout, type LayoutItem, type Size } from "../widgets/runtime";
import { fmt } from "../widgets/ui";
import type { ContainerInfo } from "../../../server/src/protocol";
import { Guide, markGuide } from "./Guide";
import { np, watchNowPlaying, control } from "../lib/nowplaying";
import { openMenu, menuHandlers, type MenuItem } from "../shell/ContextMenu";

/** HarbourOS's own containers (the project was called "harboros" before 1.0.8). */
const isSelf = (c: ContainerInfo) => /^harbou?ros$/.test(c.stack ?? "");
/** HarbourOS or a Docker socket proxy (the server never starts/stops these as part of an app). */
const isHarbourLike = (c: ContainerInfo) => isSelf(c) || /docker-socket-proxy|^harbou?ros/.test(c.image);

const SIZES: Size[] = ["s", "m", "tall", "l", "w"];
/** Columns × rows dragged to → the nearest tile size (s 1×1, m 2×1, tall 1×2, l 3×2, w 4×2). */
function snap(c: number, h: number, cols: number): Size {
  if (h <= 1) return c <= 1 ? "s" : "m";
  if (c <= 1) return "tall";
  return c >= cols ? "w" : "l";
}
const greet = () => { const h = new Date().getHours(); return h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; };
const IDLE_DAY = 86400e3;

/** The sidebar app a container belongs to (by name or compose project), if any. */
/** A container can be in more than one app: prefer the one that sleeps when idle. */
const appOf = (c: ContainerInfo): App | undefined => {
  const mine = apps.value.filter((a) => a.containers.includes(c.name) || (!!a.composeProject && a.composeProject === c.stack));
  return mine.find(sleepsWhenIdle) ?? mine[0];
};
/** Sleeps when idle: stopped after a while unused, woken when opened. */
const sleepsWhenIdle = (a?: App) => !!a && a.startOnDemand && a.idleStopMinutes > 0 && !a.alwaysOn;

function attention(list: ContainerInfo[]) {
  return list.filter((c) => c.state === "restarting" || c.health === "unhealthy" || c.restartCount > 3 ||
    (c.state === "running" && c.idleSince && Date.now() - c.idleSince > IDLE_DAY && (c.mem ?? 0) > 512 * 2 ** 20));
}

export function Home() {
  const [layout, setLayout] = useState<LayoutItem[]>([]);
  const [editing, setEditing] = useState(false);
  // While dragging a tile's corner: which tile, and the size it would snap to.
  const [preview, setPreview] = useState<{ i: number; size: Size } | null>(null);
  const startResize = (e: PointerEvent, i: number) => {
    e.preventDefault(); e.stopPropagation();
    const tile = (e.currentTarget as HTMLElement).closest(".tile") as HTMLElement;
    const grid = tile.parentElement!.closest(".grid") as HTMLElement;
    const cs = getComputedStyle(grid);
    const gap = parseFloat(cs.columnGap) || 0, cols = cs.gridTemplateColumns.split(" ").length;
    const colW = (grid.clientWidth - gap * (cols - 1)) / cols, rowH = parseFloat(cs.gridAutoRows) || 132;
    const r = tile.getBoundingClientRect();
    let size = layout[i].size;
    const move = (ev: PointerEvent) => {
      const c = Math.max(1, Math.min(cols, Math.round((r.width + ev.clientX - e.clientX + gap) / (colW + gap))));
      const h = Math.max(1, Math.round((r.height + ev.clientY - e.clientY + gap) / (rowH + gap)));
      size = snap(c, h, cols);
      setPreview({ i, size });
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      setPreview(null);
      if (size !== layout[i].size) { const l = [...layout]; l[i] = { ...l[i], size }; update(l); }
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  };
  const [available, setAvailable] = useState<string[]>([]);
  const [dragI, setDragI] = useState<number | null>(null);

  useEffect(() => { loadLayout().then(setLayout); watchNowPlaying(); }, []);
  useEffect(() => { if (editing) api<string[]>("/api/widgets").then(setAvailable); }, [editing]);

  const update = (l: LayoutItem[]) => { setLayout(l); saveLayout(l); markGuide("customize"); };
  const s = stats.value;
  const list = containers.value;
  const att = attention(list);
  const running = list.filter((c) => c.state === "running").length;

  const lede = !s ? "Connecting…" : att.length
    ? <>{att.length} container{att.length > 1 ? "s" : ""} need attention. <b>{att[0].name}</b> {describe(att[0])}.</>
    : <>All systems calm. <b>{running}</b> of {list.length} containers running.</>;

  return (
    <div class="home">
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <h1>{greet()}</h1>
          <div class="lede">{lede}</div>
        </div>
        <NowPill />
        {isAdmin.value && (
          <button class="btn" onClick={() => setEditing(!editing)}>
            <Icon name="solar:widget-add-linear" size={15} />{editing ? "Done" : "Customize"}
          </button>
        )}
      </div>
      {isAdmin.value && !editing && <Guide onCustomize={() => setEditing(true)} />}

      {editing && (
        <div class="rows" style={{ marginBottom: 12, padding: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span class="muted" style={{ fontSize: 12.5 }}>Drag tiles to reorder. Add:</span>
          {available.filter((w) => w !== "nowplaying").map((w) => (
            <button key={w} class="btn" onClick={() => update([...layout, { widget: w, size: "s" }])}>
              <Icon name="solar:add-circle-linear" size={14} />{w}
            </button>
          ))}
          <span class="dim" style={{ fontSize: 12, width: "100%" }}>
            Each tile is a file in <span class="mono">data/widgets/</span>. Edit it and the tile reloads by itself.
          </span>
        </div>
      )}

      <div class="grid">
        {layout.map((item, i) => item.widget === "nowplaying" ? null : ( // music lives in the pill up top
          <div key={item.widget + i} style={{ display: "contents" }}>
            {editing ? (
              <div class={`tile ${preview?.i === i ? preview.size : item.size} edit`} draggable={preview == null}
                onDragStart={() => setDragI(i)} onDragOver={(e) => e.preventDefault()}
                onDrop={() => { if (dragI == null) return; const l = [...layout]; const [m] = l.splice(dragI, 1); l.splice(i, 0, m); update(l); setDragI(null); }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span class="mono" style={{ fontSize: 12.5 }}>{item.widget}</span>
                  <span style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
                    <button class="btn" title="Change size" onClick={() => { const l = [...layout]; l[i] = { ...item, size: SIZES[(SIZES.indexOf(item.size) + 1) % SIZES.length] }; update(l); }}>{item.size.toUpperCase()}</button>
                    <button class="iconbtn" aria-label="Remove tile" onClick={() => update(layout.filter((_, j) => j !== i))}><Icon name="solar:trash-bin-minimalistic-linear" size={15} /></button>
                  </span>
                </div>
                <span class="resize-grip" title="Drag to resize" aria-hidden="true"
                  onPointerDown={(e) => startResize(e, i)} onDragStart={(e) => e.preventDefault()} />
              </div>
            ) : (
              <div style={{ display: "contents" }}>
                <Tile item={item} editing={false} onEdit={() => setEditing(true)} />
              </div>
            )}
          </div>
        ))}
      </div>

      <div class="sec-title" id="activity">Activity</div>
      <div class="rows">
        {att.length === 0 && <div class="row muted"><Icon name="solar:check-circle-linear" />Nothing needs you right now.</div>}
        {att.map((c) => <AttentionRow key={c.id} c={c} />)}
      </div>

      {isAdmin.value && <AskSleep list={list} />}

      <div class="sec-title" id="containers">Containers <span class="dim mono" style={{ fontSize: 12, fontWeight: 400 }}>{list.length}</span></div>
      <ContainerTable list={list} />
    </div>
  );
}

/** What the server's speaker is playing, as a small live pill top right, like on the wall. */
function NowPill() {
  const n = np.value;
  if (!n || n.state === "stopped" || !n.title) return null;
  const playing = n.state === "playing";
  return (
    <div class={`home-np ${playing ? "" : "paused"}`} title={`${n.title} · ${n.artist}${n.device ? ` · from ${n.device}` : ""}`}>
      <span class="np-eq"><i /><i /><i /></span>
      <span class="home-np-text">{n.title}{n.artist && <span class="dim"> · {n.artist}</span>}</span>
      {n.controls && (
        <button class="home-np-btn" aria-label={playing ? "Pause" : "Play"} onClick={() => control("playpause").catch(() => {})}>
          <Icon name={playing ? "solar:pause-bold" : "solar:play-bold"} size={13} />
        </button>
      )}
    </div>
  );
}

function describe(c: ContainerInfo) {
  if (c.restartCount > 3) return `restarted ${c.restartCount} times`;
  if (c.health === "unhealthy") return "is unhealthy";
  if (c.state === "restarting") return "is restarting";
  return `has been idle for ${fmt.ago(c.idleSince!)} using ${fmt.bytes(c.mem ?? 0)}`;
}

function AttentionRow({ c }: { c: ContainerInfo }) {
  const idle = c.idleSince && c.restartCount <= 3 && c.health !== "unhealthy";
  const op = (o: string) => api(`/api/containers/${encodeURIComponent(c.name)}/${o}`, { method: "POST" });
  return (
    <div class="row">
      <span style={{ color: idle ? "var(--t3)" : "var(--err)", display: "flex" }}>
        <Icon name={idle ? "solar:moon-sleep-linear" : "solar:danger-circle-linear"} />
      </span>
      <b style={{ fontWeight: 500 }}>{c.name}</b>
      <span class="muted grow">{describe(c)}{c.stack ? ` · ${c.stack}` : ""}</span>
      {isAdmin.value && <button class="btn" onClick={() => (dialog.value = { kind: "logs", container: c.name })}>Logs</button>}
      {!isAdmin.value ? null : idle ? <button class="btn" onClick={() => op("stop")}>Stop</button> : <button class="btn" onClick={() => op("restart")}>Restart</button>}
      {isAdmin.value && !isSelf(c) && <button class="btn danger" onClick={() => confirmRemove([c.name]) && op("remove")}>Remove</button>}
    </div>
  );
}

/** Published ports as links to this server (the address HarbourOS is open on). */
function Ports({ c }: { c: ContainerInfo }) {
  const [all, setAll] = useState(false);
  const ports = c.ports ?? [];
  const SHOW = 4; // a few chips, then "+N", so the row buttons stay on screen
  const app = appOf(c);
  const wake = sleepsWhenIdle(app) && app!.wakePort && showsWake(c, app!)
    ? <a class="port-chip wake" href={`http://${appHost()}:${app!.wakePort}`} target="_blank" rel="noopener" draggable={false}
        title={`Opens ${app!.name}, starting it first if it's asleep`}>wake :{app!.wakePort} ↗</a>
    : null;
  if (!ports.length) return wake ?? <span class="dim">–</span>;
  const shown = all ? ports : ports.slice(0, SHOW);
  return <>{wake}{shown.map((p) => {
    const bound = p.ip && !["0.0.0.0", "::", ""].includes(p.ip) ? p.ip : "";
    const local = /^127\.|^::1$/.test(bound) && !/^(127\.|localhost$)/.test(location.hostname);
    const host = bound ? (bound.includes(":") ? `[${bound}]` : bound) : appHost();
    const label = `${p.public}${p.public !== p.private ? `→${p.private}` : ""}${p.type === "udp" ? "/udp" : ""}`;
    if (local || p.type !== "tcp") return <span key={label} class="port-chip" style={{ color: "var(--t3)" }} title={local ? "Only reachable on the server itself" : "UDP"}>{label}</span>;
    const url = `${[443, 8443, 9443].includes(p.private) ? "https" : "http"}://${host}:${p.public}`;
    return <a key={label} class="port-chip" href={url} target="_blank" rel="noopener" draggable={false} title={url}>{label} ↗</a>;
  })}{ports.length > SHOW && (
    <button class="port-chip port-more" onClick={() => setAll(!all)} title={all ? "Show fewer" : ports.slice(SHOW).map((p) => p.public).join(", ")}>
      {all ? "less" : `+${ports.length - SHOW}`}
    </button>
  )}</>;
}

/** Removing deletes the container; its named volumes (data) and image stay. */
function confirmRemove(names: string[]) {
  return confirm(`Remove ${names.length > 1 ? `${names.length} containers` : names[0]}?\n\n${names.length > 1 ? names.join("\n") + "\n\n" : ""}` +
    "The container is deleted (stopped first if running). Its volumes and image are kept, so data isn't lost.\n" +
    "If it belongs to a compose stack, `docker compose up` will create it again.");
}

function ContainerTable({ list }: { list: ContainerInfo[] }) {
  const [sort, setSort] = useState<"name" | "cpu" | "mem">("name");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<Filter>("all");
  const query = q.trim().toLowerCase();
  const rows = list.filter((c) => matches(c, only) && (!query || [c.name, c.image, c.stack ?? ""].some((t) => t.toLowerCase().includes(query)))).sort((a, b) => sort === "name" ? (a.stack ?? a.name).localeCompare(b.stack ?? b.name) || a.name.localeCompare(b.name) : sort === "cpu" ? (b.cpu ?? -1) - (a.cpu ?? -1) : (b.mem ?? -1) - (a.mem ?? -1));
  const self = isSelf; // stopping these would cut you off
  const op = (n: string, o: string) => api(`/api/containers/${encodeURIComponent(n)}/${o}`, { method: "POST" }).catch((e) => setMsg((e as Error).message));
  const color = (c: ContainerInfo) => c.state === "running" ? (c.health === "unhealthy" ? "var(--err)" : c.health === "starting" ? "var(--warn)" : "var(--ok)") : c.state === "restarting" ? "var(--err)" : "var(--t4)";

  // Drop selections of containers that went away.
  const names = new Set(list.map((c) => c.name));
  const picked = [...sel].filter((n) => names.has(n));
  const toggle = (n: string) => { const s = new Set(sel); s.has(n) ? s.delete(n) : s.add(n); setSel(s); setMsg(""); };
  const selectable = rows.filter((c) => !self(c));
  const allOn = selectable.length > 0 && selectable.every((c) => sel.has(c.name));
  const pickedRunning = picked.filter((n) => list.find((c) => c.name === n)?.state === "running");
  const pickedStopped = picked.filter((n) => list.find((c) => c.name === n)?.state !== "running");
  const pickedSleepy = [...new Map(picked.flatMap((n) => sleepyAppsOf(list.find((c) => c.name === n)!)).map((a) => [a.id, a])).values()];

  const bulk = async (o: "stop" | "start" | "restart" | "remove", targets: string[]) => {
    if (!targets.length) return;
    if (o === "remove" && !confirmRemove(targets)) return;
    if (o === "stop" && !confirm(`Stop ${targets.length} container${targets.length > 1 ? "s" : ""}?\n\n${targets.join("\n")}`)) return;
    setBusy(o); setMsg("");
    try {
      const r = await api<{ results: { name: string; ok: boolean; error?: string }[] }>("/api/containers/bulk", { method: "POST", json: { names: targets, op: o } });
      const bad = r.results.filter((x) => !x.ok);
      setMsg(bad.length ? `Couldn't ${o} ${bad.map((x) => `${x.name} (${x.error})`).join(", ")}` : "");
      if (!bad.length) setSel(new Set());
    } catch (e) { setMsg((e as Error).message); } finally { setBusy(""); }
  };

  const counts = Object.fromEntries(FILTERS.map(([k]) => [k, list.filter((c) => matches(c, k)).length])) as Record<Filter, number>;

  return (
    <>
      <div class="ct-tools">
        <label class="ct-search">
          <Icon name="solar:magnifer-linear" size={15} />
          <input type="search" placeholder="Search containers" aria-label="Search containers" value={q} onInput={(e) => setQ(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setQ(""); e.currentTarget.blur(); } }} id="ct-search" />
          <kbd class="dim">/</kbd>
        </label>
        <div class="ct-chips" role="group" aria-label="Show">
          {FILTERS.filter(([k]) => k === "all" || counts[k] > 0 || only === k).map(([k, label]) => (
            <button key={k} class={`ct-chip${only === k ? " on" : ""}`} aria-pressed={only === k} onClick={() => setOnly(k)}>
              {label} <span class="dim">{counts[k]}</span>
            </button>
          ))}
        </div>
      </div>
      {isAdmin.value && picked.length > 0 && (
        <div class="bulkbar">
          <span><b>{picked.length}</b> selected</span>
          {pickedRunning.length > 0 && <button class="btn danger" disabled={!!busy} onClick={() => bulk("stop", pickedRunning)}><Icon name="solar:stop-circle-linear" size={15} />{busy === "stop" ? "Stopping…" : `Stop ${pickedRunning.length}`}</button>}
          {pickedRunning.length > 0 && <button class="btn" disabled={!!busy} onClick={() => bulk("restart", pickedRunning)}><Icon name="solar:restart-linear" size={15} />{busy === "restart" ? "Restarting…" : "Restart"}</button>}
          {pickedStopped.length > 0 && <button class="btn" disabled={!!busy} onClick={() => bulk("start", pickedStopped)}><Icon name="solar:play-circle-linear" size={15} />{busy === "start" ? "Starting…" : `Start ${pickedStopped.length}`}</button>}
          {pickedSleepy.length > 0 && <button class="btn" disabled={!!busy} title={pickedSleepy.map((a) => a.name).join(", ")}
            onClick={async () => {
              if (!confirm(`Stop letting ${pickedSleepy.length > 1 ? `${pickedSleepy.length} apps` : pickedSleepy[0].name} sleep?\n\n${pickedSleepy.map((a) => a.name).join("\n")}\n\nThey start now and keep running.`)) return;
              setBusy("keep"); setMsg("");
              try { for (const a of pickedSleepy) await keepRunning(a); setSel(new Set()); } catch (e) { setMsg((e as Error).message); } finally { setBusy(""); }
            }}><Icon name="solar:sun-2-linear" size={15} />{busy === "keep" ? "Saving…" : `Keep running${pickedSleepy.length > 1 ? ` ${pickedSleepy.length}` : ""}`}</button>}
          <button class="btn danger" disabled={!!busy} onClick={() => bulk("remove", picked)}><Icon name="solar:trash-bin-trash-linear" size={15} />{busy === "remove" ? "Removing…" : `Remove ${picked.length}`}</button>
          <button class="btn" style={{ marginLeft: "auto" }} onClick={() => setSel(new Set())}>Clear</button>
        </div>
      )}
      {msg && <div class="err-text" style={{ margin: "0 0 8px" }}>{msg}</div>}
      <div class="rows" style={{ overflowX: "auto" }}>
        <table class="ct">
          <thead><tr>
            {isAdmin.value && <th style={{ width: 28 }}><input type="checkbox" aria-label="Select all" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(selectable.map((c) => c.name)))} /></th>}
            <th style={{ cursor: "pointer" }} onClick={() => setSort("name")}>Name</th>
            <th class="hide-sm">Stack</th><th>State</th><th>Ports</th>
            <th style={{ cursor: "pointer" }} onClick={() => setSort("cpu")}>CPU</th>
            <th style={{ cursor: "pointer" }} onClick={() => setSort("mem")}>RAM</th>
            <th class="hide-sm">Uptime</th><th class="hide-sm">Restarts</th><th />
          </tr></thead>
          <tbody class="mono">
            {rows.length === 0 && <tr><td colSpan={10} class="muted" style={{ fontFamily: "inherit", padding: 16 }}>No containers match{q ? ` “${q}”` : ""}.</td></tr>}
            {rows.map((c) => (
              <tr key={c.id} class={sel.has(c.name) ? "on" : ""} draggable={isAdmin.value}
                {...(isAdmin.value && sleepsWhenIdle(appOf(c)) ? menuHandlers(() => sleepMenu(c, setMsg)) : {})}
                title={isAdmin.value ? "Drag onto the sidebar to add it as an app" : undefined}
                onDragStart={(e) => { e.dataTransfer!.setData(CONTAINER_DRAG, c.name); e.dataTransfer!.setData("text/plain", c.name); e.dataTransfer!.effectAllowed = "copy"; }}>
                {isAdmin.value && <td>{self(c) ? <span title="HarbourOS itself" class="dim">–</span> : <input type="checkbox" aria-label={`Select ${c.name}`} checked={sel.has(c.name)} onChange={() => toggle(c.name)} />}</td>}
                <td>{c.name}</td>
                <td class="hide-sm muted">{c.stack ?? "–"}</td>
                <td style={{ color: color(c) }}>● {c.state}{c.health ? ` (${c.health})` : ""}</td>
                <td class="ports"><Ports c={c} /></td>
                <td>{c.cpu != null ? `${c.cpu.toFixed(1)}%` : "–"}</td>
                <td>{c.mem ? fmt.bytes(c.mem).toString() : "–"}</td>
                <td class="hide-sm muted">{c.state === "running" && c.startedAt ? fmt.ago(Date.parse(c.startedAt)) : "–"}</td>
                <td class="hide-sm" style={{ color: c.restartCount > 3 ? "var(--err)" : undefined }}>{c.restartCount}</td>
                <td class="acts">{isAdmin.value && <>
                  {sleepsWhenIdle(appOf(c)) && <button class="iconbtn" aria-label={`Sleep settings for ${appOf(c)!.name}`} title="Sleep settings"
                    onClick={(e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); openMenu(r.left - 200, r.bottom + 4, sleepMenu(c, setMsg)); }}>
                    <Icon name="solar:moon-sleep-linear" size={15} /></button>}
                  {c.state === "running"
                    ? <><button class="iconbtn" aria-label={`Restart ${c.name}`} title="Restart" onClick={() => op(c.name, "restart")}><Icon name="solar:restart-linear" size={15} /></button>
                        {!self(c) && <button class="iconbtn" aria-label={`Stop ${c.name}`} title="Stop" onClick={() => confirm(`Stop ${c.name}?`) && op(c.name, "stop")}><Icon name="solar:stop-circle-linear" size={15} /></button>}</>
                    : <button class="iconbtn" aria-label={`Start ${c.name}`} title="Start" onClick={() => op(c.name, "start")}><Icon name="solar:play-circle-linear" size={15} /></button>}
                  {!self(c) && <button class="iconbtn" aria-label={`Remove ${c.name}`} title="Remove" onClick={() => confirmRemove([c.name]) && op(c.name, "remove")}><Icon name="solar:trash-bin-trash-linear" size={15} /></button>}
                  <button class="iconbtn" aria-label={`Logs of ${c.name}`} title="Logs" onClick={() => (dialog.value = { kind: "logs", container: c.name })}><Icon name="solar:document-text-linear" size={15} /></button>
                </>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

type Filter = "all" | "running" | "stopped" | "asleep" | "auto";
const FILTERS: [Filter, string][] = [["all", "All"], ["running", "Running"], ["stopped", "Stopped"], ["asleep", "Asleep"], ["auto", "Sleeps when idle"]];
function matches(c: ContainerInfo, f: Filter) {
  const auto = sleepsWhenIdle(appOf(c));
  if (f === "running") return c.state === "running";
  if (f === "stopped") return c.state !== "running" && !auto;
  if (f === "asleep") return c.state !== "running" && auto;
  if (f === "auto") return auto;
  return true;
}

// "/" anywhere on the page (outside a text field) jumps to the container search.
if (typeof window !== "undefined") window.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return;
  const el = document.getElementById("ct-search") as HTMLInputElement | null;
  if (el) { e.preventDefault(); el.focus(); }
});

type Decision = "always-on" | "yes" | { snoozeUntil: number };
const DEFAULT_IDLE = 15;

/** Asks the admin, one container at a time, whether it should sleep when idle.
 *  Nothing sleeps until they say yes. Never asked for HarbourOS itself, for
 *  containers that already sleep or are "always on", or for ones with no web
 *  page to open (no published port and not part of an app, e.g. a database). */
function AskSleep({ list }: { list: ContainerInfo[] }) {
  const [dec, setDec] = useState<Record<string, Decision> | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { api<{ decisions: Record<string, Decision> }>("/api/ondemand").then((r) => setDec(r.decisions)).catch(() => setDec({})); }, []);
  if (!dec) return null;
  const asked = (n: string) => { const d = dec[n]; return !!d && (typeof d === "string" || d.snoozeUntil > Date.now()); };
  const c = list.find((c) => {
    if (isHarbourLike(c) || asked(c.name)) return false;
    const a = appOf(c);
    if (a && (a.alwaysOn || sleepsWhenIdle(a) || !a.startOnDemand)) return false;
    return !!a || (c.ports ?? []).some((p) => p.type === "tcp");
  });
  if (!c) return null;
  const app = appOf(c);
  const label = app?.name ?? c.name;

  const answer = async (d: "yes" | "always-on" | "snooze") => {
    setBusy(true); setErr("");
    try {
      if (d === "yes") {
        if (app) {
          await api(`/api/apps/${app.id}`, { method: "PUT", json: { ...app, status: undefined, startOnDemand: true, idleStopMinutes: DEFAULT_IDLE, alwaysOn: false } });
        } else {
          // Not an app yet: open "Add app" filled in, so the admin checks the address before it can sleep.
          const port = (c.ports ?? []).find((p) => p.type === "tcp");
          dialog.value = { kind: "add-app", app: {
            name: c.name, icon: "solar:widget-linear", url: port ? `${[443, 8443, 9443].includes(port.private) ? "https" : "http"}://${appHost()}:${port.public}` : "",
            containers: c.stack ? [] : [c.name], composeProject: c.stack, startOnDemand: true, idleStopMinutes: DEFAULT_IDLE,
            alwaysOn: false, startOnBoot: false, section: "Apps", pinned: true,
          } as unknown as App };
        }
      }
      if (d !== "yes" && app) await api(`/api/apps/${app.id}`, { method: "PUT", json: { ...app, status: undefined, alwaysOn: d === "always-on" ? true : app.alwaysOn } });
      const r = await api<{ decisions: Record<string, Decision> }>(`/api/ondemand/decisions/${encodeURIComponent(c.name)}`, { method: "PUT", json: { decision: d } });
      setDec(r.decisions);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div class="ask-sleep">
      <span class="ask-icon"><Icon name="solar:moon-sleep-linear" size={18} /></span>
      <div class="grow">
        <b>{`Let ${label} sleep when you're not using it?`}</b>
        <div class="muted">
          HarbourOS stops it after {DEFAULT_IDLE} minutes without use{c.mem ? ` (frees about ${fmt.bytes(c.mem)})` : ""} and starts it again when you open it, from here or from its wake address.
        </div>
        {err && <div class="err-text">{err}</div>}
      </div>
      <div class="ask-acts">
        <button class="btn primary" disabled={busy} onClick={() => answer("yes")}>{app ? "Yes, let it sleep" : "Yes, set it up"}</button>
        <button class="btn" disabled={busy} onClick={() => answer("always-on")}>No, keep it running</button>
        <button class="btn" disabled={busy} onClick={() => answer("snooze")}>Ask later</button>
      </div>
    </div>
  );
}

/** An app's wake chip goes on one row, not on every container of its stack: the
 *  containers with published ports, or else the first one by name (e.g. the
 *  app server, not its database). */
function showsWake(c: ContainerInfo, a: App) {
  const mine = containers.value.filter((x) => appOf(x)?.id === a.id);
  const withPorts = mine.filter((x) => (x.ports ?? []).length);
  if (withPorts.length) return withPorts.some((x) => x.id === c.id);
  return [...mine].sort((x, y) => x.name.localeCompare(y.name))[0]?.id === c.id;
}

const putApp = (a: App, patch: Partial<App>) => api(`/api/apps/${a.id}`, { method: "PUT", json: { ...a, status: undefined, ...patch } });

const memberOf = (c: ContainerInfo, a: App) => a.containers.includes(c.name) || (!!a.composeProject && a.composeProject === c.stack);
/** Every app this container is part of that sleeps when idle (usually one). */
const sleepyAppsOf = (c: ContainerInfo) => apps.value.filter((a) => sleepsWhenIdle(a) && memberOf(c, a));

/** Take an app off the sleep list: no idle stop, not asked again, started if asleep. */
async function keepRunning(a: App) {
  await putApp(a, { idleStopMinutes: 0 });
  const names = containers.value.filter((c) => memberOf(c, a)).map((c) => c.name);
  await Promise.all(names.map((n) => api(`/api/ondemand/decisions/${encodeURIComponent(n)}`, { method: "PUT", json: { decision: "always-on" } }).catch(() => {})));
  if (a.status !== "running") await api(`/api/apps/${a.id}/open`, { method: "POST" });
}

const IDLE_CHOICES: [number, string][] = [[15, "15 minutes"], [30, "30 minutes"], [60, "1 hour"], [120, "2 hours"], [480, "8 hours"]];

/** Row menu for a container whose app sleeps when idle. */
function sleepMenu(c: ContainerInfo, onErr: (m: string) => void): (MenuItem | "-")[] {
  const all = sleepyAppsOf(c);
  const a = all[0];
  if (!a) return [];
  const run = (f: () => Promise<unknown>) => () => { onErr(""); f().catch((e) => onErr((e as Error).message)); };
  const wake = a.wakePort ? `http://${appHost()}:${a.wakePort}` : "";
  return [
    ...(wake ? [
      { label: "Open wake address", icon: "solar:arrow-right-up-linear", run: () => window.open(wake, "_blank", "noopener") },
      { label: "Copy wake address", icon: "solar:copy-linear", run: run(() => navigator.clipboard.writeText(wake)) },
      "-" as const,
    ] : []),
    ...IDLE_CHOICES.map(([m, label]): MenuItem => ({
      label: `Sleep after ${label}`, icon: a.idleStopMinutes === m ? "solar:check-circle-bold" : "solar:clock-circle-linear",
      run: run(() => Promise.all(all.map((x) => putApp(x, { idleStopMinutes: m })))),
    })),
    "-",
    { label: `Keep ${all.length > 1 ? `${all.length} apps` : a.name} running`, icon: "solar:sun-2-linear", danger: true, run: run(async () => {
      const names = all.map((x) => x.name).join(", ");
      if (confirm(`Stop letting ${names} sleep?\n\n${c.state === "running" ? "It keeps running" : "It starts now and keeps running"}, and its wake address goes away. You can turn sleep on again in the app's settings.`)) for (const x of all) await keepRunning(x);
    }) },
  ];
}
