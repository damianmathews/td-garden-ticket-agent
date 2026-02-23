import { chromium } from "playwright";

let browserPromise = null;

function userAgent() {
  return "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
}

function toNumber(raw) {
  const v = Number(String(raw || "").replace(/,/g, ""));
  return Number.isFinite(v) && v >= 8 && v <= 10000 ? v : null;
}

function collect(pattern, text) {
  const values = [];
  for (const m of String(text || "").matchAll(pattern)) {
    const v = toNumber(m[1]);
    if (v !== null) values.push(v);
  }
  return values;
}

function parseJsonLdMinPrice(html) {
  const scripts = [...String(html || "").matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  if (!scripts.length) return null;

  const prices = [];
  const stack = [];
  for (const m of scripts) {
    try {
      stack.push(JSON.parse(m[1]));
    } catch {
      // ignore
    }
  }

  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    if (typeof node !== "object") continue;
    for (const k of ["lowPrice", "minPrice", "startingPrice", "priceFrom", "price"]) {
      const v = toNumber(node[k]);
      if (v !== null) prices.push(v);
    }
    for (const child of Object.values(node)) {
      if (child && typeof child === "object") stack.push(child);
    }
  }

  return prices.length ? Math.min(...prices) : null;
}

function extractStructuredMinPrice(text, platform) {
  const patterns = [
    /"lowPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /\\"lowPrice\\"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /"minPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /"lowestPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /"startingPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /"lowest_price"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /"priceFrom"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi,
    /"starting_at"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi,
    /"(?:min_price|minimum_price|cheapestPrice|bestPrice|ticketFromPrice)"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi
  ];

  const values = [];
  for (const pattern of patterns) values.push(...collect(pattern, text));

  // Loose fallback for non-JSON snippets.
  if (!values.length && platform !== "ticketmaster") {
    values.push(
      ...collect(/(?:from|starting at|as low as|tickets? at)\s*\$?\s*([0-9]{1,4}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/gi, text)
    );
  }

  return values.length ? Math.min(...values) : null;
}

function looksBlocked(status, html, text) {
  if (status === 401 || status === 403 || status === 429) return true;
  const sample = String(`${html || ""} ${text || ""}`).toLowerCase();
  return (
    sample.includes("response\":\"identify\"") ||
    sample.includes("your browsing activity has been paused") ||
    sample.includes("please enable js") ||
    sample.includes("captcha")
  );
}

async function getBrowser(headless) {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless,
      args: ["--disable-blink-features=AutomationControlled"]
    });
  }
  return browserPromise;
}

export async function scrapePriceWithBrowser(config, url, platform) {
  if (!config.enableBrowserScraper || !url) {
    return { minPrice: null, blocked: false, status: null, usedBrowser: false };
  }

  const browser = await getBrowser(config.browserScraperHeadless);
  const context = await browser.newContext({
    userAgent: userAgent(),
    locale: "en-US",
    timezoneId: config.timezone || "America/New_York",
    viewport: { width: 1440, height: 900 }
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });

  const page = await context.newPage();
  try {
    const resp = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(5000, Number(config.browserScraperTimeoutMs || 22000))
    });
    await page.waitForTimeout(1200);
    await page.evaluate(() => {
      window.scrollBy(0, Math.max(400, window.innerHeight * 0.75));
    });
    await page.waitForTimeout(400);

    const html = await page.content();
    const text = await page.evaluate(() => (document.body ? document.body.innerText : ""));
    const status = resp?.status() ?? null;
    const blocked = looksBlocked(status, html, text);

    const jsonLd = parseJsonLdMinPrice(html);
    const structured = extractStructuredMinPrice(`${html}\n${text}`, platform);
    const minPrice = [jsonLd, structured].filter((v) => typeof v === "number");

    return {
      minPrice: minPrice.length ? Math.min(...minPrice) : null,
      blocked,
      status,
      usedBrowser: true
    };
  } catch {
    return { minPrice: null, blocked: true, status: null, usedBrowser: true };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

export async function shutdownBrowser() {
  if (!browserPromise) return;
  try {
    const browser = await browserPromise;
    await browser.close();
  } catch {
    // ignore
  } finally {
    browserPromise = null;
  }
}
