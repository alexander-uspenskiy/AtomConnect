// Session registry: a singleton Durable Object (SQLite-backed) that records every call
// (a "session" = a room from its first join until it is empty) for the admin dashboard.
//
// Free-tier budget (see wrangler.jsonc): stats samples are buffered in memory and flushed as ONE
// JSON row per peer every FLUSH_SAMPLES samples (or every FLUSH_MS via alarm), so a 30 min call
// costs ~25-30 row writes instead of one per sample. A daily alarm prunes data older than 30 days.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

export const RETENTION_DAYS = 30;
const DAY = 86_400_000;
const FLUSH_SAMPLES = 10; // buffered samples per peer before a flush (10 x 30s = 5 min)
const FLUSH_MS = 6 * 60_000; // alarm backstop so a buffer never sits unflushed for long
const REOPEN_MS = 30_000; // a lone peer rejoining (?prev=) within this window resumes an already-ended session
const GRACE_MS = 120_000; // everyone gone this long (and nobody hung up) = the session ends; a rejoin before then continues it
const PROBE_MS = 90_000; // open sessions silent this long are verified against the Room before being shown
const MAX_SAMPLES = 2880; // 24h at 30s; caps a timeline row far below SQLite's 2 MB row limit

export type Sample = {
  t: number; // server receive time (ms)
  rtt: number; // ms
  kbps: number; // estimated available uplink
  lost: number; // packets lost in the interval (receive side)
  recv: number; // packets received in the interval
  jit: number; // audio jitter, ms
  w: number; h: number; fps: number; // received video
  relay: 0 | 1; // media goes through TURN
  rt: number; // route: 1 direct (host), 2 STUN (srflx), 3 TURN, 0 unknown/old client
  ice: string; // iceConnectionState
  ir: number; // cumulative ICE restarts on this client
  tx: number; rx: number; // media bytes sent / received in the interval
  wsr: number; // cumulative signaling reconnects on this client
  sn: number; sk: number; // client's cumulative reports sent / skipped (diagnostics: compare with samples stored)
};

type Agg = { samples: number; rtt_n: number; rtt_sum: number; rtt_max: number; lost: number; recv: number; relay_samples: number; host_samples: number; stun_samples: number; tx_bytes: number; rx_bytes: number };
type Row = Agg & {
  diag: string | null;
  id: string; room: string; started_at: number; ended_at: number | null; end_reason: string | null;
  peak_peers: number; reconnects: number; drops: number; media_drops: number; ice_restarts: number;
};
type Ev = { ts: number; peer: string | null; type: string; detail: string | null };
// v: web client version. app/av: native app (android | ios | windows | macos) and its version, absent in browsers
type JoinInfo = { ua?: string; cc?: string; v?: string; app?: string; av?: string };
type PeerInfo = JoinInfo & { id: string; joined_at: number; left_at: number | null; reconnect?: boolean; prev?: string };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions(
    id TEXT PRIMARY KEY, room TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT,
    peak_peers INTEGER NOT NULL DEFAULT 1, reconnects INTEGER NOT NULL DEFAULT 0, drops INTEGER NOT NULL DEFAULT 0,
    media_drops INTEGER NOT NULL DEFAULT 0, ice_restarts INTEGER NOT NULL DEFAULT 0,
    samples INTEGER NOT NULL DEFAULT 0, rtt_n INTEGER NOT NULL DEFAULT 0, rtt_sum REAL NOT NULL DEFAULT 0,
    rtt_max REAL NOT NULL DEFAULT 0, lost INTEGER NOT NULL DEFAULT 0, recv INTEGER NOT NULL DEFAULT 0,
    relay_samples INTEGER NOT NULL DEFAULT 0, tx_bytes INTEGER NOT NULL DEFAULT 0, rx_bytes INTEGER NOT NULL DEFAULT 0, diag TEXT)`,
  `CREATE INDEX IF NOT EXISTS sessions_started ON sessions(started_at)`,
  `CREATE INDEX IF NOT EXISTS sessions_room ON sessions(room, started_at)`,
  `CREATE INDEX IF NOT EXISTS sessions_open ON sessions(ended_at) WHERE ended_at IS NULL`, // "active" lookup without a table scan
  `CREATE TABLE IF NOT EXISTS events(
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, ts INTEGER NOT NULL, peer TEXT, type TEXT NOT NULL, detail TEXT)`,
  `CREATE INDEX IF NOT EXISTS events_session ON events(session_id)`,
  `CREATE TABLE IF NOT EXISTS timelines(
    session_id TEXT NOT NULL, peer TEXT NOT NULL, samples TEXT NOT NULL, PRIMARY KEY(session_id, peer)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID`,
];

const num = (v: unknown, max: number, dp = 0) => {
  if (typeof v !== "number" || !isFinite(v)) return 0;
  const m = 10 ** dp;
  return Math.round(Math.min(Math.max(v, 0), max) * m) / m;
};

function cleanSample(r: Record<string, unknown>, t: number): Sample {
  return {
    t, rtt: num(r.rtt, 60_000, 1), kbps: num(r.kbps, 1e7), lost: num(r.lost, 1e7), recv: num(r.recv, 1e9),
    jit: num(r.jit, 60_000, 1), w: num(r.w, 8192), h: num(r.h, 8192), fps: num(r.fps, 240),
    relay: r.relay || r.rt === 3 ? 1 : 0, rt: r.rt === 1 || r.rt === 2 || r.rt === 3 ? r.rt : 0, ice: typeof r.ice === "string" ? r.ice.slice(0, 16) : "", ir: num(r.ir, 1e4), wsr: num(r.wsr, 1e4),
    tx: num(r.tx, 1e11), rx: num(r.rx, 1e11), sn: num(r.sn, 1e7), sk: num(r.sk, 1e7),
  };
}

const emptyAgg = (): Agg => ({ samples: 0, rtt_n: 0, rtt_sum: 0, rtt_max: 0, lost: 0, recv: 0, relay_samples: 0, host_samples: 0, stun_samples: 0, tx_bytes: 0, rx_bytes: 0 });
function addSamples(a: Agg, ss: Sample[]) {
  for (const x of ss) {
    a.samples++;
    if (x.rtt > 0) { a.rtt_n++; a.rtt_sum += x.rtt; a.rtt_max = Math.max(a.rtt_max, x.rtt); }
    a.lost += x.lost; a.recv += x.recv; a.relay_samples += x.relay; if (x.rt === 1) a.host_samples++; else if (x.rt === 2) a.stun_samples++; a.tx_bytes += x.tx ?? 0; a.rx_bytes += x.rx ?? 0;
  }
}

function pct(vals: number[], p: number) {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

const r1 = (n: number) => Math.round(n * 10) / 10;

function grade(avgRtt: number, lossPct: number, reconnects: number, samples: number): "good" | "fair" | "poor" | "n/a" {
  if (!samples) return "n/a";
  if (avgRtt > 300 || lossPct > 5) return "poor";
  if (avgRtt > 150 || lossPct > 2 || reconnects >= 3) return "fair";
  return "good";
}

function view(s: Row, now: number) {
  const lossPct = s.lost + s.recv ? (100 * s.lost) / (s.lost + s.recv) : 0;
  const avgRtt = s.rtt_n ? s.rtt_sum / s.rtt_n : 0;
  const reconnects = s.reconnects + s.ice_restarts;
  return {
    id: s.id, room: s.room, started_at: s.started_at, ended_at: s.ended_at, end_reason: s.end_reason,
    duration_ms: (s.ended_at ?? now) - s.started_at, peak_peers: s.peak_peers,
    drops: s.drops + s.media_drops, ws_drops: s.drops, media_drops: s.media_drops,
    reconnects, ws_reconnects: s.reconnects, ice_restarts: s.ice_restarts,
    samples: s.samples, avg_rtt: r1(avgRtt), max_rtt: r1(s.rtt_max), loss_pct: r1(lossPct * 10) / 10,
    host_pct: s.samples ? Math.round((100 * s.host_samples) / s.samples) : 0,
    stun_pct: s.samples ? Math.round((100 * s.stun_samples) / s.samples) : 0,
    relay_pct: s.samples ? Math.round((100 * s.relay_samples) / s.samples) : 0,
    grade: !s.samples && s.peak_peers < 2 ? "solo" : grade(avgRtt, lossPct, reconnects, s.samples), // solo: nobody joined, so there was no media to measure
    // media data moved during the call: bytes sent by all peers (each byte sent is received by the other side)
    data_gb: Math.round(s.tx_bytes / 1e6) / 1000, tx_bytes: s.tx_bytes, rx_bytes: s.rx_bytes,
  };
}

export class Registry extends DurableObject<Env> {
  private sql: SqlStorage;
  private buf = new Map<string, Sample[]>(); // `${sessionId}|${peer}` -> unflushed samples
  private last = new Map<string, Sample>(); // peer -> latest sample (live view)
  private touched = new Map<string, number>(); // room -> last time we heard about it
  private sumCache: { at: number; v: unknown } | null = null;
  // Ingest diagnostics per session: stats messages that reached the Registry and why some were not stored.
  // In memory, persisted (as one JSON column) whenever that session's samples are flushed.
  private diag = new Map<string, Record<string, number>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      for (const q of SCHEMA) this.sql.exec(q);
      // columns added after the first deploy (CREATE TABLE IF NOT EXISTS won't add them to an existing table)
      for (const c of ["tx_bytes", "rx_bytes"]) {
        try { this.sql.exec(`ALTER TABLE sessions ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`); } catch { /* already present */ }
      }
      for (const c of ["host_samples", "stun_samples"]) {
        try { this.sql.exec(`ALTER TABLE sessions ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`); } catch { /* already present */ }
      }
      try { this.sql.exec("ALTER TABLE sessions ADD COLUMN diag TEXT"); } catch { /* already present */ }
      await this.arm();
    });
  }

  private rows<T>(q: string, ...b: (string | number | null)[]): T[] {
    return this.sql.exec(q, ...b).toArray() as unknown as T[];
  }

  // ---- housekeeping -------------------------------------------------------------------------

  private nextPrune(): number {
    const m = this.rows<{ v: string }>("SELECT v FROM meta WHERE k='next_prune'")[0];
    if (m) return Number(m.v);
    const t = Date.now() + DAY;
    this.sql.exec("INSERT INTO meta(k,v) VALUES('next_prune',?)", String(t));
    return t;
  }

  // One alarm slot: sooner of "flush buffers" (only while something is buffered) and "daily prune".
  private async arm() {
    let want = this.buf.size ? Date.now() + FLUSH_MS : this.nextPrune();
    const g = this.nextGrace();
    if (g !== null) want = Math.min(want, Math.max(g, Date.now() + 1000));
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > want) await this.ctx.storage.setAlarm(want);
  }

  async alarm() {
    this.flushAll();
    const now = Date.now();
    this.reap(now);
    if (now >= this.nextPrune()) {
      try { this.prune(now); } catch (e) { console.error("prune failed", e); }
    }
    await this.arm();
  }

  private prune(now: number) {
    const cutoff = now - RETENTION_DAYS * DAY;
    const old = "(SELECT id FROM sessions WHERE started_at < ?)";
    this.sql.exec(`DELETE FROM timelines WHERE session_id IN ${old}`, cutoff);
    this.sql.exec(`DELETE FROM events WHERE session_id IN ${old}`, cutoff);
    this.sql.exec("DELETE FROM sessions WHERE started_at < ?", cutoff);
    this.sql.exec("INSERT INTO meta(k,v) VALUES('next_prune',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(now + DAY));
    this.sumCache = null;
  }

  // ---- session lifecycle (called by Room) -----------------------------------------------------

  private latest(room: string): Row | undefined {
    return this.rows<Row>("SELECT * FROM sessions WHERE room=? ORDER BY started_at DESC LIMIT 1", room)[0];
  }

  private hasPeer(sid: string, peer: string): boolean {
    return this.rows("SELECT 1 FROM events WHERE session_id=? AND peer=? AND type='join' LIMIT 1", sid, peer).length > 0;
  }

  private present(sid: string): number {
    return this.rows<{ n: number }>(
      "SELECT COALESCE(SUM(type='join'),0)-COALESCE(SUM(type='leave'),0) AS n FROM events WHERE session_id=? AND type IN ('join','leave')",
      sid,
    )[0].n;
  }

  private hasLeft(sid: string, peer: string): boolean {
    return this.rows("SELECT 1 FROM events WHERE session_id=? AND peer=? AND type='leave' LIMIT 1", sid, peer).length > 0;
  }

  private lastLeave(sid: string): { ts: number; code: number } | undefined {
    const e = this.rows<{ ts: number; detail: string | null }>("SELECT ts,detail FROM events WHERE session_id=? AND type='leave' ORDER BY id DESC LIMIT 1", sid)[0];
    if (!e) return undefined;
    let code = 1005;
    try { code = (JSON.parse(e.detail ?? "{}") as { code?: number }).code ?? 1005; } catch { /* ignore */ }
    return { ts: e.ts, code };
  }

  // Open sessions with nobody in them are in their grace window: when the last peer left, then +GRACE_MS
  private emptyOpen(): { s: Row; last: { ts: number; code: number } }[] {
    const out: { s: Row; last: { ts: number; code: number } }[] = [];
    for (const s of this.rows<Row>("SELECT * FROM sessions WHERE ended_at IS NULL LIMIT 200")) {
      if (this.present(s.id) > 0) continue;
      const last = this.lastLeave(s.id);
      if (last) out.push({ s, last });
    }
    return out;
  }

  private nextGrace(): number | null {
    const e = this.emptyOpen();
    return e.length ? Math.min(...e.map((x) => x.last.ts + GRACE_MS)) : null;
  }

  // End sessions whose grace window has run out. ended_at is the moment the last peer left, not the check time.
  private reap(now: number) {
    for (const { s, last } of this.emptyOpen()) {
      if (now - last.ts < GRACE_MS) continue;
      const clean = last.code === 1000 || last.code === 1001 || last.code === 1005;
      this.endSession(s, last.ts, clean ? "left" : last.code === 4000 ? "timeout" : "dropped");
    }
  }

  private event(sid: string, ts: number, peer: string | null, type: string, detail: unknown) {
    this.sql.exec("INSERT INTO events(session_id,ts,peer,type,detail) VALUES(?,?,?,?,?)", sid, ts, peer, type, JSON.stringify(detail));
  }

  peerJoined(room: string, peer: string, prev: string | null, ts: number, info: JoinInfo) {
    this.reap(ts); // a rejoin after the grace window must start a new session, not extend a dead one
    let s = this.latest(room);
    if (s && s.ended_at === null) {
      // session already open
    } else if (s && prev && ts - (s.ended_at ?? 0) < REOPEN_MS && this.hasPeer(s.id, prev)) {
      this.sql.exec("UPDATE sessions SET ended_at=NULL, end_reason=NULL WHERE id=?", s.id); // lone peer reconnected: resume
    } else {
      this.sql.exec("INSERT INTO sessions(id,room,started_at) VALUES(?,?,?)", crypto.randomUUID(), room, ts);
      s = undefined;
    }
    s = this.latest(room)!;
    const reconnect = !!prev && this.hasPeer(s.id, prev);
    if (reconnect && !this.hasLeft(s.id, prev!)) {
      // the old connection of this client was superseded without a leave notice: close it so it isn't "present" forever
      this.event(s.id, ts, prev, "leave", { code: 4000, reason: "replaced", drop: false });
      this.flush(s.id, prev!);
      this.last.delete(prev!);
    }
    this.event(s.id, ts, peer, "join", { ...info, ...(reconnect && { reconnect: true, prev }) });
    if (reconnect) this.sql.exec("UPDATE sessions SET reconnects=reconnects+1 WHERE id=?", s.id);
    const n = this.present(s.id);
    if (n > s.peak_peers) this.sql.exec("UPDATE sessions SET peak_peers=? WHERE id=?", n, s.id);
    this.touched.set(room, ts);
  }

  peerLeft(room: string, peer: string, code: number, reason: string, ts: number) {
    const s = this.latest(room);
    if (!s || !this.hasPeer(s.id, peer)) return;
    if (this.rows("SELECT 1 FROM events WHERE session_id=? AND peer=? AND type='leave' LIMIT 1", s.id, peer).length) return; // duplicate notice
    const clean = code === 1000 || code === 1001 || code === 1005; // 1005: browser close() without a code
    this.event(s.id, ts, peer, "leave", { code, reason: reason.slice(0, 40), drop: !clean });
    if (!clean) this.sql.exec("UPDATE sessions SET drops=drops+1 WHERE id=?", s.id);
    this.flush(s.id, peer);
    this.last.delete(peer);
    // In a conference an earlier hang-up only took that person out, so there it has to be a recent one to end the session
    const since = s.peak_peers > 2 ? ts - 10_000 : 0;
    const hungUp = this.rows("SELECT 1 FROM events WHERE session_id=? AND type='hangup' AND ts>=? LIMIT 1", s.id, since).length > 0;
    // Hang-up ends the call now. Anything else (drop, closed tab) leaves the session open for GRACE_MS so a
    // rejoin continues it; reap() ends it afterwards, and so every reconnect's traffic lands in one session.
    if (s.ended_at === null && this.present(s.id) <= 0) {
      if (hungUp) this.endSession(s, ts, "hangup");
      else this.arm().catch(() => {});
    }
  }

  // A peer pressed the hang-up button: the session counts as ended normally (not a drop or a closed tab)
  hangup(room: string, peer: string, ts: number) {
    const s = this.latest(room);
    if (!s || !this.hasPeer(s.id, peer)) return;
    this.event(s.id, ts, peer, "hangup", {});
    this.sql.exec("UPDATE sessions SET end_reason='hangup' WHERE id=? AND end_reason='left'", s.id); // leave notice raced ahead
    if (s.ended_at === null && this.present(s.id) <= 0) this.endSession(s, ts, "hangup"); // leave notice raced ahead of the hang-up
    this.sumCache = null;
  }

  private bump(sid: string, k: string) {
    const d = this.diag.get(sid) ?? {};
    d[k] = (d[k] ?? 0) + 1;
    this.diag.set(sid, d);
  }

  async stats(room: string, peer: string, raw: Record<string, unknown>) {
    const s = this.latest(room);
    if (!s) return;
    this.bump(s.id, "in");
    if (s.ended_at !== null) return this.bump(s.id, "drop_ended");
    if (!this.hasPeer(s.id, peer)) return this.bump(s.id, "drop_nopeer");
    const ts = Date.now(), x = cleanSample(raw, ts), key = `${s.id}|${peer}`;
    const hadBuf = this.buf.size > 0;
    const arr = this.buf.get(key) ?? [];
    arr.push(x);
    this.buf.set(key, arr);
    this.last.set(peer, x);
    this.touched.set(room, ts);
    if (arr.length >= FLUSH_SAMPLES) this.flush(s.id, peer);
    if (!hadBuf) await this.arm();
  }

  // Room reports messages it rate-limited, so "sent by client" vs "stored" can be fully accounted for
  statsDropped(room: string) {
    const s = this.latest(room);
    if (s) this.bump(s.id, "drop_rate");
  }

  mediaEvent(room: string, peer: string, kind: string, reason: string) {
    if (!["ice-disconnected", "ice-failed", "ice-restart"].includes(kind)) return;
    const s = this.latest(room);
    if (!s || s.ended_at !== null || !this.hasPeer(s.id, peer)) return;
    const prev = this.rows<{ detail: string | null }>(
      "SELECT detail FROM events WHERE session_id=? AND peer=? AND type='media' ORDER BY id DESC LIMIT 1", s.id, peer)[0];
    const prevKind = prev?.detail ? (JSON.parse(prev.detail) as { kind?: string }).kind : undefined;
    this.event(s.id, Date.now(), peer, "media", { kind, ...(reason && { reason: reason.slice(0, 40) }) });
    if (kind === "ice-restart") this.sql.exec("UPDATE sessions SET ice_restarts=ice_restarts+1 WHERE id=?", s.id);
    // 'failed' usually follows 'disconnected' for the same outage: count that drop once
    else if (kind === "ice-disconnected" || prevKind !== "ice-disconnected") this.sql.exec("UPDATE sessions SET media_drops=media_drops+1 WHERE id=?", s.id);
    this.touched.set(room, Date.now());
  }

  private endSession(s: Row, ts: number, reason: string) {
    this.flushSession(s.id);
    this.saveDiag(s.id);
    this.diag.delete(s.id);
    this.sql.exec("UPDATE sessions SET ended_at=?, end_reason=? WHERE id=? AND ended_at IS NULL", ts, reason, s.id);
    this.touched.delete(s.room);
    this.sumCache = null;
  }

  // ---- buffered samples -> storage --------------------------------------------------------------

  private flush(sid: string, peer: string) {
    const key = `${sid}|${peer}`, b = this.buf.get(key);
    this.buf.delete(key);
    if (!b?.length) return;
    const cur = this.rows<{ samples: string }>("SELECT samples FROM timelines WHERE session_id=? AND peer=?", sid, peer)[0];
    let arr: Sample[] = [];
    if (cur) try { arr = JSON.parse(cur.samples); } catch { /* corrupt row: start over */ }
    arr = arr.concat(b).slice(-MAX_SAMPLES);
    this.sql.exec(
      "INSERT INTO timelines(session_id,peer,samples) VALUES(?,?,?) ON CONFLICT(session_id,peer) DO UPDATE SET samples=excluded.samples",
      sid, peer, JSON.stringify(arr),
    );
    const a = emptyAgg();
    addSamples(a, b);
    this.sql.exec(
      "UPDATE sessions SET samples=samples+?, rtt_n=rtt_n+?, rtt_sum=rtt_sum+?, rtt_max=MAX(rtt_max,?), lost=lost+?, recv=recv+?, relay_samples=relay_samples+?, host_samples=host_samples+?, stun_samples=stun_samples+?, tx_bytes=tx_bytes+?, rx_bytes=rx_bytes+? WHERE id=?",
      a.samples, a.rtt_n, a.rtt_sum, a.rtt_max, a.lost, a.recv, a.relay_samples, a.host_samples, a.stun_samples, a.tx_bytes, a.rx_bytes, sid,
    );
    this.saveDiag(sid);
  }

  private saveDiag(sid: string) {
    const d = this.diag.get(sid);
    if (d) this.sql.exec("UPDATE sessions SET diag=? WHERE id=?", JSON.stringify(d), sid);
  }

  private flushSession(sid: string) {
    for (const key of [...this.buf.keys()]) if (key.startsWith(sid + "|")) this.flush(sid, key.slice(sid.length + 1));
  }

  private flushAll() {
    for (const key of [...this.buf.keys()]) {
      const i = key.indexOf("|");
      this.flush(key.slice(0, i), key.slice(i + 1));
    }
  }

  // A row plus its not-yet-flushed samples (for sessions still running)
  private withBuffer(s: Row): Row {
    const a: Row = { ...s };
    for (const [key, ss] of this.buf) if (key.startsWith(s.id + "|")) addSamples(a, ss);
    return a;
  }

  // ---- admin reads ----------------------------------------------------------------------------

  private peers(sid: string): PeerInfo[] {
    const map = new Map<string, PeerInfo>();
    for (const e of this.rows<Ev>("SELECT ts,peer,type,detail FROM events WHERE session_id=? AND type IN ('join','leave') ORDER BY id", sid)) {
      if (!e.peer) continue;
      if (e.type === "join") {
        const d = e.detail ? (JSON.parse(e.detail) as JoinInfo & { reconnect?: boolean; prev?: string }) : {};
        map.set(e.peer, { id: e.peer, joined_at: e.ts, left_at: null, ...d });
      } else {
        const p = map.get(e.peer);
        if (p) p.left_at = e.ts;
      }
    }
    return [...map.values()];
  }

  private timeline(sid: string, peer: string): Sample[] {
    const cur = this.rows<{ samples: string }>("SELECT samples FROM timelines WHERE session_id=? AND peer=?", sid, peer)[0];
    let arr: Sample[] = [];
    if (cur) try { arr = JSON.parse(cur.samples); } catch { /* ignore */ }
    return arr.concat(this.buf.get(`${sid}|${peer}`) ?? []);
  }

  private async active(now: number) {
    this.reap(now);
    const open = this.rows<Row>("SELECT * FROM sessions WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 200");
    const out = [];
    for (const s of open) {
      if (this.present(s.id) <= 0) continue; // empty, inside its grace window: not an active call

      // Quiet rooms (e.g. a lone peer waiting) send us nothing: ask the Room whether anyone is really there
      if (now - (this.touched.get(s.room) ?? 0) > PROBE_MS) {
        let n = 1;
        try { n = await this.env.ROOMS.get(this.env.ROOMS.idFromName(s.room)).liveCount(); } catch { /* assume alive */ }
        if (n === 0) { this.endSession(s, now, "lost"); continue; }
        this.touched.set(s.room, now);
      }
      const peers = this.peers(s.id).filter((p) => p.left_at === null).map((p) => {
        const tl = this.last.get(p.id) ?? this.timeline(s.id, p.id).at(-1) ?? null;
        return { ...p, last: tl };
      });
      out.push({ ...view(this.withBuffer(s), now), peers });
    }
    return out;
  }

  history(opts: { limit?: number; before?: number; room?: string }) {
    const now = Date.now();
    const lim = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 200);
    const before = opts.before && isFinite(opts.before) ? opts.before : Number.MAX_SAFE_INTEGER;
    const rows = opts.room
      ? this.rows<Row>("SELECT * FROM sessions WHERE room=? AND ended_at IS NOT NULL AND started_at<? ORDER BY started_at DESC LIMIT ?", opts.room, before, lim + 1)
      : this.rows<Row>("SELECT * FROM sessions WHERE ended_at IS NOT NULL AND started_at<? ORDER BY started_at DESC LIMIT ?", before, lim + 1);
    const more = rows.length > lim;
    const page = rows.slice(0, lim);
    return { sessions: page.map((r) => view(r, now)), next_before: more ? page[page.length - 1].started_at : null };
  }

  private summary(now: number) {
    if (this.sumCache && now - this.sumCache.at < 60_000) return this.sumCache.v;
    const vs = this.rows<Row>("SELECT * FROM sessions WHERE started_at>=?", now - DAY).map((r) => view(this.withBuffer(r), now));
    const rtt = vs.filter((v) => v.samples);
    const v = {
      sessions_24h: vs.length,
      drops_24h: vs.reduce((a, x) => a + x.drops, 0),
      reconnects_24h: vs.reduce((a, x) => a + x.reconnects, 0),
      good_24h: vs.filter((x) => x.grade === "good").length,
      fair_24h: vs.filter((x) => x.grade === "fair").length,
      poor_24h: vs.filter((x) => x.grade === "poor").length,
      avg_rtt_24h: rtt.length ? r1(rtt.reduce((a, x) => a + x.avg_rtt, 0) / rtt.length) : 0,
    };
    this.sumCache = { at: now, v };
    return v;
  }

  async dashboard(opts: { room?: string; limit?: number }) {
    const now = Date.now();
    const active = await this.active(now);
    return { now, retention_days: RETENTION_DAYS, active, summary: this.summary(now), history: this.history(opts) };
  }

  detail(sid: string) {
    const s = this.rows<Row>("SELECT * FROM sessions WHERE id=?", sid)[0];
    if (!s) return null;
    const now = Date.now();
    const peers = this.peers(sid);
    const keys = new Set(peers.map((p) => p.id));
    for (const k of this.buf.keys()) if (k.startsWith(sid + "|")) keys.add(k.slice(sid.length + 1));
    const timelines: Record<string, Sample[]> = {};
    const peer_summary: Record<string, unknown> = {};
    for (const peer of keys) {
      const tl = (timelines[peer] = this.timeline(sid, peer));
      const rtts = tl.map((x) => x.rtt).filter((x) => x > 0);
      const lost = tl.reduce((a, x) => a + x.lost, 0), recv = tl.reduce((a, x) => a + x.recv, 0);
      const lastRes = [...tl].reverse().find((x) => x.w);
      peer_summary[peer] = {
        samples: tl.length,
        avg_rtt: rtts.length ? r1(rtts.reduce((a, x) => a + x, 0) / rtts.length) : 0,
        p95_rtt: r1(pct(rtts, 95)), max_rtt: r1(Math.max(0, ...rtts)),
        loss_pct: lost + recv ? r1((1000 * lost) / (lost + recv)) / 10 : 0,
        host_pct: tl.length ? Math.round((100 * tl.filter((x) => x.rt === 1).length) / tl.length) : 0,
        stun_pct: tl.length ? Math.round((100 * tl.filter((x) => x.rt === 2).length) / tl.length) : 0,
        relay_pct: tl.length ? Math.round((100 * tl.reduce((a, x) => a + x.relay, 0)) / tl.length) : 0,
        avg_kbps: tl.length ? Math.round(tl.reduce((a, x) => a + x.kbps, 0) / tl.length) : 0,
        resolution: lastRes ? `${lastRes.w}x${lastRes.h}` : "",
        tx_bytes: tl.reduce((a, x) => a + (x.tx ?? 0), 0), rx_bytes: tl.reduce((a, x) => a + (x.rx ?? 0), 0),
      };
    }
    const events = this.rows<Ev>("SELECT ts,peer,type,detail FROM events WHERE session_id=? ORDER BY id", sid).map((e) => ({
      ts: e.ts, peer: e.peer, type: e.type, detail: e.detail ? JSON.parse(e.detail) : null,
    }));
    // Ingest accounting: each client numbers its reports (sn), so a gap inside one peer's run of sn values
    // is a report the client sent that was never stored; `stored` is what the timelines hold
    let gaps = 0, stored = 0;
    for (const tl of Object.values(timelines)) {
      const sn = tl.map((x) => x.sn ?? 0).filter((n) => n > 0);
      stored += tl.length;
      if (sn.length) gaps += Math.max(0, Math.max(...sn) - Math.min(...sn) + 1 - sn.length);
    }
    let d: Record<string, number> = this.diag.get(sid) ?? {};
    if (!this.diag.has(sid) && s.diag) try { d = JSON.parse(s.diag); } catch { /* ignore */ }
    return { session: view(this.withBuffer(s), now), peers, events, timelines, peer_summary, ingest: { stored, sn_gaps: gaps, ...d } };
  }
}
