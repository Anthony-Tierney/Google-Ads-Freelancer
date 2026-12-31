// GET /api/audit?customerId=1234567890
// Policy check for one account. Only things that can actually serve are counted:
// enabled items in enabled ad groups and enabled campaigns that haven't passed their end date.
//
// Returns:
//   { accountStatus,
//     disapproved, limited,                 // ads
//     assetDisapproved, assetLimited,       // assets linked to the account, campaigns or ad groups
//     kwDisapproved,                        // keywords
//     verification: { checked, required, status, deadline }, // advertiser identity verification
//     checks: { ads, assets, keywords },    // false if that part couldn't be read
//     issues: [{ type, campaign, adGroup, status, detail }] }
// "Limited" = approved with restrictions (APPROVED_LIMITED, or AREA_OF_INTEREST_ONLY: shows only in some locations).

import { getRefreshToken, getAccessToken, adsRequest, json } from "../../shared/google.js";

const LIMITED = new Set(["APPROVED_LIMITED", "AREA_OF_INTEREST_ONLY"]);
const MAX_ISSUES = 40;

export async function onRequestGet(context) {
  const { request, env } = context;
  const refreshToken = await getRefreshToken(context);
  if (!refreshToken) return json({ error: "Not signed in" }, 401);

  const params = new URL(request.url).searchParams;
  const customerId = params.get("customerId");
  const fresh = params.get("fresh") === "1"; // Refresh button: skip the cached verification answer
  if (!customerId) return json({ error: "Missing customerId" }, 400);
  const cleanId = customerId.replace(/-/g, "");
  const accessToken = await getAccessToken(env, refreshToken);
  const search = (query) => adsRequest(env, accessToken, `customers/${cleanId}/googleAds:search`, { query });

  // 1) Account status (ENABLED / SUSPENDED / CANCELED / CLOSED)
  let accountStatus = "UNKNOWN";
  try {
    const cust = await search("SELECT customer.status FROM customer LIMIT 1");
    accountStatus = cust.results?.[0]?.customer?.status || "UNKNOWN";
  } catch { /* non-fatal */ }

  const ended = await endedCampaignIds(search);
  const live = (r) => !ended.has(String(r.campaign?.id));
  const out = { accountStatus, disapproved: 0, limited: 0, assetDisapproved: 0, assetLimited: 0, kwDisapproved: 0, checks: { ads: true, assets: true, keywords: true }, issues: [] };
  const note = (x) => { if (out.issues.length < MAX_ISSUES) out.issues.push(x); };

  // 2) Ads, 3) assets, 4) keywords, 5) advertiser verification — run together; each part is best-effort.
  const verificationP = readVerification(env, cleanId, fresh, () => adsRequest(env, accessToken, `customers/${cleanId}/getIdentityVerification`, undefined, undefined, { maxAttempts: 2 }));
  const [ads, assets, keywords] = await Promise.allSettled([
    search(`
      SELECT campaign.id, campaign.name, ad_group.name, ad_group_ad.policy_summary.approval_status
      FROM ad_group_ad
      WHERE ad_group_ad.policy_summary.approval_status != 'APPROVED'
        AND ad_group_ad.status = 'ENABLED' AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED'
      LIMIT 1000`),
    readAssets(search, live),
    search(`
      SELECT campaign.id, campaign.name, ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.approval_status
      FROM ad_group_criterion
      WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE
        AND ad_group_criterion.approval_status = 'DISAPPROVED'
        AND ad_group_criterion.status = 'ENABLED' AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED'
      LIMIT 1000`),
  ]);

  if (ads.status === "fulfilled") {
    (ads.value.results || []).filter(live).forEach((r) => {
      const st = r.adGroupAd?.policySummary?.approvalStatus;
      if (st === "DISAPPROVED") out.disapproved++;
      else if (LIMITED.has(st)) out.limited++;
      else return; // under review / unknown: not a problem yet
      note({ type: "Ad", campaign: r.campaign?.name || null, adGroup: r.adGroup?.name || null, status: st });
    });
  } else {
    out.checks.ads = false;
    out.error = errText(ads.reason, "Policy query failed");
  }

  if (assets.status === "fulfilled") {
    assets.value.forEach((a) => {
      if (a.status === "DISAPPROVED") out.assetDisapproved++; else out.assetLimited++;
      note({ type: "Asset", campaign: a.campaign, adGroup: a.adGroup, status: a.status, detail: a.detail });
    });
  } else out.checks.assets = false;

  if (keywords.status === "fulfilled") {
    (keywords.value.results || []).filter(live).forEach((r) => {
      out.kwDisapproved++;
      note({ type: "Keyword", campaign: r.campaign?.name || null, adGroup: r.adGroup?.name || null, status: "DISAPPROVED", detail: r.adGroupCriterion?.keyword?.text || "" });
    });
  } else out.checks.keywords = false;

  out.verification = await verificationP;

  // Problems first: disapproved before limited.
  out.issues.sort((a, b) => (a.status === "DISAPPROVED" ? 0 : 1) - (b.status === "DISAPPROVED" ? 0 : 1));
  return json(out);
}

// Assets linked at account, campaign and ad group level whose policy status isn't clean.
async function readAssets(search, live) {
  const found = [];
  const label = (a, f) => {
    const kind = String(f || a?.type || "").replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
    const text = a?.sitelinkAsset?.linkText || a?.calloutAsset?.calloutText || a?.structuredSnippetAsset?.header || a?.textAsset?.text || a?.name || "";
    return kind + (text ? ": " + text : "");
  };
  const add = (a, f, campaign, adGroup) => {
    const st = a?.policySummary?.approvalStatus;
    if (st === "DISAPPROVED" || LIMITED.has(st)) found.push({ status: st, campaign, adGroup, detail: label(a, f) });
  };
  const FIELDS = "asset.type, asset.name, asset.policy_summary.approval_status, asset.sitelink_asset.link_text, asset.callout_asset.callout_text, asset.structured_snippet_asset.header, asset.text_asset.text";
  // Each level is read separately; one failing doesn't lose the others (all three failing = couldn't check).
  const parts = await Promise.allSettled([
    search(`SELECT customer_asset.field_type, ${FIELDS} FROM customer_asset WHERE customer_asset.status = 'ENABLED' LIMIT 1000`),
    search(`SELECT campaign.id, campaign.name, campaign_asset.field_type, ${FIELDS} FROM campaign_asset
            WHERE campaign_asset.status = 'ENABLED' AND campaign.status = 'ENABLED' LIMIT 2000`),
    search(`SELECT campaign.id, campaign.name, ad_group.name, ad_group_asset.field_type, ${FIELDS} FROM ad_group_asset
            WHERE ad_group_asset.status = 'ENABLED' AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED' LIMIT 2000`),
  ]);
  if (parts.every((p) => p.status === "rejected")) throw parts[0].reason;
  const [cust, camp, adg] = parts.map((p) => (p.status === "fulfilled" ? p.value : { results: [] }));
  (cust.results || []).forEach((r) => add(r.asset, r.customerAsset?.fieldType, "Account level", null));
  (camp.results || []).filter(live).forEach((r) => add(r.asset, r.campaignAsset?.fieldType, r.campaign?.name || null, null));
  (adg.results || []).filter(live).forEach((r) => add(r.asset, r.adGroupAsset?.fieldType, r.campaign?.name || null, r.adGroup?.name || null));
  return found;
}

// Advertiser identity verification. An empty answer means Google doesn't require it for this account.
// Google rate-limits this call more tightly than others, so answers are kept for 12 hours.
// status: SUCCESS (verified), PENDING_USER_ACTION (not started / not finished), PENDING_REVIEW, FAILURE.
async function readVerification(env, cid, fresh, fetchIt) {
  const key = "idv:v1:" + cid;
  if (!fresh) { try { const hit = env.SESSIONS && await env.SESSIONS.get(key, "json"); if (hit) return hit; } catch {} }
  try {
    const r = await fetchIt();
    const v = (r && r.identityVerification && r.identityVerification[0]) || null;
    const out = v
      ? { checked: true, required: true, status: v.verificationProgress?.programStatus || "UNKNOWN", deadline: v.identityVerificationRequirement?.verificationCompletionDeadlineTime || null }
      : { checked: true, required: false, status: null, deadline: null };
    try { if (env.SESSIONS) await env.SESSIONS.put(key, JSON.stringify(out), { expirationTtl: 12 * 3600 }); } catch {}
    return out;
  } catch (e) {
    return { checked: false, required: null, status: null, deadline: null, error: errText(e, "Couldn't read verification status") };
  }
}

// Ended = an ENABLED campaign past its end date. The API only shows this via
// campaign.serving_status, so it's fetched separately and best-effort.
async function endedCampaignIds(search) {
  const ended = new Set();
  try {
    const r = await search(`SELECT campaign.id, campaign.serving_status FROM campaign WHERE campaign.status = 'ENABLED'`);
    (r.results || []).forEach((x) => { if (x.campaign?.servingStatus === "ENDED") ended.add(String(x.campaign.id)); });
  } catch { /* leave empty */ }
  return ended;
}

function errText(e, fallback) { return (e && e.message) ? e.message : fallback; }
