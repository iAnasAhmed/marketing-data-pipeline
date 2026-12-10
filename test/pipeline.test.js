// Run from 03-marketing-data-pipeline: node --test test/pipeline.test.js   (small synthetic fixtures only)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const L = require('../lib');

const metaRow = (date, id, name, spend, purchases = 1, value = 100) => ({ date_start: date, date_stop: date, campaign_id: id, campaign_name: name, spend: String(spend), impressions: '1000', clicks: '10', actions: [{ action_type: 'purchase', value: String(purchases) }], action_values: [{ action_type: 'purchase', value: String(value) }] });
const order = (n, date, source, campaign, tags = 'delivered', price = 100, first = true) => ({ name: '#' + n, created_at: `${date}T10:00:00+03:00`, total_price: String(price), landing_site: source ? `/p?utm_source=${source}${campaign ? '&utm_campaign=' + campaign : ''}` : '/', tags, customer: { orders_count: first ? 1 : 3 }, payment_gateway_names: ['Cash on Delivery (COD)'] });
const snapRow = (date, id, spendMicro, purchases = 1) => ({ timeseries_stat: { id, name: 'Story', start_time: `${date}T00:00:00.000+03:00`, stats: { spend: spendMicro, impressions: 100, swipes: 5, conversion_purchases: purchases, conversion_purchases_value: 250_000_000 } } });
const run = ({ meta = [], tiktok = [], snap = [], orders = [] }) => L.runPipeline({ meta: { data: meta }, tiktok: { data: { list: tiktok } }, snap: { timeseries_stats: snap }, shopify: { orders } });
const days = (n, start = '2026-07-01') => L.calendar(start, new Date(Date.parse(start) + (n - 1) * 864e5).toISOString().slice(0, 10));

test('same-name campaigns keep their own spend; their orders are ambiguous, not guessed', () => {
  const r = run({ meta: [metaRow('2026-07-01', 'A', 'Sale', 100), metaRow('2026-07-01', 'B', 'Sale', 50)], orders: [order(1, '2026-07-01', 'meta', 'Sale')] });
  const ad = r.mart.filter((x) => x.match === 'ad_row');
  assert.deepEqual(ad.map((x) => [x.campaign_id, x.spend]), [['A', 100], ['B', 50]]);
  const amb = r.mart.find((x) => x.match === 'ambiguous');
  assert.equal(amb.orders, 1); assert.equal(amb.spend, 0);
  assert.equal(r.matchCount.ambiguous, 1);
  assert.equal(r.totals.spend, 150);
});

test('duplicate source rows: identical removed once, conflicting held out', () => {
  const a = metaRow('2026-07-01', 'A', 'X', 100);
  const r = run({ meta: [a, { ...a }, metaRow('2026-07-02', 'A', 'X', 10), metaRow('2026-07-02', 'A', 'X', 99)] });
  const s = r.sources.find((x) => x.source === 'meta');
  assert.equal(s.duplicates, 1); assert.equal(s.conflicts, 1); assert.equal(r.totals.spend, 100);
  assert.equal(r.checks.find((c) => c.name.startsWith('Meta') && c.name.includes('rows loaded')).status, 'fail');
});

test('Snap micro-currency becomes EGP', () => {
  const r = run({ snap: [snapRow('2026-07-01', 's1', 1_234_560_000)] });
  assert.equal(r.ads[0].spend, 1234.56); assert.equal(r.ads[0].platform_revenue, 250);
});

test('missing or invalid spend is rejected, never read as zero', () => {
  const bad1 = metaRow('2026-07-01', 'A', 'X', ''); const bad2 = metaRow('2026-07-02', 'A', 'X', 'abc');
  const r = run({ meta: [bad1, bad2, metaRow('2026-07-03', 'A', 'X', 0)] });
  const s = r.sources.find((x) => x.source === 'meta');
  assert.equal(s.rejected.length, 2); assert.equal(s.kept, 1);
  assert.equal(r.ads[0].spend, 0, 'a real 0 is kept as 0');
});

test('empty source fails its check', () => {
  const r = run({ meta: [metaRow('2026-07-01', 'A', 'X', 5)] });
  assert.equal(r.checks.find((c) => c.name.startsWith('TikTok') && c.name.includes('rows')).status, 'fail');
});

test('absent feed day is a coverage gap; an observed zero day is a zero-report signal', () => {
  const meta = [metaRow('2026-07-01', 'A', 'X', 10, 0), metaRow('2026-07-03', 'A', 'X', 10, 2)];
  const orders = [order(1, '2026-07-01', 'meta', 'X'), order(2, '2026-07-01', 'meta', 'X'), order(3, '2026-07-02', 'meta', 'X'), order(4, '2026-07-02', 'meta', 'X')];
  const r = run({ meta, orders });
  const cov = r.checks.find((c) => c.name === 'Meta: daily coverage');
  assert.equal(cov.status, 'fail'); assert.match(cov.detail, /2026-07-02/);
  const z = r.zero.find((x) => x.ch === 'meta');
  assert.deepEqual(z.days.map((d) => d.d), ['2026-07-01'], 'missing 07-02 is not counted as zero');
  assert.equal(z.flagged.length, 1);
});

test('one-order zero day is reported but below the alert threshold', () => {
  const r = run({ meta: [metaRow('2026-07-01', 'A', 'X', 10, 0)], orders: [order(1, '2026-07-01', 'meta', 'X')] });
  const z = r.zero.find((x) => x.ch === 'meta');
  assert.equal(z.days.length, 1); assert.equal(z.flagged.length, 0);
  assert.equal(r.checks.find((c) => c.name === 'Meta: zero reported purchases').status, 'warn');
});

test('cancelled orders are not delivered: excluded from delivered value, CPA and return rate', () => {
  const r = run({ meta: [metaRow('2026-07-01', 'A', 'X', 300)], orders: [order(1, '2026-07-01', 'meta', 'X'), order(2, '2026-07-01', 'meta', 'X', 'cancelled'), order(3, '2026-07-01', 'meta', 'X', 'RTO')] });
  const m = r.mart.find((x) => x.campaign_id === 'A');
  assert.deepEqual([m.orders, m.delivered, m.cancelled, m.returned, m.delivered_value, m.revenue], [3, 1, 1, 1, 100, 300]);
  const ret = r.alerts.find((a) => a.metric === 'return_rate');
  assert.equal(ret.now, 50); assert.deepEqual(ret.inputs, { returned: 1, settled: 2 });
});

test('missing UTM, email and unknown sources stay separate', () => {
  const r = run({ meta: [metaRow('2026-07-01', 'A', 'X', 1)], orders: [order(1, '2026-07-01', null), order(2, '2026-07-01', 'newsletter'), order(3, '2026-07-01', 'pinterest', 'P'), order(4, '2026-07-01', 'meta', 'Unknown')] });
  assert.deepEqual(r.orders.map((o) => o.channel), ['no_utm', 'email', 'other_source', 'meta']);
  assert.equal(r.matchCount.unmatched, 1);
  assert.ok(r.mart.some((x) => x.campaign === '(unmatched) Unknown' && x.orders === 1));
  assert.equal(r.checks.find((c) => c.name === 'Orders: source attribution').status, 'warn');
});

test('CPA alert: exact 14 vs 28 day windows, thresholds, and insufficient history', () => {
  const ds = days(42), meta = [], orders = [];
  let n = 1;
  ds.forEach((d, i) => { meta.push(metaRow(d, 'A', 'X', 100)); const k = i < 28 ? 2 : 1; for (let j = 0; j < k; j++) orders.push(order(n++, d, 'meta', 'X')); });
  const r = run({ meta, orders });
  const a = r.alerts.find((x) => x.metric === 'cpa');
  assert.equal(a.before, 50); assert.equal(a.now, 100); assert.equal(a.change, 100); assert.equal(a.level, 'critical');
  assert.deepEqual(a.window, { last: [ds[28], ds[41]], prev: [ds[0], ds[27]] });
  assert.equal(a.inputs.delivered_now, 14); assert.equal(a.inputs.delivered_before, 56);
  const short = run({ meta: meta.slice(0, 41), orders: orders.filter((o) => o.created_at < ds[41]) });
  assert.equal(short.alerts.filter((x) => x.metric === 'cpa').length, 0);
  assert.match(short.alert_skips[0].reason, /needs 42 days/);
});

test('CPA: +30% is not an alert, +40% is a warning; zero delivered is skipped, not divided by 1', () => {
  const mk = (perPrev, perNow) => { const ds = days(42), meta = [], orders = []; let n = 1; ds.forEach((d, i) => { meta.push(metaRow(d, 'A', 'X', i < 28 ? perPrev : perNow)); orders.push(order(n++, d, 'meta', 'X')); }); return run({ meta, orders }); };
  assert.equal(mk(100, 130).alerts.filter((x) => x.metric === 'cpa').length, 0);
  assert.equal(mk(100, 140).alerts.find((x) => x.metric === 'cpa').level, 'warning');
  const ds = days(42), meta = ds.map((d) => metaRow(d, 'A', 'X', 100)), orders = ds.slice(0, 28).map((d, i) => order(i, d, 'meta', 'X'));
  const r = run({ meta, orders });
  assert.equal(r.alerts.filter((x) => x.metric === 'cpa').length, 0);
  assert.match(r.alert_skips[0].reason, /no delivered orders/);
});

test('CPA suppresses missing platform feeds in either comparison window, not observed zero purchases', () => {
  const ds = days(42);
  const meta = ds.map((d, i) => metaRow(d, 'A', 'Sale', i < 28 ? 100 : 160, i === 4 ? 0 : 1));
  const orders = ds.map((d, i) => order(i + 1, d, 'meta', 'Sale'));
  assert.equal(run({ meta, orders }).alerts.find((a) => a.metric === 'cpa').change, 60);
  for (const i of [4, 30]) {
    const r = run({ meta: meta.filter((_, j) => i !== j), orders });
    assert.equal(r.checks.find((c) => c.name === 'Meta: daily coverage').status, 'fail');
    assert.equal(r.alerts.some((a) => a.metric === 'cpa'), false);
    assert.deepEqual(r.alert_skips.find((s) => s.channel === 'meta').dates, [ds[i]]);
    assert.equal(r.alert_skips.find((s) => s.channel === 'meta').code, 'missing_ad_feed');
    assert.equal(r.zero.find((z) => z.ch === 'meta')?.days.some((d) => d.d === ds[i]) ?? false, false);
  }
});

test('CPA skips an undefined percentage change from a zero-cost baseline', () => {
  const ds = days(42);
  const r = run({
    meta: ds.map((d, i) => metaRow(d, 'A', 'Sale', i < 28 ? 0 : 100)),
    orders: ds.map((d, i) => order(i + 1, d, 'meta', 'Sale')),
  });
  assert.equal(r.alerts.some((a) => a.metric === 'cpa'), false);
  assert.equal(r.alert_skips.find((s) => s.channel === 'meta').code, 'zero_cpa_baseline');
});

test('ratios are N/A with zero denominators, never Infinity', () => {
  const t = L.summarize([{ channel: 'no_utm', spend: 0, revenue: 100, delivered_value: 100, platform_revenue: 0, new_customers: 1 }]);
  assert.equal(t.mer, null); assert.equal(t.sim_cash_mer, null); assert.equal(t.cost_per_new_customer, null);
});

test('filter totals: last 7 days of Meta equal sums from staged rows, ratios from summed parts', () => {
  const dir = path.join(__dirname, '..', 'raw');
  const raw = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const r = L.runPipeline({ meta: raw('meta_insights.json'), tiktok: raw('tiktok_report.json'), snap: raw('snap_stats.json'), shopify: raw('shopify_orders.json') });
  const last7 = new Set(L.calendar(r.period.start, r.period.end).slice(-7));
  const t = L.summarize(r.mart.filter((x) => x.channel === 'meta' && last7.has(x.date)));
  const spend = r.ads.filter((a) => a.channel === 'meta' && last7.has(a.date)).reduce((s, a) => s + a.spend, 0);
  const os = r.orders.filter((o) => o.channel === 'meta' && last7.has(o.date));
  const rev = os.reduce((s, o) => s + o.value, 0), dv = os.filter((o) => o.status === 'delivered').reduce((s, o) => s + o.value, 0);
  assert.equal(t.spend, Math.round(spend * 100) / 100); assert.equal(t.revenue, rev); assert.equal(t.delivered_value, dv);
  assert.equal(t.mer, rev / t.spend);
  assert.equal(t.cost_per_new_customer, t.spend / os.filter((o) => o.new_customer).length);
});

test('demo fixture: counts, Snap signal and alerts', () => {
  const dir = path.join(__dirname, '..', 'raw');
  const raw = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const r = L.runPipeline({ meta: raw('meta_insights.json'), tiktok: raw('tiktok_report.json'), snap: raw('snap_stats.json'), shopify: raw('shopify_orders.json') });
  assert.deepEqual([r.period.start, r.period.end, r.period.days, r.mart.length, r.orders.length], ['2026-07-02', '2026-09-30', 91, 728, 4255]);
  assert.equal(r.sources.find((s) => s.source === 'meta').duplicates, 1);
  const snap = r.zero.find((z) => z.ch === 'snap');
  assert.deepEqual(snap.days.map((d) => d.d), ['2026-08-05', '2026-08-06', '2026-08-07']);
  assert.equal(snap.days.reduce((s, d) => s + d.got, 0), 5); assert.equal(snap.flagged.length, 2);
  const cpa = r.alerts.find((a) => a.metric === 'cpa');
  assert.deepEqual([cpa.campaign, cpa.before, cpa.now, cpa.change], ['Creator_Video', 230, 511, 121.7]);
  assert.deepEqual(r.alerts.filter((a) => a.metric === 'return_rate').map((a) => [a.channel, a.now]), [['tiktok', 19.9], ['snap', 15.2]]);
});

test('SQL reference keeps the same key rules as lib.js', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'sql', '01_staging.sql'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'sql', '02_marts.sql'), 'utf8');
  for (const rule of ['/ 1e6', "'no_utm'", "'other_source'", 'campaign_id', 'cancelled', 'delivered_value', 'SAFE_DIVIDE', "'ambiguous'", "'unmatched'"]) assert.ok(sql.includes(rule), `SQL is missing ${rule}`);
});

// Cross-checks the write-up in the portfolio workspace (../CASE-STUDIES.md). Skipped when the repo runs alone.
const CASE_STUDIES = path.join(__dirname, '..', '..', 'CASE-STUDIES.md');
test('case study figures match the generated run', { skip: !fs.existsSync(CASE_STUDIES) && 'CASE-STUDIES.md is not in this repo' }, () => {
  const run = require('../warehouse/run.json');
  const cs = fs.readFileSync(CASE_STUDIES, 'utf8');
  const sec = cs.slice(cs.indexOf('## 3.'), cs.indexOf('## 4.'));
  const cpa = run.alerts.find((a) => a.metric === 'cpa');
  for (const v of [String(cpa.before), String(cpa.now), cpa.change + '%', '5 orders', String(run.data_period.days)]) assert.ok(sec.includes(v), `case study missing ${v}`);
});
