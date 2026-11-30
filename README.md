# eBay Scout Bot

A Telegram sourcing assistant for industrial surplus and spare parts. Snap a photo of a nameplate (or type a part number), and the bot reads the label with Vision AI, pulls live eBay comps, and replies with a **maximum buy target** in both USD and AED, so you can make a go/no-go call while standing in front of the pallet.

This repo contains the **Cloudflare Worker** version (`_worker.js`), which runs serverless and receives Telegram updates through a webhook.

---

## Features

- **Photo-to-part recognition**: sends the image to OpenAI Vision (`gpt-4o-mini`) and extracts `Brand | MPN | Series | Country of Origin` for every readable label in the shot.
- **Live eBay market data**: queries the eBay Browse API (US marketplace) for active fixed-price and auction listings, then segments them into Used, New and For Parts.
- **Buy-target calculator**: applies a configurable percentage rule to the lowest used comp (see [Pricing rules](#pricing-rules)).
- **Dual currency**: every figure is shown in USD and AED.
- **Lot / pallet mode**: scan items one by one with `/lot`, then `/done` for an aggregate valuation with anchor items and a negotiation range.
- **Wide-angle multi-part detection**: one photo with several labels returns a lot report automatically.
- **One-tap Google Sheets export**: a `Save to Sheet` button posts the part, an SEO title (80 characters or fewer), buy target, suggested list price and a description template to your sheet via webhook.
- **Direct text search**: send a plain part number to skip the photo step.

---

## Commands

| Command / input | What it does |
| --- | --- |
| `/start` | Shows the welcome message and usage modes |
| Photo of one label | Single-item scan with comps, buy target and action buttons |
| Photo with several labels | Parallel lookup and a lot valuation report |
| Plain text (e.g. `6ES7 214-1BD23-0XB0`) | Searches eBay for that exact part number |
| `/lot` | Starts a pallet session; each photo is added to the lot |
| `/done` | Closes the session and sends the aggregate valuation |
| `/cancel` | Discards the active lot session |

---

## Pricing rules

Defined at the top of `_worker.js`:

| Constant | Value | Applies to |
| --- | --- | --- |
| `TARGET_SINGLE_BUY_PERCENTAGE` | `0.25` | Max buy target for a single used item: 25% of the lowest used comp |
| `TARGET_LOT_BUY_PERCENTAGE` | `0.10` | Max buy target for a lot: 10% of the summed lowest comps |
| `USD_TO_AED_RATE` | `3.6725` | USD to AED conversion (fixed peg) |

Other behaviour worth knowing:

- If there are no used comps, the bot falls back to **50% of the lowest new price** as an estimated used value and labels the card accordingly.
- The suggested listing price is **90% of the lowest used comp** (minimum $1).
- "For Parts" listings are excluded from price statistics but counted in the market split.
- Comps are **active listings**, not sold prices, so treat results as a ceiling indicator rather than a realised value.
- The negotiation guidance on lot reports opens at 70% of the lot target and treats the target as the walk-away ceiling.

Adjust the constants to match your own margin model.

---

## Architecture

```
Telegram ──► Cloudflare Worker (_worker.js)
                 │
                 ├─► OpenAI Vision API ........ label / nameplate extraction
                 ├─► eBay OAuth + Browse API .. active listing comps
                 ├─► Cloudflare KV (optional) . lot sessions + last scan cache
                 └─► Google Sheets webhook .... catalog export (optional)
```

Session state (active lots and the last scan for the save button) is stored in Cloudflare KV when a `LOT_STORE` binding exists, with a 24-hour expiry. Without it, the worker falls back to in-memory storage, which is **not reliable on serverless** because isolates are recycled. Bind KV for any real use.

---

## Requirements

- A [Cloudflare](https://dash.cloudflare.com/) account and [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (`npm i -g wrangler`)
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- An [OpenAI API key](https://platform.openai.com/)
- eBay developer credentials (Client ID and Client Secret) from the [eBay Developers Program](https://developer.ebay.com/)
- *(Optional)* A Google Apps Script web app URL that appends rows to your sourcing sheet

---

## Setup

### 1. Clone and install

```bash
git clone https://github.com/edgeindustrial/ebay_scout_bot_py.git
cd ebay_scout_bot_py
```

### 2. Point Wrangler at the worker

`wrangler.toml` currently references `src/index.js`. Either move the worker there:

```bash
mkdir -p src && cp _worker.js src/index.js
```

or change the entry point in `wrangler.toml` (and `package.json`):

```toml
name = "ebay-scout-bot"
main = "_worker.js"
compatibility_date = "2024-04-01"
```

### 3. (Recommended) Create a KV namespace

```bash
wrangler kv namespace create LOT_STORE
```

Add the returned binding to `wrangler.toml`:

```toml
[[kv_namespaces]]
binding = "LOT_STORE"
id = "<your-namespace-id>"
```

### 4. Set secrets

```bash
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put OPENAI_API_KEY
wrangler secret put EBAY_CLIENT_ID
wrangler secret put EBAY_CLIENT_SECRET
wrangler secret put GOOGLE_SHEET_WEBHOOK_URL   # optional, enables "Save to Sheet"
```

| Name | Required | Purpose |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | Telegram Bot API access |
| `OPENAI_API_KEY` | Yes | Vision label extraction |
| `EBAY_CLIENT_ID` | Yes | eBay OAuth (client credentials) |
| `EBAY_CLIENT_SECRET` | Yes | eBay OAuth (client credentials) |
| `GOOGLE_SHEET_WEBHOOK_URL` | No | Endpoint that receives saved items |
| `LOT_STORE` (KV binding) | Recommended | Persistent sessions for lot mode and save button |

### 5. Deploy

```bash
wrangler deploy
```

### 6. Register the Telegram webhook

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://<your-worker>.workers.dev"
```

Open the worker URL in a browser; a `GET` request returns `eBay Scout Bot is Online 🟢` as a health check. Then message your bot on Telegram.

---

## Google Sheets integration

When you tap **Save to Sheet**, the worker sends a JSON `POST` to `GOOGLE_SHEET_WEBHOOK_URL`:

```json
{
  "brand": "SIEMENS",
  "mpn": "6ES7214-1BD23-0XB0",
  "series": "S7-200",
  "country": "Germany",
  "description": "CONDITION: ...",
  "condition": "Used",
  "suggestedTitle": "SIEMENS S7-200 6ES7214-1BD23-0XB0 Surplus Tested Clean Pull Fast Ship",
  "buyTargetUsd": "$12.50",
  "suggestedListUsd": "$45.00",
  "status": "Draft / Unlisted"
}
```

Your Apps Script `doPost(e)` should parse `e.postData.contents` and append a row. The description text comes from `DESCRIPTION_BOILERPLATE` in `_worker.js`; edit it to match your own listing terms.

---

## Local development

```bash
wrangler dev
```

Expose the local port with a tunnel (for example `cloudflared tunnel --url http://localhost:8787`) and point your Telegram webhook at the tunnel URL while testing.

---

## Known limitations

- Prices come from **active** eBay listings and the US marketplace (`EBAY_US`) only.
- The eBay OAuth token is requested on every lookup; there is no token caching yet.
- Replies use Telegram's legacy `Markdown` parse mode, so unusual characters in part numbers can occasionally break message formatting.
- The webhook endpoint does not verify Telegram's secret token header. Consider adding `secret_token` to `setWebhook` and validating `X-Telegram-Bot-Api-Secret-Token` before using this in production.
- The USD to AED rate is hard-coded.

---

## Contributing

Issues and pull requests are welcome. For larger changes, please open an issue first to discuss what you would like to change.

---

## License

Released under the [MIT License](LICENSE).

---

## Disclaimer

This tool provides estimates for sourcing decisions only. It is not affiliated with or endorsed by eBay, Telegram, OpenAI or Google. Always verify part numbers, condition and market prices before purchasing.
