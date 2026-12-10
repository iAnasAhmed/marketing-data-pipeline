// Pipeline rules, free of file I/O so they can be tested with small fixtures (see test/).
// Grain of the mart: one row per date × channel × campaign key (campaign ID for paid ads).
'use strict';

const PAID = ['meta', 'tiktok', 'snap'];
const SOURCE_NAMES = { meta: 'Meta (Marketing API shape)', tiktok: 'TikTok (Business API shape)', snap: 'Snap (Marketing API shape)', shopify: 'Shopify (Admin API shape)' };
const LABEL = { meta: 'Meta', tiktok: 'TikTok', snap: 'Snap' };
const RULES = { cpaWindowDays: 14, cpaBaselineDays: 28, cpaWarnPct: 30, cpaCriticalPct: 50, returnWarnPct: 15, zeroReportMinOrders: 2 };

// A number from a platform field: '' / null / undefined → null (missing), junk → NaN (invalid).
const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : NaN);
const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const r2 = (v) => Math.round(v * 100) / 100;
const div = (a, b) => (b ? a / b : null); // N/A instead of a fake denominator

/** Shared staging: validate, then drop identical duplicates and hold out conflicting ones. */
function finish(channel, rows) {
  const stats = { source: channel, rows: rows.length, kept: 0, duplicates: 0, conflicts: 0, rejected: [] };
  const valid = [];
  for (const r of rows) {
    const bad = ['spend', 'impressions', 'clicks', 'platform_purchases', 'platform_revenue'].filter((k) => !ok(r[k]));
    if (!r.date || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) bad.push('date');
    if (!r.campaign_id) bad.push('campaign_id');
    if (bad.length) { stats.rejected.push({ date: r.date, campaign_id: r.campaign_id, fields: bad }); continue; }
    valid.push(r);
  }
  const groups = new Map();
  for (const r of valid) {
    const k = r.date + '|' + r.campaign_id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const kept = [];
  for (const g of groups.values()) {
    const same = g.every((r) => JSON.stringify(r) === JSON.stringify(g[0]));
    if (g.length > 1 && same) stats.duplicates += g.length - 1;
    if (g.length > 1 && !same) { stats.conflicts += 1; continue; }
    kept.push(g[0]);
  }
  stats.kept = kept.length;
  return { rows: kept, stats };
}

// Meta leaves an action out of `actions` when it is zero, so an absent purchase action means 0.
const metaAction = (arr, type) => { const a = (arr || []).find((x) => x.action_type === type); return a ? num(a.value) : 0; };
function stageMeta(json) {
  return finish('meta', (json?.data || []).map((r) => ({
    date: r.date_start, channel: 'meta', campaign_id: r.campaign_id, campaign: r.campaign_name,
    spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks),
    platform_purchases: metaAction(r.actions, 'purchase'), platform_revenue: metaAction(r.action_values, 'purchase'),
  })));
}
function stageTiktok(json) {
  return finish('tiktok', (json?.data?.list || []).map((r) => ({
    date: (r.dimensions?.stat_time_day || '').slice(0, 10), channel: 'tiktok', campaign_id: r.dimensions?.campaign_id, campaign: r.metrics?.campaign_name,
    spend: num(r.metrics?.spend), impressions: num(r.metrics?.impressions), clicks: num(r.metrics?.clicks),
    platform_purchases: num(r.metrics?.complete_payment), platform_revenue: num(r.metrics?.total_complete_payment_rate),
  })));
}
// Snap money is micro-currency (1 EGP = 1,000,000). start_time is local (+03:00), so its first 10 chars are the Cairo date.
const micro = (v) => { const n = num(v); return n === null || Number.isNaN(n) ? n : n / 1e6; };
function stageSnap(json) {
  return finish('snap', (json?.timeseries_stats || []).map(({ timeseries_stat: s }) => ({
    date: (s?.start_time || '').slice(0, 10), channel: 'snap', campaign_id: s?.id, campaign: s?.name,
    spend: micro(s?.stats?.spend), impressions: num(s?.stats?.impressions), clicks: num(s?.stats?.swipes),
    platform_purchases: num(s?.stats?.conversion_purchases), platform_revenue: micro(s?.stats?.conversion_purchases_value),
  })));
}

const utm = (url) => { const q = new URLSearchParams((url || '').split('?')[1] || ''); return { source: q.get('utm_source'), campaign: q.get('utm_campaign') }; };
/** Shopify orders. Status comes from order tags in this demo: it is not proof of courier delivery or cash. */
function stageOrders(json) {
  const out = [], rejected = [], seen = new Set();
  let duplicates = 0;
  for (const o of json?.orders || []) {
    if (seen.has(o.name)) { duplicates++; continue; }
    seen.add(o.name);
    const value = num(o.total_price);
    if (!ok(value) || !o.created_at) { rejected.push({ order: o.name, fields: ['total_price'] }); continue; }
    const u = utm(o.landing_site);
    const channel = PAID.includes(u.source) ? u.source : u.source === 'newsletter' ? 'email' : u.source ? 'other_source' : 'no_utm';
    const status = /RTO/.test(o.tags || '') ? 'returned' : /cancel/i.test(o.tags || '') ? 'cancelled' : 'delivered';
    out.push({ order: o.name, date: o.created_at.slice(0, 10), channel, utm_campaign: u.campaign || null, value, status, new_customer: o.customer?.orders_count === 1 });
  }
  return { rows: out, stats: { source: 'shopify', rows: (json?.orders || []).length, kept: out.length, duplicates, conflicts: 0, rejected } };
}

/** Explicit UTM → campaign ID map: a name that points at exactly one ID in its channel. */
function campaignMap(ads) {
  const m = new Map();
  for (const a of ads) {
    const k = a.channel + '|' + a.campaign;
    if (!m.has(k)) m.set(k, new Set());
    m.get(k).add(a.campaign_id);
  }
  return m;
}

const blank = (date, channel, campaign_id, campaign, match) => ({ date, channel, campaign_id, campaign, match, spend: 0, impressions: 0, clicks: 0, platform_purchases: 0, platform_revenue: 0, orders: 0, revenue: 0, delivered: 0, delivered_value: 0, returned: 0, cancelled: 0, new_customers: 0 });

function buildMart(ads, orders) {
  const map = campaignMap(ads);
  const mart = new Map();
  for (const a of ads) {
    const r = blank(a.date, a.channel, a.campaign_id, a.campaign, 'ad_row');
    for (const k of ['spend', 'impressions', 'clicks', 'platform_purchases', 'platform_revenue']) r[k] = a[k];
    mart.set(`${a.date}|${a.channel}|${a.campaign_id}`, r);
  }
  const matchCount = { matched: 0, unmatched: 0, ambiguous: 0, not_paid: 0 };
  for (const o of orders) {
    let key, id = null, label, match;
    if (PAID.includes(o.channel)) {
      const ids = map.get(o.channel + '|' + o.utm_campaign);
      if (ids && ids.size === 1) { id = [...ids][0]; match = 'matched'; label = o.utm_campaign; }
      else { match = ids ? 'ambiguous' : 'unmatched'; label = `(${match}) ${o.utm_campaign || 'no campaign'}`; }
      key = `${o.date}|${o.channel}|${id || label}`;
    } else { match = 'not_paid'; label = '(none)'; key = `${o.date}|${o.channel}|-`; }
    matchCount[match]++;
    if (!mart.has(key)) mart.set(key, blank(o.date, o.channel, id, label, match));
    const m = mart.get(key);
    m.orders++; m.revenue += o.value;
    if (o.status === 'delivered') { m.delivered++; m.delivered_value += o.value; }
    if (o.status === 'returned') m.returned++;
    if (o.status === 'cancelled') m.cancelled++;
    if (o.new_customer) m.new_customers++;
  }
  const rows = [...mart.values()].sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel) || String(a.campaign_id || a.campaign).localeCompare(String(b.campaign_id || b.campaign)));
  rows.forEach((r) => { r.spend = r2(r.spend); r.platform_revenue = r2(r.platform_revenue); });
  return { rows, matchCount };
}

const calendar = (start, end) => { const out = []; for (let t = Date.parse(start); t <= Date.parse(end); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10)); return out; };
const sum = (rows, k) => rows.reduce((s, r) => s + (r[k] || 0), 0);

/** Headline totals for any set of mart rows (the dashboard filters use the same formulas). */
function summarize(rows) {
  const paid = rows.filter((r) => PAID.includes(r.channel));
  const spend = sum(rows, 'spend'), revenue = sum(rows, 'revenue'), dv = sum(rows, 'delivered_value');
  return {
    spend: r2(spend), revenue, delivered_value: dv, platform_revenue: r2(sum(rows, 'platform_revenue')),
    mer: div(revenue, spend), sim_cash_mer: div(dv, spend), cost_per_new_customer: div(sum(paid, 'spend'), sum(paid, 'new_customers')),
  };
}

function qualityChecks({ sources, ads, orders, mart, period }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const days = calendar(period.start, period.end);
  for (const s of sources) {
    const label = SOURCE_NAMES[s.source];
    if (!s.rows) { add(`${label}: rows received`, 'fail', 'source is empty: no rows to load'); continue; }
    const parts = [`${s.kept} of ${s.rows} rows kept`];
    if (s.duplicates) parts.push(`${s.duplicates} identical duplicate(s) removed`);
    if (s.conflicts) parts.push(`${s.conflicts} conflicting duplicate key(s) held out`);
    if (s.rejected.length) parts.push(`${s.rejected.length} row(s) rejected for missing or invalid ${[...new Set(s.rejected.flatMap((r) => r.fields))].join(', ')}`);
    add(`${label}: rows loaded`, s.conflicts || s.rejected.length ? 'fail' : s.duplicates ? 'fixed' : 'pass', parts.join(' · '));
  }
  // Coverage per platform: a day with no row is a missing feed day, not a zero.
  for (const ch of PAID) {
    const have = new Set(ads.filter((a) => a.channel === ch).map((a) => a.date));
    const missing = days.filter((d) => !have.has(d));
    add(`${LABEL[ch]}: daily coverage`, missing.length ? 'fail' : 'pass',
      missing.length ? `${missing.length} of ${days.length} days have no rows (missing feed, not zero): ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''}` : `${days.length} of ${days.length} days have rows`);
  }
  // Observed days where the platform reported zero purchases but the store got orders from that channel.
  const zero = [];
  for (const ch of PAID) {
    const reported = new Set(ads.filter((a) => a.channel === ch).map((a) => a.date));
    const zs = [];
    for (const d of days) {
      if (!reported.has(d)) continue;
      const rs = mart.filter((r) => r.date === d && r.channel === ch);
      const rep = sum(rs, 'platform_purchases'), got = sum(rs, 'orders');
      if (rep === 0 && got > 0) zs.push({ d, got });
    }
    if (!zs.length) continue;
    const flagged = zs.filter((z) => z.got >= RULES.zeroReportMinOrders);
    zero.push({ ch, days: zs, flagged });
    add(`${LABEL[ch]}: zero reported purchases`, flagged.length ? 'fail' : 'warn',
      `${zs.length} observed day(s) (${zs[0].d} to ${zs.at(-1).d}) with 0 platform purchases while the store got ${zs.reduce((s, z) => s + z.got, 0)} orders; ${flagged.length} day(s) had ${RULES.zeroReportMinOrders}+ orders (alert threshold). Investigate tracking or ingestion; this alone does not prove a pixel failure.`);
  }
  if (!zero.length) add('Zero reported purchases', 'pass', 'no observed day with 0 platform purchases and store orders');
  // Order attribution: paid UTM, email, no UTM, unknown source, and campaign matching.
  const n = orders.length, c = (f) => orders.filter(f).length, p = (x) => (n ? ((x / n) * 100).toFixed(1) + '%' : 'N/A');
  const noUtm = c((o) => o.channel === 'no_utm'), other = c((o) => o.channel === 'other_source');
  add('Orders: source attribution', noUtm / n < 0.25 && !other ? 'pass' : 'warn',
    `${p(c((o) => PAID.includes(o.channel)))} paid UTM · ${p(c((o) => o.channel === 'email'))} email · ${p(noUtm)} no UTM (organic / direct) · ${p(other)} unrecognised source`);
  const um = c((o) => PAID.includes(o.channel)) ? mart.filter((r) => r.match === 'unmatched' || r.match === 'ambiguous') : [];
  add('Orders: UTM campaign matched to one ad campaign ID', um.length ? 'warn' : 'pass',
    um.length ? `${sum(um, 'orders')} paid order(s) unmatched or ambiguous, kept visible as their own rows` : 'every paid order maps to exactly one campaign ID');
  const t = summarize(mart), paidRev = sum(mart.filter((r) => PAID.includes(r.channel)), 'revenue');
  add('Platform-reported vs store order value', 'info', paidRev ? `platforms report ${Math.round((t.platform_revenue / paidRev - 1) * 100)}% more purchase value than Shopify recorded for paid UTMs. Shown side by side, never added together.` : 'no paid store orders');
  add('Data coverage', 'pass', `${period.start} to ${period.end} (${days.length} days). This is the data period, not the time the pipeline ran.`);
  return { checks, zero };
}

/** CPA drift per paid campaign (last 14 days vs the 28 before) and return rate per channel. */
function alerts(mart, period) {
  const days = calendar(period.start, period.end);
  const out = [], skipped = [];
  const need = RULES.cpaWindowDays + RULES.cpaBaselineDays;
  const last = new Set(days.slice(-RULES.cpaWindowDays)), prev = new Set(days.slice(-need, -RULES.cpaWindowDays));
  const camps = [...new Set(mart.filter((r) => PAID.includes(r.channel) && r.campaign_id).map((r) => r.channel + '|' + r.campaign_id))];
  const reportedDates = new Map(PAID.map((ch) => [ch, new Set()]));
  for (const row of mart) if (row.match === 'ad_row') reportedDates.get(row.channel)?.add(row.date);
  const comparisonDays = days.slice(-need);
  const missingByChannel = new Map(PAID.map((ch) => [ch, comparisonDays.filter((d) => !reportedDates.get(ch).has(d))]));
  for (const k of camps) {
    const [ch, id] = k.split('|');
    const rs = mart.filter((r) => r.channel === ch && r.campaign_id === id);
    const name = rs.find((r) => r.match === 'ad_row')?.campaign || id;
    if (days.length < need) { skipped.push({ channel: ch, campaign: name, reason: `needs ${need} days of history, has ${days.length}` }); continue; }
    const missing = missingByChannel.get(ch);
    if (missing.length) {
      skipped.push({ channel: ch, campaign: name, code: 'missing_ad_feed', dates: missing, reason: 'missing ad feed in the comparison window' });
      continue;
    }
    const w = (set) => { const x = rs.filter((r) => set.has(r.date)); return { spend: sum(x, 'spend'), delivered: sum(x, 'delivered') }; };
    const a = w(last), b = w(prev);
    const now = div(a.spend, a.delivered), before = div(b.spend, b.delivered);
    if (now === null || before === null) { skipped.push({ channel: ch, campaign: name, reason: 'no delivered orders in one of the two windows' }); continue; }
    if (before === 0) { skipped.push({ channel: ch, campaign: name, code: 'zero_cpa_baseline', reason: 'baseline cost per delivered order is zero' }); continue; }
    const change = Math.round((now / before - 1) * 1000) / 10; // rounded to 0.1 before comparing, so +30.0% is not over 30
    if (change > RULES.cpaWarnPct) out.push({ level: change > RULES.cpaCriticalPct ? 'critical' : 'warning', channel: ch, campaign: name, campaign_id: id, metric: 'cpa', now: Math.round(now), before: Math.round(before), change, window: { last: [days.at(-RULES.cpaWindowDays), days.at(-1)], prev: [days.at(-need), days.at(-RULES.cpaWindowDays - 1)] }, inputs: { spend_now: r2(a.spend), delivered_now: a.delivered, spend_before: r2(b.spend), delivered_before: b.delivered } });
  }
  for (const ch of PAID) {
    const rs = mart.filter((r) => r.channel === ch);
    const settled = sum(rs, 'delivered') + sum(rs, 'returned');
    const rate = div(sum(rs, 'returned') * 100, settled);
    if (rate === null) { if (rs.length) skipped.push({ channel: ch, campaign: null, reason: 'no settled orders for a return rate' }); continue; }
    if (rate > RULES.returnWarnPct) out.push({ level: 'warning', channel: ch, campaign: null, metric: 'return_rate', now: +rate.toFixed(1), inputs: { returned: sum(rs, 'returned'), settled } });
  }
  return { alerts: out, skipped };
}

/** Whole run from the four parsed raw files. */
function runPipeline({ meta, tiktok, snap, shopify }) {
  const st = [stageMeta(meta), stageTiktok(tiktok), stageSnap(snap)];
  const ads = st.flatMap((s) => s.rows);
  const so = stageOrders(shopify);
  const { rows: mart, matchCount } = buildMart(ads, so.rows);
  const all = [...ads.map((a) => a.date), ...so.rows.map((o) => o.date)].sort();
  const period = all.length ? { start: all[0], end: all.at(-1) } : { start: null, end: null };
  const sources = [...st.map((s) => s.stats), so.stats];
  const q = period.start ? qualityChecks({ sources, ads, orders: so.rows, mart, period }) : { checks: [{ name: 'Data', status: 'fail', detail: 'no rows in any source' }], zero: [] };
  const a = period.start ? alerts(mart, period) : { alerts: [], skipped: [] };
  return { ads, orders: so.rows, mart, matchCount, period: { ...period, days: period.start ? calendar(period.start, period.end).length : 0 }, sources, checks: q.checks, zero: q.zero, alerts: a.alerts, alert_skips: a.skipped, totals: mart.length ? summarize(mart) : null };
}

module.exports = { PAID, RULES, stageMeta, stageTiktok, stageSnap, stageOrders, buildMart, summarize, alerts, runPipeline, calendar };
