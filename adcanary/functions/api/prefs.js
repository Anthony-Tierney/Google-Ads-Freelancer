// /api/prefs — the signed-in person's AdCanary settings, so they follow them across devices.
//
// GET  → { prefs: { <key>: { v: <string>, t: <ms> } } }
//        or { needsSignIn: true } for a session from before AdCanary asked who you are.
// PUT  { changes: { <key>: <string> | null } }  → { t: { <key>: <ms> } }
//        null removes a setting. Each change is stamped with the server's clock, and the newest
//        stamp wins per setting, so two devices never undo each other's unrelated changes.
//
// Stored in KV as prefs:v1:<Google user ID>. Only setting names the app syncs are accepted, and
// the whole thing is capped in size.

import { getRefreshToken, getUserId, json } from "../../shared/google.js";

const KEY = (uid) => "prefs:v1:" + uid;
const MAX_BYTES = 256 * 1024;
const NAME_OK = /^[A-Za-z0-9_.:-]{1,80}$/;

async function readPrefs(env, uid) {
  try { return (await env.SESSIONS.get(KEY(uid), "json")) || {}; } catch { return {}; }
}

export async function onRequestGet(context) {
  const { env } = context;
  if (!(await getRefreshToken(context))) return json({ error: "Not signed in" }, 401);
  const uid = await getUserId(context);
  if (!uid) return json({ needsSignIn: true });
  return json({ prefs: await readPrefs(env, uid) });
}

export async function onRequestPut(context) {
  const { request, env } = context;
  if (!(await getRefreshToken(context))) return json({ error: "Not signed in" }, 401);
  const uid = await getUserId(context);
  if (!uid) return json({ needsSignIn: true }, 409);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
  const changes = body && typeof body.changes === "object" && body.changes ? body.changes : null;
  if (!changes) return json({ error: "Nothing to save" }, 400);

  const prefs = await readPrefs(env, uid);
  const now = Date.now(), stamped = {};
  for (const [k, v] of Object.entries(changes)) {
    if (!NAME_OK.test(k)) continue;
    if (v === null) { prefs[k] = { v: null, t: now }; stamped[k] = now; continue; } // keep the stamp so the removal syncs too
    if (typeof v !== "string") continue;
    prefs[k] = { v, t: now };
    stamped[k] = now;
  }
  const text = JSON.stringify(prefs);
  if (text.length > MAX_BYTES) return json({ error: "Settings are too large to save" }, 413);
  try { await env.SESSIONS.put(KEY(uid), text); } catch { return json({ error: "Couldn't save settings" }, 500); }
  return json({ t: stamped });
}
