// GET /api/me — who's signed in, for the name and email at the bottom of the menu.
//   { email, name, picture }   (name and picture only if Google provides them)
// Asked of Google's userinfo endpoint with the person's own access token (the "openid email"
// sign-in permissions), then kept for a day so it isn't fetched on every page load.

import { getRefreshToken, getAccessToken, getUserId, json } from "../../shared/google.js";

export async function onRequestGet(context) {
  const { env } = context;
  const refreshToken = await getRefreshToken(context);
  if (!refreshToken) return json({ error: "Not signed in" }, 401);
  const uid = await getUserId(context);
  const key = uid ? "profile:v1:" + uid : null;
  if (key) {
    try { const hit = await env.SESSIONS.get(key, "json"); if (hit && hit.email) return json(hit); } catch {}
  }
  try {
    const accessToken = await getAccessToken(env, refreshToken);
    const r = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: "Bearer " + accessToken } });
    if (!r.ok) return json({ error: "Couldn't read your Google profile", needsSignIn: r.status === 401 || r.status === 403 }, 200);
    const u = await r.json();
    const me = { email: u.email || "", name: u.name || "", picture: u.picture || "" };
    if (key && me.email) { try { await env.SESSIONS.put(key, JSON.stringify(me), { expirationTtl: 86400 }); } catch {} }
    return json(me);
  } catch (e) {
    return json({ error: "Couldn't read your Google profile", detail: String(e?.message || e).slice(0, 200) }, 200);
  }
}
