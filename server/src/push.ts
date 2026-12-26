// Firebase Cloud Messaging (HTTP v1) sender for Android call ringing.
// Secret: FCM_SERVICE_ACCOUNT = the full service-account JSON (Firebase console > Project settings >
// Service accounts > Generate new private key). Without it pushes are skipped and calls only reach open apps.

import type { Env } from "./index";

export type PushTarget = { userId: string; deviceId: string; token: string };

const b64u = (b: ArrayBuffer | Uint8Array | string) => {
  const u = typeof b === "string" ? new TextEncoder().encode(b) : b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = ""; for (const c of u) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const pemToDer = (pem: string) => Uint8Array.from(atob(pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));

type SA = { client_email: string; private_key: string; project_id: string; token_uri?: string };
let cached: { token: string; exp: number; project: string } | null = null; // per isolate; tokens live 1 h

async function accessToken(env: Env): Promise<{ token: string; project: string } | null> {
  if (!env.FCM_SERVICE_ACCOUNT) return null;
  const t = Math.floor(Date.now() / 1000);
  if (cached && cached.exp - 120 > t) return cached;
  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT) as SA;
  const uri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: uri, iat: t, exp: t + 3600 }));
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${claims}`));
  const r = await fetch(uri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${b64u(sig)}` }),
  });
  if (!r.ok) { console.error("fcm oauth", r.status, await r.text()); return null; }
  const j = (await r.json()) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: t + j.expires_in, project: sa.project_id };
  return cached;
}

/** Sends a high-priority data message to each target; returns how many FCM accepted. Dead tokens are cleared. */
export async function sendFcm(env: Env, targets: PushTarget[], data: Record<string, string>, ttlS = 45): Promise<number> {
  if (!targets.length) return 0;
  let auth: { token: string; project: string } | null = null;
  try { auth = await accessToken(env); } catch (e) { console.error("fcm auth", e); }
  if (!auth) return 0;
  const results = await Promise.all(targets.map(async (t) => {
    try {
      const r = await fetch(`https://fcm.googleapis.com/v1/projects/${auth!.project}/messages:send`, {
        method: "POST",
        headers: { authorization: `Bearer ${auth!.token}`, "content-type": "application/json" },
        body: JSON.stringify({ message: { token: t.token, data, android: { priority: "HIGH", ttl: `${ttlS}s` } } }),
      });
      if (r.ok) return true;
      const body = await r.text();
      if (r.status === 404 || body.includes("UNREGISTERED") || body.includes("INVALID_ARGUMENT")) {
        await env.DB.prepare("UPDATE devices SET push_token = NULL, push_kind = NULL WHERE user_id = ?1 AND id = ?2 AND push_token = ?3").bind(t.userId, t.deviceId, t.token).run();
      } else console.error("fcm send", r.status, body.slice(0, 200));
    } catch (e) { console.error("fcm send", e); }
    return false;
  }));
  return results.filter(Boolean).length;
}
