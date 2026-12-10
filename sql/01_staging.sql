-- BigQuery REFERENCE implementation of the staging rules in ../lib.js.
-- Not executed or deployed in this demo: the Node pipeline is the tested version (see ../test/).
-- Assumes connector tables in dataset `raw` with the same shapes as ../raw/*.json.

-- Meta: an absent purchase action means 0 (Meta omits zero actions). Identical duplicate rows collapse
-- via DISTINCT; keys that still repeat with different values are held out (see stg.ad_conflicts).
CREATE OR REPLACE VIEW stg.meta_rows AS
SELECT DISTINCT
  DATE(date_start) AS date, 'meta' AS channel, campaign_id, campaign_name AS campaign,
  SAFE_CAST(spend AS NUMERIC) AS spend, SAFE_CAST(impressions AS INT64) AS impressions, SAFE_CAST(clicks AS INT64) AS clicks,
  IFNULL((SELECT SAFE_CAST(a.value AS INT64) FROM UNNEST(actions) a WHERE a.action_type = 'purchase'), 0) AS platform_purchases,
  IFNULL((SELECT SAFE_CAST(a.value AS NUMERIC) FROM UNNEST(action_values) a WHERE a.action_type = 'purchase'), 0) AS platform_revenue
FROM raw.meta_insights;

CREATE OR REPLACE VIEW stg.tiktok_rows AS
SELECT DISTINCT
  DATE(SUBSTR(dimensions.stat_time_day, 1, 10)) AS date, 'tiktok' AS channel, dimensions.campaign_id, metrics.campaign_name AS campaign,
  SAFE_CAST(metrics.spend AS NUMERIC) AS spend, SAFE_CAST(metrics.impressions AS INT64) AS impressions, SAFE_CAST(metrics.clicks AS INT64) AS clicks,
  SAFE_CAST(metrics.complete_payment AS INT64) AS platform_purchases, SAFE_CAST(metrics.total_complete_payment_rate AS NUMERIC) AS platform_revenue
FROM raw.tiktok_report;

-- Snap: money is micro-currency (1 EGP = 1,000,000); start_time is local +03:00, so its date part is the Cairo date.
CREATE OR REPLACE VIEW stg.snap_rows AS
SELECT DISTINCT
  DATE(SUBSTR(start_time, 1, 10)) AS date, 'snap' AS channel, id AS campaign_id, name AS campaign,
  stats.spend / 1e6 AS spend, stats.impressions, stats.swipes AS clicks,
  stats.conversion_purchases AS platform_purchases, stats.conversion_purchases_value / 1e6 AS platform_revenue
FROM raw.snap_stats;

CREATE OR REPLACE VIEW stg.ad_rows AS
SELECT * FROM stg.meta_rows UNION ALL SELECT * FROM stg.tiktok_rows UNION ALL SELECT * FROM stg.snap_rows;

-- Rows with missing / invalid / negative values are rejected, never turned into 0.
CREATE OR REPLACE VIEW stg.ad_rejects AS
SELECT * FROM stg.ad_rows
WHERE spend IS NULL OR spend < 0 OR impressions IS NULL OR clicks IS NULL OR platform_purchases IS NULL OR platform_revenue IS NULL;

CREATE OR REPLACE VIEW stg.ad_conflicts AS
SELECT date, channel, campaign_id, COUNT(*) AS versions
FROM stg.ad_rows WHERE NOT (spend IS NULL OR spend < 0 OR impressions IS NULL OR clicks IS NULL OR platform_purchases IS NULL OR platform_revenue IS NULL)
GROUP BY 1, 2, 3 HAVING COUNT(*) > 1;

CREATE OR REPLACE VIEW stg.ads AS
SELECT r.* FROM stg.ad_rows r
LEFT JOIN stg.ad_conflicts c USING (date, channel, campaign_id)
WHERE c.campaign_id IS NULL
  AND NOT (r.spend IS NULL OR r.spend < 0 OR r.impressions IS NULL OR r.clicks IS NULL OR r.platform_purchases IS NULL OR r.platform_revenue IS NULL);

-- Shopify orders. Status comes from tags in this demo: not proof of courier delivery or cash.
CREATE OR REPLACE VIEW stg.orders AS
SELECT DISTINCT
  name AS order_name,
  DATE(SUBSTR(created_at, 1, 10)) AS date,
  CASE
    WHEN REGEXP_EXTRACT(landing_site, r'utm_source=([^&]+)') IN ('meta', 'tiktok', 'snap') THEN REGEXP_EXTRACT(landing_site, r'utm_source=([^&]+)')
    WHEN REGEXP_EXTRACT(landing_site, r'utm_source=([^&]+)') = 'newsletter' THEN 'email'
    WHEN REGEXP_EXTRACT(landing_site, r'utm_source=([^&]+)') IS NULL THEN 'no_utm'
    ELSE 'other_source'
  END AS channel,
  REGEXP_EXTRACT(landing_site, r'utm_campaign=([^&]+)') AS utm_campaign,
  SAFE_CAST(total_price AS NUMERIC) AS value,
  CASE WHEN tags LIKE '%RTO%' THEN 'returned' WHEN LOWER(tags) LIKE '%cancel%' THEN 'cancelled' ELSE 'delivered' END AS status,
  customer.orders_count = 1 AS new_customer
FROM raw.shopify_orders;
