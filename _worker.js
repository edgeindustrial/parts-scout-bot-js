/**
 * ==========================================
 * TOP-LEVEL CONFIGURATION & CONSTANTS
 * ==========================================
 */
const USD_TO_AED_RATE = 3.6725;

const TARGET_BUY_PERCENTAGE = 0.10; // Buy target is 35% of the lowest active comp
// 10% Rule (For High-Value/Verified Part Numbers): 5% - 10% | 2% - 5% for sold comps
// Scrap/Weight Baseline (For Unknown/Untested Bulk): 1.50 USD - 3.00 USD per kilogram
// Estimated True Sold Price = Lowest Active Price x 0.40 (60% Illusion Discount)
// Maximum Sourcing Target = (Estimated True Sold Price - (Estimated Shipping + eBay Fees)) / Risk Multiplier Buffer (3.0)

const EBAY_GLOBAL_ID = "EBAY_US";

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("eBay Scout Bot is Online 🟢", { status: 200 });
    }

    try {
      const update = await request.json();
      await handleTelegramUpdate(update, env);
      return new Response("OK", { status: 200 });
    } catch (err) {
      console.error("Webhook processing error:", err);
      return new Response("Error", { status: 500 });
    }
  },
};

/**
 * Main Telegram Event Router
 */
async function handleTelegramUpdate(update, env) {
  const message = update.message;
  if (!message) return;

  const chatId = message.chat.id;

  // Handle /start command
  if (message.text && message.text.startsWith("/start")) {
    const welcome =
      `🏭 *eBay Scout Bot Online*\n\n` +
      `• *Snap a photo* of any industrial nameplate / label\n` +
      `• Or *type the part number* directly.\n\n` +
      `_Powered by Cloudflare Serverless Edge_`;
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, welcome);
    return;
  }

  // Handle Photo Upload
  if (message.photo && message.photo.length > 0) {
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "🔍 _Reading label with Vision AI..._");

    // 1. Get highest resolution photo
    const photo = message.photo[message.photo.length - 1];
    const imageBase64 = await downloadTelegramPhotoAsBase64(env.TELEGRAM_BOT_TOKEN, photo.file_id);

    // 2. Extract Brand and Part Number using OpenAI
    const ocr = await extractPartWithVision(env.OPENAI_API_KEY, imageBase64);
    if (!ocr.success) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `⚠️ ${ocr.error}. Please type the part number manually.`);
      return;
    }

    // 3. Build exact search query: Brand "[Part Number]"
    const searchQuery = formatEbayQuery(ocr.brand, ocr.partNumber);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `_🎯 Found: \`${ocr.brand ? ocr.brand + ' ' : ''}${ocr.partNumber}\`\n🔍 Searching eBay for: \`${searchQuery}\`..._`);

    // 4. Query eBay API
    const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, ocr.partNumber, ocr.brand);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, formatResultCard(stats));
    return;
  }

  // Handle Text Message
  if (message.text) {
    const partNumber = message.text.trim();
    const searchQuery = `"${partNumber}"`;
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `_🔍 Searching eBay for: \`${searchQuery}\`..._`);

    const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, partNumber, "");
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, formatResultCard(stats));
  }
}

/**
 * Format eBay query with brand and quoted part number
 */
function formatEbayQuery(brand, partNumber) {
  const cleanPart = partNumber.replace(/"/g, "").trim();
  const cleanBrand = brand && brand !== "UNKNOWN" && brand.toLowerCase() !== "n/a" ? brand.trim() : "";
  
  if (cleanBrand) {
    return `${cleanBrand} "${cleanPart}"`;
  }
  return `"${cleanPart}"`;
}

/**
 * OpenAI Vision Label Extraction
 */
async function extractPartWithVision(apiKey, base64Image) {
  const prompt =
    "You are an industrial automation equipment expert. Analyze this equipment label photo. " +
    "Extract the Brand/Manufacturer (e.g. Siemens, Allen-Bradley, Omron, Mettler Toledo, Ferraz Shawmut) " +
    "and the exact Part Number / Catalog Model Number (e.g. 6ES7315-2AH14-0AB0, PB1502-S, 323A2433P6). " +
    "Reply ONLY in this format: BRAND | PART_NUMBER. If brand is unreadable or not present, return: UNKNOWN | PART_NUMBER.";

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,{base64Image}`.replace("{base64Image}", base64Image) } },
          ],
        },
      ],
      max_tokens: 60,
    }),
  });

  const data = await response.json();
  const raw = data.choices?.[0]?.message?.content?.trim() || "";

  if (!raw.includes("|")) {
    return { success: false, error: "Could not identify a clear part number." };
  }

  const [brandRaw, partRaw] = raw.split("|").map((s) => s.trim());
  return {
    success: true,
    brand: brandRaw === "UNKNOWN" ? "" : brandRaw,
    partNumber: partRaw,
  };
}

/**
 * eBay OAuth Token & Browse API Query
 */
async function queryEbayBrowse(clientId, clientSecret, searchQuery, partNumber, brand) {
  // 1. Get OAuth Token
  const authHeader = btoa(`${clientId}:${clientSecret}`);
  const tokenRes = await fetch("https://api.ebay.com/identity/v1/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${authHeader}`,
    },
    body: "grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope",
  });

  const tokenData = await tokenRes.json();
  const accessToken = tokenData.access_token;
  if (!accessToken) {
    return { success: false, error: "eBay Authentication failed. Check credentials." };
  }

  // 2. Query Browse API
  const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?q=${encodeURIComponent(searchQuery)}&limit=50&filter=buyingOptions:{FIXED_PRICE|AUCTION}`;
  const searchRes = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "X-EBAY-C-MARKETPLACE-ID": EBAY_GLOBAL_ID,
    },
  });

  const searchData = await searchRes.json();
  const items = searchData.itemSummaries || [];

  if (items.length === 0) {
    return {
      success: true,
      partNumber,
      brand,
      searchQuery,
      activeCount: 0,
    };
  }

  const prices = items
    .filter((i) => i.price && i.price.currency === "USD")
    .map((i) => parseFloat(i.price.value))
    .filter((p) => p > 0);

  if (prices.length === 0) {
    return { success: false, error: "No USD price points found in market listings." };
  }

  const minUsd = Math.min(...prices);
  const maxUsd = Math.max(...prices);
  const avgUsd = prices.reduce((a, b) => a + b, 0) / prices.length;

  const targetBuyUsd = minUsd * TARGET_BUY_PERCENTAGE;
  const targetBuyAed = targetBuyUsd * USD_TO_AED_RATE;

  return {
    success: true,
    partNumber,
    brand,
    searchQuery,
    activeCount: prices.length,
    minUsd,
    avgUsd,
    maxUsd,
    minAed: minUsd * USD_TO_AED_RATE,
    avgAed: avgUsd * USD_TO_AED_RATE,
    maxAed: maxUsd * USD_TO_AED_RATE,
    targetBuyUsd,
    targetBuyAed,
  };
}

/**
 * Format Result Card with Prominent Buy Target
 */
function formatResultCard(stats) {
  if (!stats.success) {
    return `⚠️ *eBay API Error:* ${stats.error}`;
  }

  const ebaySearchLink = `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(stats.searchQuery)}`;

  if (stats.activeCount === 0) {
    return (
      `❌ *NO ACTIVE MARKET COMPS*\n\n` +
      `*P/N:* \`${stats.partNumber}\`\n` +
      `*Search:* \`${stats.searchQuery}\`\n` +
      `⚠️ Zero current sellers on eBay for this exact query.\n\n` +
      `🔗 [Search eBay Manually](${ebaySearchLink})`
    );
  }

  return (
    `🟢 *MARKET DATA FOUND*\n` +
    ` • *Manufacturer:* ${stats.brand || "N/A"}\n` +
    ` • *P/N:* \`${stats.partNumber}\`\n` +
    ` • *Exact Query:* \`${stats.searchQuery}\`\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📈 *Active Competition:* \`${stats.activeCount} seller(s)\`\n\n` +
    `💰 *Current Listed Prices:*\n` +
    `  • *Lowest:* $${stats.minUsd.toFixed(0)} | _AED ${Math.round(stats.minAed)}_\n` +
    `  • *Average:* $${stats.avgUsd.toFixed(0)} | _AED ${Math.round(stats.avgAed)}_\n` +
    `  • *Highest:* $${stats.maxUsd.toFixed(0)} | _AED ${Math.round(stats.maxAed)}_\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `<<<<<<<<<<<<<>>>>>>>>>>>>>>\n` +
    `🎯 *MAX BUY TARGET* \n` +
    `>>>> $${stats.targetBuyUsd.toFixed(0)} *|* AED ${Math.round(stats.targetBuyAed)} <<<<\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🔗 [View Live eBay Comps](${ebaySearchLink})`
  );
}

/**
 * Helper: Download photo from Telegram as Base64
 */
async function downloadTelegramPhotoAsBase64(botToken, fileId) {
  const getFileUrl = `https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`;
  const res = await fetch(getFileUrl);
  const data = await res.json();
  const filePath = data.result.file_path;

  const downloadUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
  const imgRes = await fetch(downloadUrl);
  const arrayBuffer = await imgRes.arrayBuffer();

  let binary = "";
  const bytes = new Uint8Array(arrayBuffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Helper: Send Telegram Message
 */
async function sendTelegramMessage(botToken, chatId, text) {
  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: "Markdown",
      disable_web_page_preview: true,
    }),
  });
}
