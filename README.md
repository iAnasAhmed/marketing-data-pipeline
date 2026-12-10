# Marketing data pipeline + dashboard

[![CI](https://github.com/iAnasAhmed/marketing-data-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/iAnasAhmed/marketing-data-pipeline/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Case study: https://anasahmed-portfolio.pages.dev/projects/marketing-data-pipeline/

Turns inconsistent ad-platform and store exports into one daily campaign table a media buyer can trust. It also separates reporting problems (missing feeds, zero-reported days) from performance changes. **Synthetic demo data only.** The files have each platform's API *shape*, but compatibility with the live APIs was not tested.

## Data flow
| Step | File | Output |
|---|---|---|
| Extract (seeded demo) | `extract-demo.js` | `raw/meta_insights.json`, `tiktok_report.json`, `snap_stats.json`, `shopify_orders.json` |
| Stage, mart, checks, alerts | `pipeline.js` (rules in `lib.js`) | `warehouse/stg_ads.csv`, `stg_orders.csv`, `mart_campaign_daily.csv`, `run.json`, `dashboard-data.js` |
| SQL reference | `sql/01_staging.sql`, `sql/02_marts.sql` | The same rules for BigQuery. **Not executed or deployed.** |

## Definitions
- **Grain:** one row per date × channel × campaign key. Paid ads are keyed by campaign ID, and names are display labels only.
- **Campaign join:** a Shopify `utm_campaign` maps to an ad campaign only when that name points to exactly one campaign ID in its channel. Otherwise the order is kept as its own "(unmatched)" or "(ambiguous)" row. Spend is never merged across campaigns that share a name.
- **Dates and money:** Cairo dates. Snap's `start_time` is +03:00, so its date part is used. All money is EGP. Snap money is micro-currency (÷ 1,000,000).
- **Sources per metric:**
  - spend, clicks and platform-reported purchases and value come from each ad platform;
  - order value, status and new customer come from Shopify.
- **Order status** comes from Shopify tags: `RTO` → returned, `cancel` → cancelled, otherwise delivered. "Delivered value" is **simulated**: it is not courier or cash settlement data.
- **Channels:** `meta`, `tiktok`, `snap` (paid UTM), `email` (`utm_source=newsletter`), `no_utm` (organic / direct), `other_source` (any other UTM).
- **MER** = store order value (all channels) ÷ ad spend.
- **Simulated cash MER** = delivered value ÷ ad spend.
- **Cost per new customer** = paid spend ÷ new customers from paid UTMs.
- **Simulated cash ROAS** (per campaign) = delivered value ÷ that campaign's spend.
- All ratios are computed from summed numerators and denominators, and show N/A when the denominator is 0.

## Checks (whole run, not the dashboard filter)
- **Rows loaded per source:** identical duplicates are removed; conflicting duplicates and missing or invalid numbers are held out and fail the check. They are never read as 0. An empty source fails.
- **Daily coverage per platform:** a day with no rows is a *missing feed*.
- **Zero reported purchases:** an *observed* day with 0 platform purchases while the store got orders. The alert fires at 2 or more orders that day. It is a signal to investigate tracking or ingestion, not proof of a pixel failure.
- **Source attribution:** paid UTM, email, no UTM and unrecognised source are reported separately. UTM-to-campaign matching is checked too.
- **Platform-reported vs store value:** shown side by side, never added together.
- **Data coverage:** the data period, kept separate from the time the pipeline ran.

## Alerts
- **Cost per delivered order:** the last 14 days vs the 28 before, anchored to the last data day. Delivered excludes returned and cancelled orders. Above +30% is a warning, above +50% is critical. A campaign is skipped when history is under 42 days, its platform has a missing feed day within the 42-day comparison, either window has no delivered orders, or the baseline CPA is zero. An observed ad row with zero purchases is not a missing feed.
- **Return rate per channel:** returned ÷ (delivered + returned), over the whole run. Above 15% is a warning.

## Run
```
node extract-demo.js
node pipeline.js
node --test
```
Needs Node 20 or newer. No install step: it uses only Node's built-in modules.

## What the demo data contains
- A planted Snap tracking gap on 5–7 Aug. Snap rows arrive with 0 purchases while the store gets 5 Snap orders. Only 6 and 7 Aug reach the 2-order alert threshold.
- A cost rise on Meta's Creator_Video campaign from 15 Sep.
- One duplicated Meta row (paging overlap).
