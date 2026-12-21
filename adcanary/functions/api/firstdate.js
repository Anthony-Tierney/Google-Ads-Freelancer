// GET /api/firstdate?customerId=<id>
// The first day this Google Ads account registered an impression, for the custom date picker
// (it won't let anyone pick dates before the account had any data).
//   { firstDate: "YYYY-MM-DD" }   or   { firstDate: null }  when the account has no impressions yet
// The answer never changes once found, so it's kept in KV for good (a "none yet" answer for a day).

import { getRefreshToken, getAccessToken, adsRequest, json } from "../../shared/google.js";
import { canAccess } from "../../shared/access.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  const refreshToken = await getRefreshToken(context);
  if (!refreshToken) return json({ error: "Not signed in" }, 401);

  const cid = String(new URL(request.url).searchParams.get("customerId") || "").replace(/-/g, "");
  if (!/^\d{6,12}$/.test(cid)) return json({ error: "Select a single account" }, 400);
  if (!(await canAccess(env, refreshToken, cid))) return json({ error: "You don't have access to this Google Ads account" }, 403);

  const key = "firstimpr:v1:" + cid;
  try {
    const hit = await env.SESSIONS.get(key);
    if (hit) return json({ firstDate: hit === "none" ? null : hit, cached: true });
  } catch { /* no cache — ask Google */ }

  try {
    const accessToken = await getAccessToken(env, refreshToken);
    const today = new Date().toISOString().slice(0, 10);
    const r = await adsRequest(env, accessToken, `customers/${cid}/googleAds:search`, {
      query: `SELECT segments.date, metrics.impressions FROM customer
        WHERE metrics.impressions > 0 AND segments.date >= '2000-01-01' AND segments.date <= '${today}'
        ORDER BY segments.date ASC LIMIT 1`,
    });
    const firstDate = r.results?.[0]?.segments?.date || null;
    try {
      if (firstDate) await env.SESSIONS.put(key, firstDate);
      else await env.SESSIONS.put(key, "none", { expirationTtl: 86400 });
    } catch { /* fine without the cache */ }
    return json({ firstDate });
  } catch (e) {
    return json({ error: "Could not find the account's first impression", detail: String(e?.message || e).slice(0, 300) }, 500);
  }
}
