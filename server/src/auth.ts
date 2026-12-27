// Accounts on D1. The password never reaches the server: the client derives a 256-bit key from
// (username, password) with PBKDF2 and sends it as `authKey`; we store only SHA-256(authKey + salt).
// (Workers Free allows ~10 ms CPU per request, too little for a slow server-side password hash.)
// Sessions are random bearer tokens stored hashed. Each device has its own session.

import type { Env } from "./index";
import { sendFcm, type PushTarget } from "./push";
import { messagesApi } from "./messages";
import { bridgePage, b64uEncode, verifyGoogleToken } from "./google";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
};
const json = (b: unknown, status = 200) => Response.json(b, { status, headers: { ...CORS, "cache-control": "no-store" } });
const err = (msg: string, status = 400) => json({ error: msg }, status);

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32 (no I, L, O, U)
const randB32 = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => B32[b & 31]).join("");
const hex = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
const randHex = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)));
function timingEq(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,19}$/i;
const RESERVED = new Set(["admin", "administrator", "root", "support", "atomconnect", "atom", "system", "moderator", "help", "security", "null", "undefined"]);
const AUTHKEY_RE = /^[0-9a-f]{64}$/;
const DEVICE_RE = /^[\w-]{8,64}$/;
const SESSION_S = 30 * 86400;
const MAX_CONTACTS = 500;
const SLIDE_S = 15 * 86400; // extend a session that has less than this left

const now = () => Math.floor(Date.now() / 1000);
const ip = (req: Request) => req.headers.get("cf-connecting-ip") || "unknown";

/** Fixed-window counter in D1. Returns false when the limit is exceeded. */
async function allow(env: Env, key: string, max: number, windowS: number): Promise<boolean> {
  const t = now();
  const r = await env.DB.prepare(
    `INSERT INTO attempts(k, n, t) VALUES(?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET n = CASE WHEN ?2 - t > ?3 THEN 1 ELSE n + 1 END, t = CASE WHEN ?2 - t > ?3 THEN ?2 ELSE t END
     RETURNING n`,
  ).bind(key, t, windowS).first<{ n: number }>();
  return (r?.n ?? 1) <= max;
}

async function turnstileOk(env: Env, token: unknown, remoteip: string): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true; // not configured: skip
  if (typeof token !== "string" || !token) return false;
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip }),
  }).then((x) => x.json() as Promise<{ success?: boolean }>).catch(() => ({ success: false }));
  return !!r.success;
}

type Device = { id: string; name: string; platform: string };
function readDevice(v: unknown): Device | null {
  const d = v as Partial<Device> | undefined;
  if (!d || typeof d.id !== "string" || !DEVICE_RE.test(d.id)) return null;
  const platform = ["web", "android", "ios", "windows", "macos"].includes(String(d.platform)) ? String(d.platform) : "web";
  return { id: d.id, platform, name: String(d.name || platform).replace(/[\u0000-\u001f]/g, "").slice(0, 40) };
}

async function startSession(env: Env, userId: string, dev: Device) {
  const token = randHex(32), t = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO devices(user_id, id, name, platform, created_at, last_seen) VALUES(?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT(user_id, id) DO UPDATE SET name = ?3, platform = ?4, last_seen = ?5`,
    ).bind(userId, dev.id, dev.name, dev.platform, t),
    env.DB.prepare("INSERT INTO sessions(token_hash, user_id, device_id, created_at, expires_at) VALUES(?1, ?2, ?3, ?4, ?5)")
      .bind(await sha256(token), userId, dev.id, t, t + SESSION_S),
  ]);
  return token;
}

const recoveryCode = (id: string, secret: string) => id + secret; // 10 + 26 chars; the client formats it

type Authed = { userId: string; username: string; deviceId: string };
async function authed(req: Request, env: Env): Promise<Authed | null> {
  return sessionUser(env, (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""));
}
export async function sessionUser(env: Env, tok: string): Promise<Authed | null> {
  if (!/^[0-9a-f]{64}$/.test(tok)) return null;
  const h = await sha256(tok), t = now();
  const r = await env.DB.prepare(
    "SELECT s.user_id, s.device_id, s.expires_at, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
  ).bind(h).first<{ user_id: string; device_id: string; expires_at: number; username: string }>();
  if (!r || r.expires_at <= t) return null;
  if (r.expires_at - t < SLIDE_S) {
    await env.DB.batch([
      env.DB.prepare("UPDATE sessions SET expires_at = ?2 WHERE token_hash = ?1").bind(h, t + SESSION_S),
      env.DB.prepare("UPDATE devices SET last_seen = ?3 WHERE user_id = ?1 AND id = ?2").bind(r.user_id, r.device_id, t),
    ]);
  }
  return { userId: r.user_id, username: r.username, deviceId: r.device_id };
}

/** Verifies the account password (authKey). Throttled per user so it can't be brute-forced. */
async function checkPassword(env: Env, userId: string, authKey: unknown): Promise<boolean> {
  if (typeof authKey !== "string" || !AUTHKEY_RE.test(authKey)) return false;
  if (!(await allow(env, "pw:" + userId, 10, 600))) return false;
  const u = await env.DB.prepare("SELECT auth_hash, salt FROM users WHERE id = ?1").bind(userId).first<{ auth_hash: string; salt: string }>();
  return !!u && timingEq(await sha256(authKey + u.salt), u.auth_hash);
}

async function pushTargets(env: Env, userId: string): Promise<PushTarget[]> {
  const { results } = await env.DB.prepare("SELECT id, push_token FROM devices WHERE user_id = ?1 AND push_kind = 'fcm' AND push_token IS NOT NULL")
    .bind(userId).all<{ id: string; push_token: string }>();
  return results.map((r) => ({ userId, deviceId: r.id, token: r.push_token }));
}

/** Finds a user by 10-char ID (dashes/case ignored) or by username. */
async function findUser(env: Env, q: string): Promise<{ id: string; username: string } | null> {
  q = q.trim();
  const idq = q.replace(/-/g, "").toUpperCase();
  if (/^[0-9A-HJKMNP-TV-Z]{10}$/.test(idq)) {
    const r = await env.DB.prepare("SELECT id, username FROM users WHERE id = ?1").bind(idq).first<{ id: string; username: string }>();
    if (r) return r;
  }
  return USERNAME_RE.test(q) ? await env.DB.prepare("SELECT id, username FROM users WHERE username = ?1").bind(q).first<{ id: string; username: string }>() : null;
}

/** Who is signing in with Google: a direct ID token (web) or a one-time bridge code + PKCE verifier (app shells). */
async function googleIdentity(env: Env, b: Record<string, unknown>): Promise<{ sub: string; claim?: string } | null> {
  if (typeof b.idToken === "string") {
    const g = await verifyGoogleToken(env, b.idToken);
    return g && !g.nonce ? { sub: g.sub } : null; // tokens minted for the bridge carry a nonce and are only valid through it
  }
  if (typeof b.code === "string" && typeof b.verifier === "string" && /^[0-9a-f]{64}$/.test(b.code) && /^[A-Za-z0-9_-]{43,128}$/.test(b.verifier)) {
    const h = await sha256(b.code);
    const r = await env.DB.prepare("SELECT sub, challenge, expires_at FROM google_claims WHERE code_hash = ?1").bind(h).first<{ sub: string; challenge: string; expires_at: number }>();
    if (!r || r.expires_at <= now()) return null;
    const chal = b64uEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b.verifier))));
    return timingEq(chal, r.challenge) ? { sub: r.sub, claim: h } : null;
  }
  return null;
}

export async function authApi(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname, m = req.method;
  if (!env.DB) return err("accounts database not configured", 503);
  const body = async () => ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

  // ---- availability check (for the signup form)
  if (p === "/users/check" && m === "GET") {
    if (!(await allow(env, "chk:" + ip(req), 60, 600))) return err("too many requests", 429);
    const u = url.searchParams.get("username") || "";
    if (!USERNAME_RE.test(u) || RESERVED.has(u.toLowerCase())) return json({ available: false });
    return json({ available: !(await env.DB.prepare("SELECT 1 FROM users WHERE username = ?1").bind(u).first()) });
  }

  // ---- signup
  if (p === "/auth/signup" && m === "POST") {
    const b = await body();
    const username = String(b.username || "");
    if (!USERNAME_RE.test(username)) return err("username: 3-20 characters, letters, digits, . _ -");
    if (RESERVED.has(username.toLowerCase())) return err("username is reserved", 409);
    if (typeof b.authKey !== "string" || !AUTHKEY_RE.test(b.authKey)) return err("bad password key");
    const dev = readDevice(b.device);
    if (!dev) return err("bad device");
    if (!(await allow(env, "signup:" + ip(req), 5, 3600))) return err("too many signups from this network, try later", 429);
    if (!(await turnstileOk(env, b.turnstile, ip(req)))) return err("captcha failed", 403);
    const salt = randHex(16), authHash = await sha256(b.authKey + salt);
    const secret = randB32(26), recoveryHash = await sha256(secret);
    for (let i = 0; i < 5; i++) {
      const id = randB32(10);
      try {
        await env.DB.prepare("INSERT INTO users(id, username, auth_hash, salt, recovery_hash, created_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6)")
          .bind(id, username, authHash, salt, recoveryHash, now()).run();
      } catch (e) {
        const msg = String((e as Error).message);
        if (msg.includes("users.username")) return err("username is taken", 409);
        if (msg.includes("users.id")) continue; // id collision: pick another
        throw e;
      }
      const token = await startSession(env, id, dev);
      return json({ userId: id, username, token, recoveryCode: recoveryCode(id, secret) });
    }
    return err("could not allocate id", 503);
  }

  // ---- login
  if (p === "/auth/login" && m === "POST") {
    const b = await body();
    const username = String(b.username || ""), dev = readDevice(b.device);
    if (!USERNAME_RE.test(username) || typeof b.authKey !== "string" || !AUTHKEY_RE.test(b.authKey) || !dev) return err("bad request");
    if (!(await allow(env, "login:ip:" + ip(req), 40, 600)) || !(await allow(env, "login:u:" + username.toLowerCase(), 10, 600)))
      return err("too many attempts, try again in a few minutes", 429);
    const u = await env.DB.prepare("SELECT id, auth_hash, salt FROM users WHERE username = ?1").bind(username)
      .first<{ id: string; auth_hash: string; salt: string }>();
    const ok = timingEq(await sha256(b.authKey + (u?.salt ?? "0")), u?.auth_hash ?? "x"); // hash even for unknown users: same timing
    if (!u || !ok) return err("wrong username or password", 401);
    await env.DB.prepare("DELETE FROM attempts WHERE k = ?1").bind("login:u:" + username.toLowerCase()).run();
    return json({ userId: u.id, username, token: await startSession(env, u.id, dev) });
  }

  // ---- recover (forgot password): username + recovery code + new password key. Rotates the code.
  if (p === "/auth/recover" && m === "POST") {
    const b = await body();
    const username = String(b.username || ""), dev = readDevice(b.device);
    const code = String(b.code || "").toUpperCase();
    if (!USERNAME_RE.test(username) || !/^[0-9A-HJKMNP-TV-Z]{36}$/.test(code) || typeof b.authKey !== "string" || !AUTHKEY_RE.test(b.authKey) || !dev) return err("bad request");
    if (!(await allow(env, "rec:ip:" + ip(req), 10, 3600)) || !(await allow(env, "rec:u:" + username.toLowerCase(), 5, 3600))) return err("too many attempts", 429);
    const u = await env.DB.prepare("SELECT id, recovery_hash FROM users WHERE username = ?1").bind(username).first<{ id: string; recovery_hash: string }>();
    const ok = timingEq(await sha256(code.slice(10)), u?.recovery_hash ?? "x");
    if (!u || !ok || u.id !== code.slice(0, 10)) return err("username or recovery code is wrong", 401);
    const salt = randHex(16), secret = randB32(26), t = now();
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET auth_hash = ?2, salt = ?3, recovery_hash = ?4 WHERE id = ?1").bind(u.id, await sha256(b.authKey + salt), salt, await sha256(secret)),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1").bind(u.id),
      env.DB.prepare("DELETE FROM attempts WHERE k IN (?1, ?2)").bind("login:u:" + username.toLowerCase(), "pw:" + u.id),
    ]);
    void t;
    return json({ userId: u.id, username, token: await startSession(env, u.id, dev), recoveryCode: recoveryCode(u.id, secret) });
  }

  // ---- sign in with Google (see google.ts). Public config first: clients show the button only when it is set up.
  if (p === "/auth/config" && m === "GET") return json({ google: env.GOOGLE_CLIENT_ID || null });
  if (p === "/auth/google/start" && m === "GET") return env.GOOGLE_CLIENT_ID ? bridgePage(env.GOOGLE_CLIENT_ID) : err("google sign-in is not configured", 503);

  // The bridge page (system browser) trades a verified Google token for a one-time code bound to the app's PKCE challenge.
  if (p === "/auth/google/claim" && m === "POST") {
    const b = await body(), challenge = String(b.challenge || "");
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return err("bad request");
    if (!(await allow(env, "gclaim:" + ip(req), 30, 600))) return err("too many attempts, try again in a few minutes", 429);
    const g = await verifyGoogleToken(env, b.idToken);
    if (!g || g.nonce !== challenge) return err("google sign-in failed", 401);
    const code = randHex(32), t = now();
    await env.DB.prepare("INSERT INTO google_claims(code_hash, sub, challenge, expires_at) VALUES(?1, ?2, ?3, ?4)")
      .bind(await sha256(code), g.sub, challenge, t + 600).run();
    return json({ code });
  }

  // Sign in, or create an account when this Google account is new (then a username is required).
  // Proof of identity is either a Google ID token (the web client) or a one-time code + PKCE verifier (the app shells).
  if (p === "/auth/google" && m === "POST") {
    if (!env.GOOGLE_CLIENT_ID) return err("google sign-in is not configured", 503);
    const b = await body(), dev = readDevice(b.device);
    if (!dev) return err("bad device");
    if (!(await allow(env, "gauth:" + ip(req), 40, 600))) return err("too many attempts, try again in a few minutes", 429);
    const id = await googleIdentity(env, b);
    if (!id) return err("google sign-in failed or expired, try again", 401);
    const forget = () => id.claim ? env.DB.prepare("DELETE FROM google_claims WHERE code_hash = ?1").bind(id.claim).run() : Promise.resolve();
    const u = await env.DB.prepare("SELECT id, username FROM users WHERE google_sub = ?1").bind(id.sub).first<{ id: string; username: string }>();
    if (u) {
      await forget();
      return json({ userId: u.id, username: u.username, token: await startSession(env, u.id, dev) });
    }
    const username = String(b.username || "");
    if (!username) return json({ needsUsername: true });
    if (!USERNAME_RE.test(username)) return err("username: 3-20 characters, letters, digits, . _ -");
    if (RESERVED.has(username.toLowerCase())) return err("username is reserved", 409);
    if (!(await allow(env, "signup:" + ip(req), 5, 3600))) return err("too many signups from this network, try later", 429);
    for (let i = 0; i < 5; i++) {
      const uid = randB32(10);
      try {
        await env.DB.prepare("INSERT INTO users(id, username, auth_hash, salt, recovery_hash, created_at, google_sub) VALUES(?1, ?2, '!', '', ?3, ?4, ?5)")
          .bind(uid, username, await sha256(randHex(32)), now(), id.sub).run();
      } catch (e) {
        const msg = String((e as Error).message);
        if (msg.includes("users.username")) return err("username is taken", 409);
        if (msg.includes("users.google_sub")) return err("this Google account already has an AtomConnect account, sign in again", 409);
        if (msg.includes("users.id")) continue;
        throw e;
      }
      await forget();
      return json({ userId: uid, username, token: await startSession(env, uid, dev), google: true });
    }
    return err("could not allocate id", 503);
  }

  // ---- everything below needs a session
  const me = await authed(req, env);
  if (!me) return err("not signed in", 401);

  if (p === "/auth/logout" && m === "POST") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(await sha256((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""))),
      // a signed-out phone must stop ringing for this account
      env.DB.prepare("UPDATE devices SET push_token = NULL, push_kind = NULL WHERE user_id = ?1 AND id = ?2").bind(me.userId, me.deviceId),
    ]);
    return json({ ok: true });
  }

  // Register this device's push token (FCM on Android, APNs VoIP on iOS) so calls can ring it when the app is closed
  if (p === "/me/devices/push" && m === "PUT") {
    const b = await body(), token = String(b.token || ""), kind = String(b.kind || "");
    if (!["fcm", "apns-voip"].includes(kind) || token.length < 20 || token.length > 4096) return err("bad push token");
    await env.DB.batch([
      // the same phone may have been used with another account: the token belongs to the latest one only
      env.DB.prepare("UPDATE devices SET push_token = NULL, push_kind = NULL WHERE push_token = ?1 AND NOT (user_id = ?2 AND id = ?3)").bind(token, me.userId, me.deviceId),
      env.DB.prepare("UPDATE devices SET push_token = ?3, push_kind = ?4 WHERE user_id = ?1 AND id = ?2").bind(me.userId, me.deviceId, token, kind),
    ]);
    return json({ ok: true });
  }

  if (p === "/me" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT id, name, platform, created_at, last_seen FROM devices WHERE user_id = ?1 ORDER BY last_seen DESC")
      .bind(me.userId).all<{ id: string; name: string; platform: string; created_at: number; last_seen: number }>();
    const row = await env.DB.prepare("SELECT google_sub, auth_hash FROM users WHERE id = ?1").bind(me.userId).first<{ google_sub: string | null; auth_hash: string }>();
    return json({ userId: me.userId, username: me.username, deviceId: me.deviceId, devices: results, google: !!row?.google_sub, hasPassword: row?.auth_hash !== "!" });
  }

  // Link or unlink a Google account for signing in (unlinking needs a password to fall back on)
  if (p === "/me/google" && m === "POST") {
    if (!env.GOOGLE_CLIENT_ID) return err("google sign-in is not configured", 503);
    if (!(await allow(env, "glink:" + me.userId, 10, 600))) return err("too many attempts, try again in a few minutes", 429);
    const id = await googleIdentity(env, await body());
    if (!id) return err("google sign-in failed or expired, try again", 401);
    try {
      await env.DB.prepare("UPDATE users SET google_sub = ?2 WHERE id = ?1").bind(me.userId, id.sub).run();
    } catch (e) {
      if (String((e as Error).message).includes("users.google_sub")) return err("that Google account is already used by another AtomConnect account", 409);
      throw e;
    }
    if (id.claim) await env.DB.prepare("DELETE FROM google_claims WHERE code_hash = ?1").bind(id.claim).run();
    return json({ ok: true });
  }
  if (p === "/me/google" && m === "DELETE") {
    const r = await env.DB.prepare("UPDATE users SET google_sub = NULL WHERE id = ?1 AND auth_hash != '!'").bind(me.userId).run();
    return r.meta.changes ? json({ ok: true }) : err("this account has no password: Google is the only way to sign in", 409);
  }

  const dm = p.match(/^\/me\/devices\/([\w-]{8,64})$/);
  if (dm && m === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1 AND device_id = ?2").bind(me.userId, dm[1]),
      env.DB.prepare("DELETE FROM devices WHERE user_id = ?1 AND id = ?2").bind(me.userId, dm[1]),
    ]);
    return json({ ok: true });
  }

  if (p === "/me/password" && m === "POST") {
    const b = await body();
    if (typeof b.newAuthKey !== "string" || !AUTHKEY_RE.test(b.newAuthKey)) return err("bad password key");
    if (!(await checkPassword(env, me.userId, b.authKey))) return err("current password is wrong", 401);
    const salt = randHex(16);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET auth_hash = ?2, salt = ?3 WHERE id = ?1").bind(me.userId, await sha256(b.newAuthKey + salt), salt),
      // sign out every other device
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?1 AND device_id != ?2").bind(me.userId, me.deviceId),
    ]);
    return json({ ok: true });
  }

  if (p === "/me/recovery" && m === "POST") {
    const b = await body();
    if (!(await checkPassword(env, me.userId, b.authKey))) return err("password is wrong", 401);
    const secret = randB32(26);
    await env.DB.prepare("UPDATE users SET recovery_hash = ?2 WHERE id = ?1").bind(me.userId, await sha256(secret)).run();
    return json({ recoveryCode: recoveryCode(me.userId, secret) });
  }

  // Find a user by username or id (for the contact book). Returns only public fields.
  if (p === "/users/lookup" && m === "GET") {
    if (!(await allow(env, "look:" + me.userId, 60, 60))) return err("too many requests", 429);
    const q = (url.searchParams.get("q") || "").trim();
    const r = await findUser(env, q);
    return r ? json(r) : err("not found", 404);
  }

  // ---- stored direct messages (see messages.ts)
  if (p === "/messages" || p.startsWith("/messages/")) {
    return messagesApi(req, env, url, { me, json, err, allow: (k, n, w) => allow(env, k, n, w), pushTargets: (u) => pushTargets(env, u) });
  }

  // ---- direct calls (signed-in users only). Room calls elsewhere stay open to everyone.
  if (p === "/call" && m === "POST") {
    const b = await body(), room = String(b.room || ""), to = String(b.to || "").toUpperCase();
    if (!/^[\w-]{1,64}$/.test(room) || !/^[0-9A-HJKMNP-TV-Z]{10}$/.test(to)) return err("bad request");
    if (to === me.userId) return err("you cannot call yourself");
    if (!(await allow(env, "call:" + me.userId, 10, 60))) return err("too many calls, wait a minute", 429);
    const callee = await env.DB.prepare("SELECT id FROM users WHERE id = ?1").bind(to).first();
    if (!callee) return err("no such user", 404);
    const known = await env.DB.prepare("SELECT alias FROM contacts WHERE owner_id = ?1 AND contact_id = ?2").bind(to, me.userId).first<{ alias: string | null }>();
    const n = await env.INBOX.get(env.INBOX.idFromName(to)).deliver({
      type: "call", room, from: { id: me.userId, username: me.username, alias: known?.alias ?? null }, inContacts: !!known, ts: Date.now(),
    });
    // Push to the callee's phones too: an app in the background can have a socket that nobody sees. The Android app
    // ignores the push when it is on screen (the socket already rang). n = open apps rung, pushed = FCM messages accepted.
    const pushed = await sendFcm(env, await pushTargets(env, to), {
      type: "call", room, fromId: me.userId, fromName: me.username, alias: known?.alias ?? "", inContacts: known ? "1" : "0",
    });
    return json({ delivered: n > 0 || pushed > 0, devices: n, pushed });
  }
  if (p === "/call/answer" && m === "POST") {
    const b = await body(), room = String(b.room || ""), to = String(b.to || "").toUpperCase(), action = String(b.action || "");
    if (!/^[\w-]{1,64}$/.test(room) || !/^[0-9A-HJKMNP-TV-Z]{10}$/.test(to) || !["decline", "cancel", "accept"].includes(action)) return err("bad request");
    if (!(await allow(env, "ans:" + me.userId, 60, 60))) return err("too many requests", 429);
    const n = await env.INBOX.get(env.INBOX.idFromName(to)).deliver({
      type: "call-" + action, room, from: { id: me.userId, username: me.username }, reason: action === "decline" ? String(b.reason || "").slice(0, 20) : undefined,
    });
    // the callee answered or declined on one device: stop the ring on their other open apps (desktop, web tabs)
    if (action === "accept" || (action === "decline" && b.reason !== "busy")) await env.INBOX.get(env.INBOX.idFromName(me.userId)).deliver({ type: "call-handled", room, action });
    // caller gave up: stop the ringing notification on phones whose app is closed
    const pushed = action === "cancel" ? await sendFcm(env, await pushTargets(env, to), { type: "call-cancel", room, fromId: me.userId }) : 0;
    return json({ delivered: n > 0 || pushed > 0 });
  }

  // ---- contact book (signed-in users only; a contact must be an existing account)
  if (p === "/contacts" || p.startsWith("/contacts/")) {
    const cm = p.match(/^\/contacts\/([0-9A-HJKMNP-TV-Z]{10})$/i);
    const cleanAlias = (v: unknown) => String(v ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40) || null;
    if (p === "/contacts" && m === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT c.contact_id AS id, u.username, c.alias, c.created_at FROM contacts c JOIN users u ON u.id = c.contact_id
         WHERE c.owner_id = ?1 ORDER BY lower(COALESCE(c.alias, u.username))`,
      ).bind(me.userId).all();
      return json({ contacts: results });
    }
    if (m !== "GET" && !(await allow(env, "ctw:" + me.userId, 60, 60))) return err("too many requests", 429);
    if (p === "/contacts" && m === "POST") {
      const b = await body(), q = String(b.q || "").trim();
      const target = await findUser(env, q);
      if (!target) return err("no user with that username or ID", 404);
      if (target.id === me.userId) return err("that is you");
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE owner_id = ?1").bind(me.userId).first<{ n: number }>();
      if ((n?.n ?? 0) >= MAX_CONTACTS) return err(`contact limit reached (${MAX_CONTACTS})`, 409);
      const t = now(), alias = cleanAlias(b.alias);
      const r = await env.DB.prepare("INSERT OR IGNORE INTO contacts(owner_id, contact_id, alias, created_at, updated_at) VALUES(?1, ?2, ?3, ?4, ?4)")
        .bind(me.userId, target.id, alias, t).run();
      if (!r.meta.changes) return err("already in your contacts", 409);
      return json({ id: target.id, username: target.username, alias, created_at: t });
    }
    if (cm && m === "PUT") {
      const b = await body(), id = cm[1].toUpperCase();
      const r = await env.DB.prepare("UPDATE contacts SET alias = ?3, updated_at = ?4 WHERE owner_id = ?1 AND contact_id = ?2")
        .bind(me.userId, id, cleanAlias(b.alias), now()).run();
      return r.meta.changes ? json({ ok: true }) : err("not in your contacts", 404);
    }
    if (cm && m === "DELETE") {
      const r = await env.DB.prepare("DELETE FROM contacts WHERE owner_id = ?1 AND contact_id = ?2").bind(me.userId, cm[1].toUpperCase()).run();
      return r.meta.changes ? json({ ok: true }) : err("not in your contacts", 404);
    }
    return err("not found", 404);
  }

  return err("not found", 404);
}

/** Daily cron: drop expired sessions, old counters and devices unseen for 90 days. */
export async function cleanup(env: Env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?1").bind(t),
    env.DB.prepare("DELETE FROM attempts WHERE t < ?1").bind(t - 86400),
    env.DB.prepare("DELETE FROM google_claims WHERE expires_at < ?1").bind(t),
    env.DB.prepare("DELETE FROM devices WHERE last_seen < ?1").bind(t - 90 * 86400),
    env.DB.prepare("DELETE FROM messages WHERE ts < ?1").bind((t - 30 * 86400) * 1000),
  ]);
}
