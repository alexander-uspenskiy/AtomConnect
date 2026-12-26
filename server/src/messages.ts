// Store-and-forward direct messages. A message is kept in D1 only until the recipient acknowledges
// it (POST /messages/ack); clients copy it into their local database first. Unacknowledged rows
// are purged after 30 days by the daily cron (see cleanup in auth.ts).

import type { Env } from "./index";
import { sendFcm, type PushTarget } from "./push";

export type MsgCtx = {
  me: { userId: string; username: string };
  json: (b: unknown, status?: number) => Response;
  err: (msg: string, status?: number) => Response;
  allow: (key: string, max: number, windowS: number) => Promise<boolean>;
  pushTargets: (userId: string) => Promise<PushTarget[]>;
};

const ID_RE = /^[\w-]{8,64}$/;
const USER_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;
const MAX_BODY = 2000;
// Attachments never touch the server: a chat message carries only a small JSON descriptor after this marker
// (the file itself moves device to device over WebRTC). {"k":"att"} = a file was sent, {"k":"get"} = the
// recipient asks the sender to start the transfer. Clients decode them; the server only shapes the push text.
const ATT_PREFIX = "\u2060AC1";
function pushText(text: string): string | null {
  if (!text.startsWith(ATT_PREFIX)) return text.slice(0, 200);
  try {
    const d = JSON.parse(text.slice(ATT_PREFIX.length));
    if (d.k === "att") return ("\u{1F4CE} " + String(d.n || "Attachment")).slice(0, 120);
  } catch {}
  return null; // transfer requests are not shown to the user
}
const MAX_PENDING = 500; // per recipient: protects the free tier from a flood to an offline user

export async function messagesApi(req: Request, env: Env, url: URL, c: MsgCtx): Promise<Response> {
  const p = url.pathname, m = req.method, { me, json, err } = c;
  const body = async () => ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  // send
  if (p === "/messages" && m === "POST") {
    const b = await body();
    const id = String(b.id || ""), to = String(b.to || "").toUpperCase();
    const text = String(b.body ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
    if (!ID_RE.test(id) || !USER_RE.test(to) || !text.trim() || text.length > MAX_BODY) return err("bad request");
    if (to === me.userId) return err("you cannot message yourself");
    if (!(await c.allow("msg:" + me.userId, 60, 60))) return err("too many messages, slow down", 429);
    if (!(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?1").bind(to).first())) return err("no such user", 404);
    const dup = await env.DB.prepare("SELECT ts FROM messages WHERE id = ?1 AND from_id = ?2").bind(id, me.userId).first<{ ts: number }>();
    if (dup) return json({ ok: true, ts: dup.ts, duplicate: true });
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE to_id = ?1").bind(to).first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING) return err("recipient's inbox is full", 429);
    const ts = Date.now();
    await env.DB.prepare("INSERT INTO messages(id, to_id, from_id, body, ts) VALUES(?1, ?2, ?3, ?4, ?5)").bind(id, to, me.userId, text, ts).run();
    const known = await env.DB.prepare("SELECT alias FROM contacts WHERE owner_id = ?1 AND contact_id = ?2").bind(to, me.userId).first<{ alias: string | null }>();
    const from = { id: me.userId, username: me.username, alias: known?.alias ?? null };
    const n = await env.INBOX.get(env.INBOX.idFromName(to)).deliver({ type: "msg", id, from, body: text, ts, inContacts: !!known });
    // phones whose app is closed or suspended get a push (Android FCM; iOS needs APNs, see docs)
    const shown = pushText(text);
    const pushed = n > 0 || shown === null ? 0 : await sendFcm(env, await c.pushTargets(to), {
      type: "msg", id, fromId: me.userId, fromName: me.username, alias: known?.alias ?? "", body: shown, ts: String(ts),
    });
    return json({ ok: true, ts, delivered: n > 0, pushed });
  }

  // download pending
  if (p === "/messages" && m === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT m.id, m.from_id, u.username, c.alias, m.body, m.ts, (c.contact_id IS NOT NULL) AS in_contacts
         FROM messages m JOIN users u ON u.id = m.from_id LEFT JOIN contacts c ON c.owner_id = m.to_id AND c.contact_id = m.from_id
        WHERE m.to_id = ?1 ORDER BY m.ts LIMIT 200`).bind(me.userId).all();
    return json({ messages: results.map((r: any) => ({
      id: r.id, from: { id: r.from_id, username: r.username, alias: r.alias ?? null }, body: r.body, ts: r.ts, inContacts: !!r.in_contacts,
    })) });
  }

  // acknowledge (= delete from the server once the app has stored them)
  if (p === "/messages/ack" && m === "POST") {
    const ids = ((await body()).ids as unknown[]) ?? [];
    const list = (Array.isArray(ids) ? ids : []).map(String).filter((x) => ID_RE.test(x)).slice(0, 200);
    if (!list.length) return json({ ok: true, deleted: 0 });
    const r = await env.DB.prepare(`DELETE FROM messages WHERE to_id = ?1 AND id IN (${list.map((_, i) => "?" + (i + 2)).join(",")})`)
      .bind(me.userId, ...list).run();
    return json({ ok: true, deleted: r.meta.changes });
  }

  return err("not found", 404);
}
