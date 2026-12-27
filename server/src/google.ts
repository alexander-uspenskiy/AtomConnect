// Sign in with Google: ID-token verification and the system-browser bridge page used by the native app shells.
// Google's embedded-WebView policy blocks sign-in inside the apps, so the apps open /auth/google/start in the system
// browser; that page gets a Google ID token, swaps it for a one-time code, and returns to the app via atomconnect://google.

import type { Env } from "./index";

type Jwk = JsonWebKey & { kid?: string };
let keyCache: { keys: Jwk[]; exp: number } | null = null;

export const b64uDecode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const b64uEncode = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function googleKeys(force: boolean): Promise<Jwk[]> {
  const t = Date.now();
  if (!force && keyCache && keyCache.exp > t) return keyCache.keys;
  const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!r.ok) return keyCache?.keys ?? [];
  const keys = ((await r.json()) as { keys: Jwk[] }).keys;
  const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1]) || 3600;
  keyCache = { keys, exp: t + Math.min(maxAge, 86400) * 1000 };
  return keys;
}

export type GoogleIdentity = { sub: string; nonce?: string };

/** Verifies a Google ID token (RS256 signature, issuer, audience, expiry). Returns null if anything is off. */
export async function verifyGoogleToken(env: Env, token: unknown): Promise<GoogleIdentity | null> {
  if (!env.GOOGLE_CLIENT_ID || typeof token !== "string" || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const dec = new TextDecoder();
    const head = JSON.parse(dec.decode(b64uDecode(parts[0]))) as { alg?: string; kid?: string };
    if (head.alg !== "RS256" || !head.kid) return null;
    let jwk = (await googleKeys(false)).find((k) => k.kid === head.kid);
    if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === head.kid); // key rotation
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uDecode(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    if (!ok) return null;
    const c = JSON.parse(dec.decode(b64uDecode(parts[1]))) as { iss?: string; aud?: string; exp?: number; sub?: string; nonce?: string };
    if (c.iss !== "https://accounts.google.com" && c.iss !== "accounts.google.com") return null;
    if (c.aud !== env.GOOGLE_CLIENT_ID) return null;
    if (!c.exp || c.exp * 1000 < Date.now() || !c.sub || !/^\d{1,40}$/.test(c.sub)) return null;
    return { sub: c.sub, nonce: c.nonce };
  } catch {
    return null;
  }
}

export function bridgePage(clientId: string): Response {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AtomConnect: sign in with Google</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d11;color:#e8eaf0;font:16px system-ui,sans-serif}
main{max-width:340px;padding:24px;text-align:center}h1{font-size:20px}#btn{display:flex;justify-content:center;margin:24px 0;min-height:44px}
a{color:#7aa8ff}</style></head><body><main>
<h1>Sign in to AtomConnect</h1><p id="msg">Continue with your Google account.</p>
<div id="btn"></div><p><a id="back" href="#" hidden>Return to AtomConnect</a></p></main>
<script>
const CID=${JSON.stringify(clientId).replace(/</g, "\\u003c")}, C=new URLSearchParams(location.search).get("c")||"";
const msg=document.getElementById("msg");
function gsiLoaded(){
  if(!/^[A-Za-z0-9_-]{43}$/.test(C)){msg.textContent="This link is not valid. Start again from the app.";return;}
  google.accounts.id.initialize({client_id:CID,nonce:C,callback:async(r)=>{
    try{
      const x=await fetch("/auth/google/claim",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({idToken:r.credential,challenge:C})});
      const j=await x.json(); if(!x.ok)throw new Error(j.error||"sign-in failed");
      const u="atomconnect://google?code="+encodeURIComponent(j.code);
      msg.textContent="Signed in. Returning to AtomConnect\\u2026";
      document.getElementById("btn").hidden=true;const a=document.getElementById("back");a.href=u;a.hidden=false;location.href=u;
    }catch(e){msg.textContent=e.message;}
  }});
  google.accounts.id.renderButton(document.getElementById("btn"),{theme:"filled_blue",size:"large",text:"continue_with",shape:"pill"});
}
</script>
<script src="https://accounts.google.com/gsi/client" async defer onload="gsiLoaded()"></script></body></html>`;
  return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
