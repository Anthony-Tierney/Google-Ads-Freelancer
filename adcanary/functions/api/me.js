// /api/me — who's signed in, for the name, picture and email at the bottom of the menu,
// and the Edit profile page.
//
// GET  → { email, name, picture, googleName, customName, customAvatar }
//        name / picture are what to show: the person's own choice if they set one, otherwise
//        what Google provides (the name falls back to the email on the page).
// PUT  { name?: string|null, avatar?: dataURL|null }  → same shape as GET
//        name: 1–60 characters; null (or "") goes back to the Google name.
//        avatar: a small image the page has already resized (PNG, JPEG or WebP data URL, max 300 KB);
//        null removes it.
//
// Google's part comes from the userinfo endpoint with the person's own access token (the
// "openid email" sign-in permissions) and is kept for a day. The person's own choices are kept
// in KV under profileedit:v1:<google id>, so they follow them to any device.

import { getRefreshToken, getAccessToken, getUserId, json } from "../../shared/google.js";

const MAX_NAME = 60;
const MAX_AVATAR = 300 * 1024;
const AVATAR_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

async function googleProfile(context, uid) {
  const { env } = context;
  const key = uid ? "profile:v1:" + uid : null;
  if (key) {
    try { const hit = await env.SESSIONS.get(key, "json"); if (hit && hit.email) return hit; } catch {}
  }
  const refreshToken = await getRefreshToken(context);
  const accessToken = await getAccessToken(env, refreshToken);
  const r = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: "Bearer " + accessToken } });
  if (!r.ok) { const e = new Error("Couldn't read your Google profile"); e.needsSignIn = r.status === 401 || r.status === 403; throw e; }
  const u = await r.json();
  const g = { email: u.email || "", name: u.name || "", picture: u.picture || "" };
  if (key && g.email) { try { await env.SESSIONS.put(key, JSON.stringify(g), { expirationTtl: 86400 }); } catch {} }
  return g;
}

async function readCustom(env, uid) {
  if (!uid) return {};
  try { return (await env.SESSIONS.get("profileedit:v1:" + uid, "json")) || {}; } catch { return {}; }
}

function shape(g, c) {
  return {
    email: g.email || "",
    name: c.name || g.name || "",
    picture: c.avatar || g.picture || "",
    googleName: g.name || "",
    customName: c.name || "",
    customAvatar: !!c.avatar,
  };
}

export async function onRequestGet(context) {
  const { env } = context;
  if (!(await getRefreshToken(context))) return json({ error: "Not signed in" }, 401);
  const uid = await getUserId(context);
  try {
    const [g, c] = await Promise.all([googleProfile(context, uid), readCustom(env, uid)]);
    return json(shape(g, c));
  } catch (e) {
    return json({ error: e.message || "Couldn't read your Google profile", needsSignIn: !!e.needsSignIn }, 200);
  }
}

export async function onRequestPut(context) {
  const { env, request } = context;
  if (!(await getRefreshToken(context))) return json({ error: "Not signed in" }, 401);
  const uid = await getUserId(context);
  if (!uid) return json({ error: "Please sign out and sign in again to edit your profile.", needsSignIn: true }, 400);

  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request" }, 400); }
  const c = await readCustom(env, uid);

  if ("name" in body) {
    const name = body.name == null ? "" : String(body.name).replace(/\s+/g, " ").trim();
    if (name.length > MAX_NAME) return json({ error: "Name must be " + MAX_NAME + " characters or fewer." }, 400);
    if (name) c.name = name; else delete c.name;
  }
  if ("avatar" in body) {
    if (body.avatar == null || body.avatar === "") delete c.avatar;
    else {
      const a = String(body.avatar);
      if (!AVATAR_RE.test(a)) return json({ error: "That image type isn't supported." }, 400);
      if (a.length > MAX_AVATAR) return json({ error: "That image is too large." }, 400);
      c.avatar = a;
    }
  }

  const key = "profileedit:v1:" + uid;
  try {
    if (Object.keys(c).length) await env.SESSIONS.put(key, JSON.stringify(c));
    else await env.SESSIONS.delete(key);
  } catch (e) {
    return json({ error: "Couldn't save your profile. Please try again." }, 500);
  }
  let g = {};
  try { g = await googleProfile(context, uid); } catch {}
  return json(shape(g, c));
}
