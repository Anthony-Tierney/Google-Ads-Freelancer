// GET /api/reporting?customerId=ALL|<id>&dateRange=<gaql date clause>&campaign=<name>&campaigns=<JSON array of names>
// Returns scorecard totals AND a per-day time series for the Overview cards and graph:
//   { clicks, impressions, cost, conversions, searchImpShare, searchClickShare, accounts,
//     series: [{ date, clicks, impressions, cost, conversions, convValue, allConv, allConvValue, viewThrough,
//                impShareW, clickShareW, shareWeight, topShareW, absTopShareW, budgetLostW, rankLostW }], _errors? }
// The client buckets `series` by Day/Week/Month/Quarter and derives ratio metrics. Share metrics are
// sent impression-weighted (…W, divided by shareWeight on the client).
//   • No campaign    → account-level (FROM customer).
//   • campaign / campaigns → campaign-level (FROM campaign), limited to those campaign names.
// Each metric group is its own query, so one group failing (e.g. share metrics where they don't
// apply) never loses the others.

import { getRefreshToken, getAccessToken, adsRequest, json } from "../../shared/google.js";

async function mapLimit(items, limit, fn) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]); }
  });
  await Promise.all(workers);
  return out;
}

const escGaql = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

export async function onRequestGet(context) {
  const { request, env } = context;

  const refreshToken = await getRefreshToken(context);
  if (!refreshToken) return json({ error: "Not signed in" }, 401);

  const url = new URL(request.url);
  const customerId = url.searchParams.get("customerId") || "ALL";
  const drParam = url.searchParams.get("dateRange") || "LAST_30_DAYS";
  // The app builds custom-range clauses with bare YYYYMMDD dates, but GAQL date literals
  // require dashes (YYYY-MM-DD). Normalize any 8-digit quoted date so those ranges work.
  const drFixed = drParam.replace(/'(\d{4})(\d{2})(\d{2})'/g, "'$1-$2-$3'");
  const dateClause = /segments\.date/i.test(drFixed) ? drFixed : "segments.date DURING " + drFixed;
  const campaign = url.searchParams.get("campaign") || "";
  let campaignList = [];
  try { const c = JSON.parse(url.searchParams.get("campaigns") || "[]"); if (Array.isArray(c)) campaignList = c.map(String).filter(Boolean).slice(0, 200); } catch {}
  if (campaign) campaignList = [campaign];

  const accessToken = await getAccessToken(env, refreshToken);

  let ids;
  if (customerId === "ALL") {
    const list = await adsRequest(env, accessToken, "customers:listAccessibleCustomers");
    ids = (list.resourceNames || []).map((rn) => rn.split("/")[1]);
  } else {
    ids = [customerId.replace(/-/g, "")];
  }

  const SHARE = [["impShareW", "searchImpressionShare"], ["clickShareW", "searchClickShare"], ["topShareW", "searchTopImpressionShare"],
    ["absTopShareW", "searchAbsoluteTopImpressionShare"], ["budgetLostW", "searchBudgetLostImpressionShare"], ["rankLostW", "searchRankLostImpressionShare"]];
  const KEYS = ["clicks", "impressions", "cost", "conversions", "convValue", "allConv", "allConvValue", "viewThrough", "shareWeight", ...SHARE.map((x) => x[0])];
  const zero = () => Object.fromEntries(KEYS.map((k) => [k, 0]));
  const totals = zero();
  let accounts = 0;
  const errors = [];
  const byDate = {};
  const add = (d, k, v) => { totals[k] += v; if (d) (byDate[d] || (byDate[d] = zero()))[k] += v; };
  const addCore = (d, m) => {
    add(d, "clicks", Number(m.clicks) || 0); add(d, "impressions", Number(m.impressions) || 0);
    add(d, "cost", (Number(m.costMicros) || 0) / 1e6); add(d, "conversions", Number(m.conversions) || 0);
    add(d, "convValue", Number(m.conversionsValue) || 0); add(d, "allConv", Number(m.allConversions) || 0);
    add(d, "allConvValue", Number(m.allConversionsValue) || 0); add(d, "viewThrough", Number(m.viewThroughConversions) || 0);
  };
  // Shares: weighted by impressions. shareWeight counts impressions that had a share figure.
  const addShare = (d, m) => {
    const im = Number(m.impressions) || 0;
    if (!(im > 0)) return;
    if (m.searchImpressionShare != null) add(d, "shareWeight", im);
    SHARE.forEach(([k, f]) => { if (m[f] != null) add(d, k, Number(m[f]) * im); });
  };

  const from = campaignList.length ? "campaign" : "customer";
  const where = (campaignList.length ? "campaign.name IN (" + campaignList.map((n) => "'" + escGaql(n) + "'").join(", ") + ") AND " : "") + dateClause;
  const Q = {
    core: `SELECT segments.date, metrics.clicks, metrics.impressions, metrics.cost_micros, metrics.conversions, metrics.conversions_value, metrics.all_conversions, metrics.all_conversions_value, metrics.view_through_conversions FROM ${from} WHERE ${where}`,
    share: `SELECT segments.date, metrics.impressions, metrics.search_impression_share, metrics.search_click_share FROM ${from} WHERE ${where}`,
    share2: `SELECT segments.date, metrics.impressions, metrics.search_top_impression_share, metrics.search_absolute_top_impression_share, metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share FROM ${from} WHERE ${where}`,
  };
  const results = await mapLimit(ids, 5, async (id) => {
    const out = {};
    for (const [name, q] of Object.entries(Q)) {
      try { const r = await adsRequest(env, accessToken, `customers/${id}/googleAds:search`, { query: q }); out[name] = r.results || []; }
      catch (e) { out[name] = []; if (name !== "share2") errors.push(name + ": " + String(e && e.message ? e.message : e).slice(0, 160)); }
    }
    return out;
  });
  for (const r of results) {
    if (r.core.length) accounts++;
    r.core.forEach((row) => row.metrics && addCore(row.segments?.date, row.metrics));
    // share and share2 rows both carry impressions: only count the weight once (from share)
    r.share.forEach((row) => row.metrics && addShare(row.segments?.date, row.metrics));
    r.share2.forEach((row) => { if (!row.metrics) return; const im = Number(row.metrics.impressions) || 0; if (im > 0) SHARE.slice(2).forEach(([k, f]) => { if (row.metrics[f] != null) add(row.segments?.date, k, Number(row.metrics[f]) * im); }); });
  }
  const { clicks, impressions, cost, conversions } = totals;
  const impShareW = totals.impShareW, clickShareW = totals.clickShareW, shareWeight = totals.shareWeight;

  const series = Object.keys(byDate).sort().map((date) => Object.assign({ date }, byDate[date]));

  const payload = {
    clicks, impressions, cost, conversions, accounts,
    searchImpShare: shareWeight > 0 ? impShareW / shareWeight : null,
    searchClickShare: shareWeight > 0 ? clickShareW / shareWeight : null,
    series,
  };
  if (errors.length) payload._errors = errors.slice(0, 6);
  return json(payload);
}
