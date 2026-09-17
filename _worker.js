/**
 * ==========================================
 * TOP-LEVEL CONFIGURATION & CONSTANTS
 * ==========================================
 */
const USD_TO_AED_RATE = 3.6725;

// Sourcing Buy Target Rules

// 10% Rule (For High-Value/Verified Part Numbers): 5% - 10% | 2% - 5% for sold comps
// Scrap/Weight Baseline (For Unknown/Untested Bulk): 1.50 USD - 3.00 USD per kilogram
// Estimated True Sold Price = Lowest Active Price x 0.40 (60% Illusion Discount)
// Maximum Sourcing Target = (Estimated True Sold Price - (Estimated Shipping + eBay Fees)

const TARGET_SINGLE_BUY_PERCENTAGE = 0.10; // 10% Rule for individual used items
const TARGET_LOT_BUY_PERCENTAGE = 0.05;    // 5% Rule for bulk lots/pallets

const EBAY_GLOBAL_ID = "EBAY_US";

// Pre-formatted 3-part Description Template
const DESCRIPTION_BOILERPLATE = 
`CONDITION:
Item is clean surplus pulled from a decommissioned manufacturing facility. Visually inspected with intact connectors.

TESTING & WARRANTY:
Untested on live bench. Backed by our standard 30-day hassle-free return policy.

SHIPPING & HANDLING:
Handling time: 3 business days via tracked international priority shipping. Sourced and dispatched from UAE.`;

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
 * Main Telegram Router (Handles Messages & Button Callbacks)
 */
async function handleTelegramUpdate(update, env) {
  // 1. Handle Inline Button Clicks ([ 📥 Save to Sheet ])
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, env);
    return;
  }

  const message = update.message;
  if (!message) return;

  const chatId = message.chat.id;
  const text = message.text ? message.text.trim() : "";

  // 2. Command: /start
  if (text.startsWith("/start")) {
    const welcome =
      `🏭 *eBay Scout Bot Master Blueprint Online*\n\n` +
      `*Mode 1: Single Item (10% Used Rule)*\n` +
      `• Snap a part photo or type a part number.\n\n` +
      `*Mode 2: Lot / Pallet Mode (5% Rule)*\n` +
      `• Send an *Album* (select 2–10 photos at once).\n` +
      `• Or send /lot $\rightarrow$ snap parts $\rightarrow$ send /done.\n` +
      `• Or snap *one wide-angle photo* of multiple boxes.\n\n` +
      `_Connected to Google Sheets Sourcing Catalog_`;
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, welcome);
    return;
  }

  // 3. Command: /lot (Start Pallet Mode)
  if (text === "/lot" || text.startsWith("/lot")) {
    await setSession(env, `lot_${chatId}`, []);
    const lotStartMsg =
      `📦 *LOT / PALLET MODE ACTIVATED*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `• Snap photos of parts in the lot one by one.\n` +
      `• Send /done when finished for the aggregate report.\n` +
      `• Send /cancel to discard this lot.`;
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, lotStartMsg);
    return;
  }

  // 4. Command: /cancel
  if (text === "/cancel") {
    await deleteSession(env, `lot_${chatId}`);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "❌ *Lot session discarded.* Back to Single Item mode.");
    return;
  }

  // 5. Command: /done
  if (text === "/done") {
    const session = await getSession(env, `lot_${chatId}`);
    if (!session || session.length === 0) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "⚠️ No items found in active lot. Send /lot to start.");
      return;
    }

    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "📊 _Tallying pallet items and calculating lot valuation..._");
    const lotReport = formatLotReportCard(session);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, lotReport);
    await deleteSession(env, `lot_${chatId}`);
    return;
  }

  // 6. Handle Photo Uploads
  if (message.photo && message.photo.length > 0) {
    const mediaGroupId = message.media_group_id;

    // ========================================================
    // 📸 ALBUM / MEDIA GROUP AUTO-DETECTION (SEND ALL AT ONCE)
    // ========================================================
    if (mediaGroupId) {
      const photo = message.photo[message.photo.length - 1];
      const imageBase64 = await downloadTelegramPhotoAsBase64(env.TELEGRAM_BOT_TOKEN, photo.file_id);

      const ocrResult = await extractPartsWithVision(env.OPENAI_API_KEY, imageBase64);
      if (ocrResult.success && ocrResult.parts.length > 0) {
        const statsList = [];
        for (const part of ocrResult.parts) {
          const searchQuery = formatEbayQuery(part.brand, part.partNumber);
          const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, part);
          if (stats.success) statsList.push(stats);
        }

        // Aggregate items into this media group's KV session
        const currentItems = (await getSession(env, `mg_${mediaGroupId}`)) || [];
        currentItems.push(...statsList);
        await setSession(env, `mg_${mediaGroupId}`, currentItems);
      }

      // Small delay to allow all concurrent photos in the album to finish processing
      await new Promise((resolve) => setTimeout(resolve, 3000));

      // Ensure only ONE consolidated report is sent for the entire album
      const alreadySent = await getSession(env, `mg_sent_${mediaGroupId}`);
      if (!alreadySent) {
        await setSession(env, `mg_sent_${mediaGroupId}`, true);
        const finalItems = (await getSession(env, `mg_${mediaGroupId}`)) || [];
        if (finalItems.length > 0) {
          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            `🎯 *Album Detected (${finalItems.length} parts found)*\n_Generating consolidated Pallet Valuation Report..._`
          );
          const report = formatLotReportCard(finalItems);
          await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, report);
        }
        await deleteSession(env, `mg_${mediaGroupId}`);
        await deleteSession(env, `mg_sent_${mediaGroupId}`);
      }
      return;
    }

    // ========================================================
    // 📷 SINGLE PHOTO / SEQUENTIAL / WIDE-ANGLE PROCESSING
    // ========================================================
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "🔍 _Reading label with Vision AI..._");

    const photo = message.photo[message.photo.length - 1];
    const imageBase64 = await downloadTelegramPhotoAsBase64(env.TELEGRAM_BOT_TOKEN, photo.file_id);

    const ocrResult = await extractPartsWithVision(env.OPENAI_API_KEY, imageBase64);
    if (!ocrResult.success || ocrResult.parts.length === 0) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `⚠️ ${ocrResult.error || "Could not detect clear part labels."}`);
      return;
    }

    const detectedParts = ocrResult.parts;
    const lotSession = await getSession(env, `lot_${chatId}`);

    // A. Active /lot session
    if (lotSession !== null) {
      let updatedSession = [...lotSession];
      for (const part of detectedParts) {
        const searchQuery = formatEbayQuery(part.brand, part.partNumber);
        const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, part);
        if (stats.success) {
          updatedSession.push(stats);
          await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            chatId,
            `✅ *Added [Item #${updatedSession.length}]:* \`${part.brand ? part.brand + ' ' : ''}${part.partNumber}\`\n` +
            `  • Used Comps: ${stats.usedCount} | Lowest Used: $${stats.minUsd.toFixed(0)} (AED ${Math.round(stats.minAed)})`
          );
        }
      }
      await setSession(env, `lot_${chatId}`, updatedSession);
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `📦 *Pallet Total:* ${updatedSession.length} item(s) scanned. Snap next part or send /done.`);
      return;
    }

    // B. Wide-Angle Multi-Part Detection
    if (detectedParts.length > 1) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `🎯 *Multi-Part Photo Detected (${detectedParts.length} parts)*\n_Querying market prices in parallel..._`);
      const lotItems = [];
      for (const part of detectedParts) {
        const searchQuery = formatEbayQuery(part.brand, part.partNumber);
        const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, part);
        if (stats.success) lotItems.push(stats);
      }
      const report = formatLotReportCard(lotItems);
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, report);
      return;
    }

    // C. Default: Single Item Scan
    const singlePart = detectedParts[0];
    const searchQuery = formatEbayQuery(singlePart.brand, singlePart.partNumber);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Found: \`${singlePart.brand ? singlePart.brand + ' ' : ''}${singlePart.partNumber}\`\nSearching eBay for: \`${searchQuery}\`...`);

    const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, singlePart);
    
    // Save to cache for Google Sheet 1-click export
    await setSession(env, `last_scan_${chatId}`, stats);

    await sendTelegramCardWithButtons(env.TELEGRAM_BOT_TOKEN, chatId, formatSingleResultCard(stats), stats.searchQuery);
    return;
  }

  // 7. Handle Text Query
  if (text) {
    const partNumber = text;
    const searchQuery = `"${partNumber}"`;
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `🔍 Searching eBay for: \`${searchQuery}\`...`);

    const stats = await queryEbayBrowse(env.EBAY_CLIENT_ID, env.EBAY_CLIENT_SECRET, searchQuery, {
      brand: "",
      partNumber: partNumber,
      series: "",
      country: "",
    });

    await setSession(env, `last_scan_${chatId}`, stats);
    await sendTelegramCardWithButtons(env.TELEGRAM_BOT_TOKEN, chatId, formatSingleResultCard(stats), searchQuery);
  }
}

/**
 * Handle "Save to Sheet" Button Click
 */
async function handleCallbackQuery(callback, env) {
  const chatId = callback.message.chat.id;
  const messageId = callback.message.message_id;
  const data = callback.data;

  if (data === "save_to_sheet") {
    const lastScan = await getSession(env, `last_scan_${chatId}`);
    if (!lastScan) {
      await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callback.id, "⚠️ Scan expired. Please re-scan item.", true);
      return;
    }

    if (!env.GOOGLE_SHEET_WEBHOOK_URL) {
      await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callback.id, "⚠️ Google Sheet Webhook URL not set in Cloudflare secrets.", true);
      return;
    }

    // Build SEO Title (<=80 chars)
    const suggestedTitle = buildSeoTitle(lastScan.brand, lastScan.series, lastScan.partNumber);

    // Payload matching Columns A through K
    const payload = {
      brand: lastScan.brand || "N/A",
      mpn: lastScan.partNumber,
      series: lastScan.series || "N/A",
      country: lastScan.country || "N/A",
      description: DESCRIPTION_BOILERPLATE,
      condition: "Used",
      suggestedTitle: suggestedTitle,
      buyTargetUsd: `$${lastScan.targetBuyUsd.toFixed(2)}`,
      suggestedListUsd: `$${lastScan.suggestedListUsd.toFixed(2)}`,
      status: "Draft / Unlisted",
    };

    try {
      const sheetRes = await fetch(env.GOOGLE_SHEET_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "follow",
      });

      if (sheetRes.ok) {
        await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callback.id, "✅ Saved to Sharjah Sourcing Catalog!");
        // Update button to confirmed state
        await updateTelegramKeyboard(env.TELEGRAM_BOT_TOKEN, chatId, messageId, lastScan.searchQuery, true);
      } else {
        await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callback.id, "❌ Error writing to Google Sheet.", true);
      }
    } catch (e) {
      await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callback.id, `❌ Error: ${e.message}`, true);
    }
  }
}

/**
 * Format eBay search query
 */
function formatEbayQuery(brand, partNumber) {
  const cleanPart = partNumber.replace(/"/g, "").trim();
  const cleanBrand = brand && brand !== "UNKNOWN" && brand.toLowerCase() !== "n/a" ? brand.trim() : "";
  return cleanBrand ? `${cleanBrand} "${cleanPart}"` : `"${cleanPart}"`;
}

/**
 * Build <= 80 Character SEO eBay Title
 */
function buildSeoTitle(brand, series, partNumber) {
  const b = brand && brand !== "UNKNOWN" ? brand.trim() : "";
  const s = series && series !== "N/A" ? series.trim() : "";
  const p = partNumber.trim();
  
  let title = `${b} ${s} ${p} Surplus Tested Clean Pull Fast Ship`.replace(/\s+/g, " ").trim();
  if (title.length > 80) {
    title = `${b} ${p} Working Surplus Pull`.replace(/\s+/g, " ").trim();
  }
  return title.slice(0, 80);
}

/**
 * Condition Normalization Helper
 */
function normalizeCondition(item) {
  const condId = String(item.conditionId || "");
  const condText = (item.condition || "").toLowerCase();

  if (condId === "7000" || condText.includes("parts") || condText.includes("not working") || condText.includes("as is")) {
    return "FOR_PARTS";
  }
  if (["1000", "1500", "1750"].includes(condId) || condText.includes("new") || condText.includes("open box")) {
    return "NEW";
  }
  return "USED";
}

/**
 * Vision AI Extraction (Extracts Brand | MPN | Series | Country)
 */
async function extractPartsWithVision(apiKey, base64Image) {
  const prompt =
    "You are an industrial automation expert. Analyze this equipment photo. " +
    "Look for all readable equipment labels or nameplates. " +
    "For EACH part detected, output a line in this exact format: " +
    "BRAND | MPN | SERIES_OR_TYPE | COUNTRY_OF_ORIGIN\n" +
    "Rules:\n" +
    "- If series or country is not visible, write N/A.\n" +
    "- If brand is unknown, write UNKNOWN.\n" +
    "- If multiple parts are visible, output each on a new line.\n" +
    "- If no industrial parts are identifiable, output: UNKNOWN";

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
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Image}` } },
          ],
        },
      ],
      max_tokens: 150,
    }),
  });

  const data = await response.json();
  const raw = data.choices?.[0]?.message?.content?.trim() || "";

  if (raw === "UNKNOWN" || !raw.includes("|")) {
    return { success: false, error: "Could not identify clear part labels." };
  }

  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l.includes("|"));
  const parts = lines.map((line) => {
    const partsArr = line.split("|").map((s) => s.trim());
    return {
      brand: partsArr[0] === "UNKNOWN" ? "" : partsArr[0],
      partNumber: partsArr[1] || "",
      series: partsArr[2] || "N/A",
      country: partsArr[3] || "N/A",
    };
  });

  return { success: true, parts };
}

/**
 * Query eBay Browse API & Apply Condition Filtering
 */
async function queryEbayBrowse(clientId, clientSecret, searchQuery, meta) {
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
    return { success: false, error: "eBay Authentication failed." };
  }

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
      brand: meta.brand,
      partNumber: meta.partNumber,
      series: meta.series,
      country: meta.country,
      searchQuery,
      usedCount: 0,
      newCount: 0,
      forPartsCount: 0,
      minUsd: 0,
      avgUsd: 0,
      maxUsd: 0,
      minAed: 0,
      avgAed: 0,
      maxAed: 0,
      targetBuyUsd: 0,
      targetBuyAed: 0,
      suggestedListUsd: 0,
      suggestedListAed: 0,
    };
  }

  // Segment Comps
  const forPartsItems = items.filter((i) => normalizeCondition(i) === "FOR_PARTS");
  const usedItems = items.filter((i) => normalizeCondition(i) === "USED" && i.price && i.price.currency === "USD");
  const newItems = items.filter((i) => normalizeCondition(i) === "NEW" && i.price && i.price.currency === "USD");

  const usedPrices = usedItems.map((i) => parseFloat(i.price.value)).filter((p) => p > 0);
  const newPrices = newItems.map((i) => parseFloat(i.price.value)).filter((p) => p > 0);

  let minUsd = 0, avgUsd = 0, maxUsd = 0;
  let targetBuyUsd = 0;
  let isFallbackFromNew = false;

  if (usedPrices.length > 0) {
    minUsd = Math.min(...usedPrices);
    maxUsd = Math.max(...usedPrices);
    avgUsd = usedPrices.reduce((a, b) => a + b, 0) / usedPrices.length;
    targetBuyUsd = minUsd * TARGET_SINGLE_BUY_PERCENTAGE;
  } else if (newPrices.length > 0) {
    // 50% Used Fallback Adjustment
    isFallbackFromNew = true;
    minUsd = Math.min(...newPrices) * 0.50;
    maxUsd = Math.max(...newPrices) * 0.50;
    avgUsd = (newPrices.reduce((a, b) => a + b, 0) / newPrices.length) * 0.50;
    targetBuyUsd = minUsd * TARGET_SINGLE_BUY_PERCENTAGE;
  }

  const targetBuyAed = targetBuyUsd * USD_TO_AED_RATE;
  const suggestedListUsd = Math.max(1, Math.round(minUsd * 0.90)); // Undercut lowest comp by 10%
  const suggestedListAed = suggestedListUsd * USD_TO_AED_RATE;

  return {
    success: true,
    brand: meta.brand,
    partNumber: meta.partNumber,
    series: meta.series,
    country: meta.country,
    searchQuery,
    usedCount: usedPrices.length,
    newCount: newPrices.length,
    forPartsCount: forPartsItems.length,
    isFallbackFromNew,
    minUsd,
    avgUsd,
    maxUsd,
    minAed: minUsd * USD_TO_AED_RATE,
    avgAed: avgUsd * USD_TO_AED_RATE,
    maxAed: maxUsd * USD_TO_AED_RATE,
    targetBuyUsd,
    targetBuyAed,
    suggestedListUsd,
    suggestedListAed,
  };
}

/**
 * Format Single Item Result Card
 */
function formatSingleResultCard(stats) {
  if (!stats.success) {
    return `⚠️ *eBay API Error:* ${stats.error}`;
  }

  const ebaySearchLink = `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(stats.searchQuery)}`;

  if (stats.usedCount === 0 && stats.newCount === 0) {
    return (
      `❌ *NO ACTIVE MARKET COMPS*\n\n` +
      ` • *P/N:* \`${stats.partNumber}\`\n` +
      ` • *Search:* \`${stats.searchQuery}\`\n` +
      `⚠️ Zero current sellers on eBay for this exact query.\n\n` +
      `🔗 [Search eBay Manually](${ebaySearchLink})`
    );
  }

  let splitLine = `📊 *Market Split:* ${stats.usedCount} Used | ${stats.newCount} New`;
  if (stats.forPartsCount > 0) {
    splitLine += ` _(Excludes ${stats.forPartsCount} "For Parts")_`;
  }

  const compTitle = stats.isFallbackFromNew ? `💰 *Used Comps (Est. from New):*` : `💰 *Used Market Listed Prices:*`;

  return (
    `🟢 *MARKET DATA FOUND*\n\n` +
    ` • *Mfr.:* ${stats.brand || "N/A"}\n` +
    ` • *P/N:* \`${stats.partNumber}\`\n` +
    ` • *Exact Query:* \`${stats.searchQuery}\`\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `${splitLine}\n\n` +
    `${compTitle}\n` +
    `  • *Lowest:* $${stats.minUsd.toFixed(0)} | _AED ${Math.round(stats.minAed)}_\n` +
    `  • *Average:* $${stats.avgUsd.toFixed(0)} | _AED ${Math.round(stats.avgAed)}_\n` +
    `  • *Highest:* $${stats.maxUsd.toFixed(0)} | _AED ${Math.round(stats.maxAed)}_\n\n` +
    `<<<<<<<<<<<<<<<<<<>>>>>>>>>>>>>>>>>>>\n` +
    `RECOMMENDED MAX BUY TARGET (USED)\n` +
    `💳 *$${stats.targetBuyUsd.toFixed(1)} | AED ${Math.round(stats.targetBuyAed)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `ℹ️ Suggested Listing Price: *$${stats.suggestedListUsd}*\n\n`
  );
}

/**
 * Format Pallet / Lot Assessment Card (5% Rule)
 */
function formatLotReportCard(items) {
  const validItems = items.filter((i) => (i.usedCount > 0 || i.newCount > 0)).sort((a, b) => b.minUsd - a.minUsd);
  const zeroCompItems = items.filter((i) => i.usedCount === 0 && i.newCount === 0);

  const totalLowestCompsUsd = validItems.reduce((acc, curr) => acc + curr.minUsd, 0);
  const totalAvgCompsUsd = validItems.reduce((acc, curr) => acc + curr.avgUsd, 0);

  const lotMaxBuyUsd = totalLowestCompsUsd * TARGET_LOT_BUY_PERCENTAGE;
  const lotMaxBuyAed = lotMaxBuyUsd * USD_TO_AED_RATE;

  let anchorsText = "";
  if (validItems.length > 0) {
    const anchors = validItems.slice(0, 2);
    anchorsText = anchors
      .map(
        (a, idx) =>
          ` ${idx + 1}. *${a.brand ? a.brand + ' ' : ''}${a.partNumber}* ── Lowest: $${a.minUsd.toFixed(0)} (AED ${Math.round(a.minAed)})`
      )
      .join("\n");
  } else {
    anchorsText = " None with active comps";
  }

  const itemizedList = validItems
    .map((item) => ` • \`${item.partNumber}\` ── $${item.minUsd.toFixed(0)}`)
    .join("\n");

  return (
    `📦 ━━━━━━━━━━━━━━━━━━━━━━━━━ 📦\n` +
    `    *PALLET / LOT VALUATION REPORT*\n` +
    `📦 ━━━━━━━━━━━━━━━━━━━━━━━━━ 📦\n\n` +
    `MAX LOT BUY TARGET (5% RULE)\n` +
    `💳 *$${lotMaxBuyUsd.toFixed(0)} | AED ${Math.round(lotMaxBuyAed)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📊 *Lot Overview (${items.length} Total Items Scanned):*\n` +
    ` • *Aggregate Retail Floor:* $${totalLowestCompsUsd.toFixed(0)} (AED ${Math.round(totalLowestCompsUsd * USD_TO_AED_RATE)})\n` +
    ` • *Aggregate Market Avg:* $${totalAvgCompsUsd.toFixed(0)} (AED ${Math.round(totalAvgCompsUsd * USD_TO_AED_RATE)})\n` +
    ` • *Items with Active Comps:* ${validItems.length}\n` +
    ` • *No-Comp Items (Valued at $0):* ${zeroCompItems.length}\n\n` +
    `⭐ *Top Anchor Items (Value Drivers):*\n` +
    `${anchorsText}\n\n` +
    `📋 *Itemized Lowest Comps:*\n` +
    `${itemizedList || " No verified comps"}\n\n` +
    `💡 *Negotiation Strategy:*\n` +
    `• Start offer at *AED ${Math.round(lotMaxBuyAed * 0.7)}*.\n` +
    `• Hard walk-away ceiling is *AED ${Math.round(lotMaxBuyAed)}*.`
  );
}

/**
 * Telegram Message with Inline Buttons ([ Save to Sheet ] & [ Live Comps ])
 */
async function sendTelegramCardWithButtons(botToken, chatId, text, searchQuery) {
  const ebaySearchLink = `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(searchQuery)}`;
  const inlineKeyboard = {
    inline_keyboard: [
      [{ text: "📥 Save to Sheet", callback_data: "save_to_sheet" }],
      [{ text: "🔗 View Live eBay Comps", url: ebaySearchLink }],
    ],
  };

  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: "Markdown",
      disable_web_page_preview: true,
      reply_markup: inlineKeyboard,
    }),
  });
}

/**
 * Update Telegram Keyboard Button state after save
 */
async function updateTelegramKeyboard(botToken, chatId, messageId, searchQuery, isSaved) {
  const ebaySearchLink = `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(searchQuery)}`;
  const inlineKeyboard = {
    inline_keyboard: [
      [{ text: isSaved ? "✅ Saved to Sheet" : "📥 Save to Sheet", callback_data: "noop" }],
      [{ text: "🔗 View Live eBay Comps", url: ebaySearchLink }],
    ],
  };

  await fetch(`https://api.telegram.org/bot${botToken}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      reply_markup: inlineKeyboard,
    }),
  });
}

/**
 * Answer Telegram Toast Notifications
 */
async function answerCallbackQuery(botToken, callbackQueryId, text, showAlert = false) {
  await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text: text,
      show_alert: showAlert,
    }),
  });
}

/**
 * Storage Helpers (Uses Cloudflare KV if bound, fallback in-memory)
 */
const _IN_MEMORY_SESSION = new Map();

async function getSession(env, key) {
  if (env.LOT_STORE) {
    const raw = await env.LOT_STORE.get(key);
    return raw ? JSON.parse(raw) : null;
  }
  return _IN_MEMORY_SESSION.get(key) || null;
}

async function setSession(env, key, value) {
  if (env.LOT_STORE) {
    await env.LOT_STORE.put(key, JSON.stringify(value), { expirationTtl: 86400 });
  } else {
    _IN_MEMORY_SESSION.set(key, value);
  }
}

async function deleteSession(env, key) {
  if (env.LOT_STORE) {
    await env.LOT_STORE.delete(key);
  } else {
    _IN_MEMORY_SESSION.delete(key);
  }
}

/**
 * Download photo from Telegram as Base64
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
 * Plain Telegram Message Sender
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