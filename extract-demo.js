// Writes demo API responses in the SAME shape each platform returns, so the pipeline code is real.
// Fake data, seeded: same output every run. Period: 91 days ending 2026-09-30.
const fs = require('fs');
const path = require('path');

let seed = 77031;
const rand = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const noise = (a = 0.15) => 1 + (rand() * 2 - 1) * a;
const START = Date.UTC(2026, 6, 2); // 2 Jul 2026
const DAYS = 91;
const day = (i) => new Date(START + i * 864e5).toISOString().slice(0, 10);

const CAMPAIGNS = {
  meta: [
    { id: '120210000000001', name: 'Prospecting_Broad', budget: 1500, cpm: 38, ctr: 0.011, cvr: 0.019, aov: 980, inflate: 1.28 },
    { id: '120210000000002', name: 'Retargeting_30d', budget: 520, cpm: 61, ctr: 0.019, cvr: 0.041, aov: 1040, inflate: 1.41 },
    { id: '120210000000003', name: 'Creator_Video', budget: 760, cpm: 29, ctr: 0.014, cvr: 0.021, aov: 910, inflate: 1.22 },
  ],
  tiktok: [
    { id: '1790000000000001', name: 'Spark_Ads_UGC', budget: 650, cpm: 22, ctr: 0.009, cvr: 0.012, aov: 860, inflate: 1.55 },
    { id: '1790000000000002', name: 'Search_Ads_Test', budget: 210, cpm: 34, ctr: 0.016, cvr: 0.017, aov: 900, inflate: 1.36 },
  ],
  snap: [
    { id: 'a1b2c3d4-0001', name: 'Story_Ads_Women_18_34', budget: 380, cpm: 17, ctr: 0.007, cvr: 0.010, aov: 840, inflate: 1.62 },
  ],
};
const RETURN = { meta: 0.12, tiktok: 0.19, snap: 0.21, organic: 0.07 };

const meta = [], tiktokList = [], snapStats = [], orders = [];
let orderSeq = 30001;

for (let i = 0; i < DAYS; i++) {
  const date = day(i);
  const dow = new Date(date).getUTCDay();
  const weekly = [1.12, 0.92, 0.95, 0.97, 1.02, 1.18, 1.21][dow]; // Thu/Fri peaks for Egypt
  const trend = 1 + i * 0.0035;
  // Sale event 11-13 Sep and a tracking outage on Snap 5-7 Aug (pixel down: platform reports nothing)
  const sale = date >= '2026-09-11' && date <= '2026-09-13' ? 1.9 : 1;
  for (const [channel, list] of Object.entries(CAMPAIGNS)) {
    for (const c of list) {
      // Creative fatigue on Creator_Video from mid-Sep: CPM up, CVR down
      const fatigue = c.name === 'Creator_Video' && date >= '2026-09-15' ? 0.62 : 1;
      const spend = +(c.budget * 2.2 * noise(0.12) * trend * (sale > 1 ? 1.4 : 1)).toFixed(2);
      const impressions = Math.round((spend / c.cpm) * 1000 * noise(0.08) / (fatigue < 1 ? 1.25 : 1));
      const clicks = Math.round(impressions * c.ctr * noise(0.1));
      const real = Math.max(0, Math.round(clicks * c.cvr * 0.45 * noise(0.25) * weekly * sale * fatigue));
      const realValue = Math.round(real * c.aov * noise(0.1));
      const outage = channel === 'snap' && date >= '2026-08-05' && date <= '2026-08-07';
      const reported = outage ? 0 : Math.round(real * c.inflate * noise(0.1));
      const reportedValue = outage ? 0 : Math.round(realValue * c.inflate * noise(0.08));

      if (channel === 'meta') meta.push({
        date_start: date, date_stop: date, campaign_id: c.id, campaign_name: c.name, account_currency: 'EGP',
        spend: spend.toFixed(2), impressions: String(impressions), clicks: String(clicks),
        actions: [{ action_type: 'link_click', value: String(clicks) }, { action_type: 'purchase', value: String(reported) }],
        action_values: [{ action_type: 'purchase', value: reportedValue.toFixed(2) }],
      });
      if (channel === 'tiktok') tiktokList.push({
        dimensions: { stat_time_day: `${date} 00:00:00`, campaign_id: c.id },
        metrics: { campaign_name: c.name, spend: spend.toFixed(2), impressions: String(impressions), clicks: String(clicks), complete_payment: String(reported), total_complete_payment_rate: reportedValue.toFixed(2), currency: 'EGP' },
      });
      if (channel === 'snap') snapStats.push({
        id: c.id, name: c.name, type: 'CAMPAIGN', granularity: 'DAY', start_time: `${date}T00:00:00.000+03:00`,
        stats: { spend: Math.round(spend * 1e6), impressions, swipes: clicks, conversion_purchases: reported, conversion_purchases_value: Math.round(reportedValue * 1e6) },
      });

      // Shopify orders for this campaign (what really came in, tagged by UTM)
      for (let k = 0; k < real; k++) {
        const status = rand() < RETURN[channel] ? 'returned' : rand() < 0.04 ? 'cancelled' : 'delivered';
        orders.push({
          id: 6100000000 + orderSeq, name: '#' + orderSeq++, created_at: `${date}T${String(9 + Math.floor(rand() * 13)).padStart(2, '0')}:${String(Math.floor(rand() * 60)).padStart(2, '0')}:00+03:00`,
          total_price: String(Math.round(c.aov * noise(0.25))), currency: 'EGP', payment_gateway_names: [rand() < 0.86 ? 'Cash on Delivery (COD)' : 'paymob'],
          customer: { orders_count: rand() < 0.68 ? 1 : 2 + Math.floor(rand() * 3) },
          landing_site: `/products/item?utm_source=${channel}&utm_medium=paid_social&utm_campaign=${c.name}`,
          fulfillment_status: status === 'cancelled' ? null : 'fulfilled', tags: status === 'returned' ? 'RTO' : status === 'cancelled' ? 'cancelled' : 'delivered',
        });
      }
    }
  }
  // Organic / direct / email
  const organic = Math.round(9 * noise(0.3) * weekly * sale * trend);
  for (let k = 0; k < organic; k++) {
    const status = rand() < RETURN.organic ? 'returned' : 'delivered';
    orders.push({
      id: 6100000000 + orderSeq, name: '#' + orderSeq++, created_at: `${date}T${String(9 + Math.floor(rand() * 13)).padStart(2, '0')}:10:00+03:00`,
      total_price: String(Math.round(1020 * noise(0.25))), currency: 'EGP', payment_gateway_names: ['Cash on Delivery (COD)'],
      customer: { orders_count: rand() < 0.4 ? 1 : 3 }, landing_site: rand() < 0.5 ? '/' : '/collections/all?utm_source=newsletter&utm_medium=email',
      fulfillment_status: 'fulfilled', tags: status === 'returned' ? 'RTO' : 'delivered',
    });
  }
}
// A duplicated Meta row (API pagination overlap) the pipeline must remove
meta.push({ ...meta[42] });

const dir = path.join(__dirname, 'raw');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'meta_insights.json'), JSON.stringify({ data: meta, paging: { cursors: {} } }, null, 1));
fs.writeFileSync(path.join(dir, 'tiktok_report.json'), JSON.stringify({ code: 0, message: 'OK', data: { list: tiktokList, page_info: { total_number: tiktokList.length } } }, null, 1));
fs.writeFileSync(path.join(dir, 'snap_stats.json'), JSON.stringify({ request_status: 'SUCCESS', timeseries_stats: snapStats.map((s) => ({ timeseries_stat: s })) }, null, 1));
fs.writeFileSync(path.join(dir, 'shopify_orders.json'), JSON.stringify({ orders }, null, 1));
console.log(`Raw files: meta ${meta.length} rows, tiktok ${tiktokList.length}, snap ${snapStats.length}, shopify ${orders.length} orders`);
