/* =====================================================================================
   BroRaa push relay  (Cloudflare Worker, free plan, no card needed)

   Why this exists: a notification that reaches a phone while the app is closed has to be
   sent by a server. This tiny relay is that server. It holds no messages and no database:
   your app hands it "send this to that phone", it encrypts the notification (standard Web
   Push, RFC 8291) and delivers it through Google / Apple / Mozilla's push service.

   ONE-TIME SETUP (about 5 minutes)
   1. Go to dash.cloudflare.com, sign up (free), open  Workers & Pages  >  Create  >  Create Worker.
      Name it e.g. "broraa-push", click Deploy, then "Edit code".
   2. Delete everything in the editor, paste ALL of this file, click Deploy.
   3. Open  https://YOUR-WORKER.YOUR-NAME.workers.dev/generate  in your browser.
      It shows two keys (publicKey and privateKey). Keep that tab open.
   4. In the Worker:  Settings > Variables and Secrets > Add. Create three variables:
          VAPID_PUBLIC   = the publicKey from step 3
          VAPID_PRIVATE  = the privateKey from step 3   (choose type "Secret")
          SECRET         = any private word you invent, e.g. maya-and-bro-2026   (type "Secret")
      Click Deploy again.
   5. In BroRaa on BOTH phones:  Settings > Notifications. On ONE phone paste
          https://YOUR-WORKER.YOUR-NAME.workers.dev/?s=THE-SECRET-FROM-STEP-4
      and tap Save. The other phone picks it up by itself. Then tap "Turn on" on each phone
      and allow notifications. iPhone: first Share > "Add to Home Screen" and open BroRaa from there.
   ===================================================================================== */

const enc = new TextEncoder();
const b64u = (buf) => { let s = ""; new Uint8Array(buf).forEach((c) => (s += String.fromCharCode(c))); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64u = (s) => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; const bin = atob(s), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const cat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let p = 0; a.forEach((x) => { o.set(x, p); p += x.length; }); return o; };
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

/* Only real browser push services are allowed as destinations */
function allowedEndpoint(u) {
    let x; try { x = new URL(u); } catch (e) { return false; }
    const h = x.hostname;
    return x.protocol === "https:" && (h === "fcm.googleapis.com" || h === "updates.push.services.mozilla.com" || h.endsWith(".push.services.mozilla.com") || h === "web.push.apple.com" || h.endsWith(".push.apple.com") || h.endsWith(".notify.windows.com"));
}

async function hkdf(salt, ikm, info, bytes) {
    const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}

/* RFC 8291 "aes128gcm" encryption. `fixed` (ephemeral key + salt) exists only so the RFC's test vector can be checked. */
async function encryptPayload(sub, plaintext, fixed) {
    const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
    let asPub, asPriv;
    if (fixed && fixed.asPrivate) {
        asPub = unb64u(fixed.asPublic);
        const d = fixed.asPrivate;
        asPriv = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d, x: b64u(asPub.slice(1, 33)), y: b64u(asPub.slice(33, 65)) }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    } else {
        const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
        asPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)); asPriv = kp.privateKey;
    }
    const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPriv, 256));
    const keyInfo = cat(enc.encode("WebPush: info\0"), uaPublic, asPub);
    const ikm = await hkdf(authSecret, ecdh, keyInfo, 32);
    const salt = fixed && fixed.salt ? unb64u(fixed.salt) : crypto.getRandomValues(new Uint8Array(16));
    const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
    const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
    const data = cat(typeof plaintext === "string" ? enc.encode(plaintext) : plaintext, new Uint8Array([2]));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, data));
    const rs = new Uint8Array([0, 0, 0x10, 0]); /* record size 4096 */
    return { body: cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct), salt, asPub, cek, nonce, ikm };
}

/* RFC 8292 VAPID: a signed token that proves this relay is the one the phone subscribed to */
async function vapidHeader(env, endpoint) {
    const pub = unb64u(env.VAPID_PUBLIC);
    const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE, x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)) }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const claims = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || "mailto:admin@example.com" })));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + claims)));
    return `vapid t=${head}.${claims}.${b64u(sig)}, k=${env.VAPID_PUBLIC}`;
}

async function handle(req, env) {
    const url = new URL(req.url), path = url.pathname.replace(/\/+$/, "") || "/";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/") return new Response("BroRaa push relay is running 💕", { headers: { "content-type": "text/plain", ...CORS } });
    if (path === "/generate") {
        const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
        const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)), jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
        return json({ publicKey: b64u(pub), privateKey: jwk.d, next: "Add these as VAPID_PUBLIC and VAPID_PRIVATE in the Worker's Variables, plus a SECRET of your own. Then deploy again." });
    }
    if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE || !env.SECRET) return json({ ok: false, error: "Relay isn't configured yet: add VAPID_PUBLIC, VAPID_PRIVATE and SECRET in the Worker's settings." }, 503);
    if (url.searchParams.get("s") !== env.SECRET) return json({ ok: false, error: "Wrong secret" }, 401);
    if (path === "/key") return json({ ok: true, publicKey: env.VAPID_PUBLIC });
    if (path === "/send" && req.method === "POST") {
        let b; try { b = JSON.parse(await req.text()); } catch (e) { return json({ ok: false, error: "Bad JSON" }, 400); }
        const sub = b && b.subscription;
        if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ ok: false, error: "Missing subscription" }, 400);
        if (!allowedEndpoint(sub.endpoint)) return json({ ok: false, error: "Not a known push service" }, 400);
        const text = JSON.stringify(b.payload || {});
        if (text.length > 3000) return json({ ok: false, error: "Payload too large" }, 413);
        let enc8;
        try { enc8 = await encryptPayload(sub, text); } catch (e) { return json({ ok: false, error: "Bad subscription keys" }, 400); }
        const r = await fetch(sub.endpoint, {
            method: "POST",
            headers: { Authorization: await vapidHeader(env, sub.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(Math.min(Number(b.ttl) || 3600, 86400)), Urgency: b.urgency === "high" ? "high" : "normal" },
            body: enc8.body
        });
        const detail = r.ok ? "" : (await r.text().catch(() => "")).slice(0, 200);
        return json({ ok: r.ok, status: r.status, gone: r.status === 404 || r.status === 410, detail }, r.ok ? 200 : 502);
    }
    return json({ ok: false, error: "Not found" }, 404);
}

export default {
    async fetch(req, env) { try { return await handle(req, env || {}); } catch (e) { return json({ ok: false, error: String((e && e.message) || e) }, 500); } },
    _test: { encryptPayload, vapidHeader, b64u, unb64u }
};
