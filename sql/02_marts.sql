-- BigQuery REFERENCE implementation of the mart, checks and alerts in ../lib.js (not executed in this demo).
-- Grain: date × channel × campaign key. Paid ads are keyed by campaign_id; names are display labels.

-- Explicit UTM → campaign map: a name that points to exactly one campaign_id in its channel.
CREATE OR REPLACE VIEW mart.utm_campaign_map AS
SELECT channel, campaign AS utm_campaign, IF(COUNT(DISTINCT campaign_id) = 1, ANY_VALUE(campaign_id), NULL) AS campaign_id,
       COUNT(DISTINCT campaign_id) AS ids
FROM stg.ads GROUP BY 1, 2;

CREATE OR REPLACE VIEW mart.orders_keyed AS
SELECT o.*,
  CASE WHEN o.channel NOT IN ('meta', 'tiktok', 'snap') THEN 'not_paid'
       WHEN m.ids = 1 THEN 'matched' WHEN m.ids > 1 THEN 'ambiguous' ELSE 'unmatched' END AS match,
  IF(m.ids = 1, m.campaign_id, NULL) AS campaign_id
FROM stg.orders o LEFT JOIN mart.utm_campaign_map m ON m.channel = o.channel AND m.utm_campaign = o.utm_campaign;

CREATE OR REPLACE TABLE mart.campaign_daily PARTITION BY date CLUSTER BY channel AS
WITH ads AS (
  SELECT date, channel, campaign_id, campaign, 'ad_row' AS match, spend, impressions, clicks, platform_purchases, platform_revenue,
         campaign_id AS k FROM stg.ads
),
orders AS (
  SELECT date, channel, campaign_id,
    CASE match WHEN 'matched' THEN utm_campaign WHEN 'not_paid' THEN '(none)' ELSE CONCAT('(', match, ') ', IFNULL(utm_campaign, 'no campaign')) END AS campaign,
    match, COALESCE(campaign_id, IF(match = 'not_paid', '-', CONCAT('(', match, ') ', IFNULL(utm_campaign, 'no campaign')))) AS k,
    COUNT(*) AS orders, SUM(value) AS revenue,
    COUNTIF(status = 'delivered') AS delivered, SUM(IF(status = 'delivered', value, 0)) AS delivered_value,
    COUNTIF(status = 'returned') AS returned, COUNTIF(status = 'cancelled') AS cancelled, COUNTIF(new_customer) AS new_customers
  FROM mart.orders_keyed GROUP BY 1, 2, 3, 4, 5, 6
)
SELECT COALESCE(a.date, o.date) AS date, COALESCE(a.channel, o.channel) AS channel, COALESCE(a.campaign_id, o.campaign_id) AS campaign_id,
  COALESCE(a.campaign, o.campaign) AS campaign, COALESCE(a.match, o.match) AS match,
  IFNULL(a.spend, 0) AS spend, IFNULL(a.impressions, 0) AS impressions, IFNULL(a.clicks, 0) AS clicks,
  IFNULL(a.platform_purchases, 0) AS platform_purchases, IFNULL(a.platform_revenue, 0) AS platform_revenue,
  IFNULL(o.orders, 0) AS orders, IFNULL(o.revenue, 0) AS revenue, IFNULL(o.delivered, 0) AS delivered, IFNULL(o.delivered_value, 0) AS delivered_value,
  IFNULL(o.returned, 0) AS returned, IFNULL(o.cancelled, 0) AS cancelled, IFNULL(o.new_customers, 0) AS new_customers
FROM ads a FULL OUTER JOIN orders o ON a.date = o.date AND a.channel = o.channel AND a.k = o.k;

-- Check: per-platform coverage. A day with no ad row is a missing feed, not a zero.
SELECT channel, d AS missing_day
FROM UNNEST(['meta', 'tiktok', 'snap']) channel,
     UNNEST(GENERATE_DATE_ARRAY((SELECT MIN(date) FROM mart.campaign_daily), (SELECT MAX(date) FROM mart.campaign_daily))) d
WHERE NOT EXISTS (SELECT 1 FROM stg.ads a WHERE a.channel = channel AND a.date = d);

-- Check: observed days with 0 platform purchases while the store got orders (alert at 2+ orders).
SELECT date, channel, SUM(orders) AS store_orders, SUM(orders) >= 2 AS alert
FROM mart.campaign_daily
WHERE channel IN ('meta', 'tiktok', 'snap') AND date IN (SELECT date FROM stg.ads s WHERE s.channel = campaign_daily.channel)
GROUP BY 1, 2 HAVING SUM(platform_purchases) = 0 AND SUM(orders) > 0;

-- Alert: delivered CPA, last 14 days vs the 28 before, anchored to the data's last day (not today).
WITH bounds AS (SELECT MAX(date) AS end_date FROM mart.campaign_daily),
w AS (
  SELECT channel, campaign_id,
    SUM(IF(date > DATE_SUB(end_date, INTERVAL 14 DAY), spend, 0)) AS spend_now,
    SUM(IF(date > DATE_SUB(end_date, INTERVAL 14 DAY), delivered, 0)) AS delivered_now,
    SUM(IF(date <= DATE_SUB(end_date, INTERVAL 14 DAY) AND date > DATE_SUB(end_date, INTERVAL 42 DAY), spend, 0)) AS spend_before,
    SUM(IF(date <= DATE_SUB(end_date, INTERVAL 14 DAY) AND date > DATE_SUB(end_date, INTERVAL 42 DAY), delivered, 0)) AS delivered_before
  FROM mart.campaign_daily, bounds WHERE campaign_id IS NOT NULL GROUP BY 1, 2
)
SELECT *, SAFE_DIVIDE(spend_now, delivered_now) AS cpa_now, SAFE_DIVIDE(spend_before, delivered_before) AS cpa_before,
  (SAFE_DIVIDE(SAFE_DIVIDE(spend_now, delivered_now), SAFE_DIVIDE(spend_before, delivered_before)) - 1) * 100 AS change_pct
FROM w;

-- Alert: return rate per channel = returned / (delivered + returned); cancelled orders are not settled.
SELECT channel, SAFE_DIVIDE(SUM(returned), SUM(delivered) + SUM(returned)) * 100 AS return_rate_pct
FROM mart.campaign_daily WHERE channel IN ('meta', 'tiktok', 'snap') GROUP BY 1;

-- Headline numbers: ratios from summed numerators and denominators.
SELECT SUM(spend) AS spend, SUM(revenue) AS store_order_value, SUM(delivered_value) AS simulated_delivered_value,
  SAFE_DIVIDE(SUM(revenue), SUM(spend)) AS mer, SAFE_DIVIDE(SUM(delivered_value), SUM(spend)) AS simulated_cash_mer,
  SAFE_DIVIDE(SUM(IF(channel IN ('meta', 'tiktok', 'snap'), spend, 0)), SUM(IF(channel IN ('meta', 'tiktok', 'snap'), new_customers, 0))) AS cost_per_new_customer
FROM mart.campaign_daily;
