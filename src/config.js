function num(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function list(name) {
  return (process.env[name] || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function mapNumber(name, fallbackMap) {
  const raw = process.env[name] || "";
  if (!raw) return { ...fallbackMap };

  const next = { ...fallbackMap };
  for (const part of raw.split(",")) {
    const [k, v] = part.split("=").map((x) => x?.trim());
    const parsed = Number(v);
    if (k && Number.isFinite(parsed) && parsed > 0) {
      next[k.toLowerCase()] = parsed;
    }
  }
  return next;
}

export function getConfig() {
  const defaultFees = {
    ticketmaster: 1.22,
    seatgeek: 1.25,
    stubhub: 1.28,
    tickpick: 1.0,
    vividseats: 1.25,
    custom: 1.2
  };

  return {
    port: num("PORT", 8787),
    timezone: process.env.TIMEZONE || "America/New_York",

    venueKeyword: process.env.VENUE_KEYWORD || "TD Garden",
    city: process.env.CITY || "Boston",
    countryCode: process.env.COUNTRY_CODE || "US",

    preStartMinutes: num("PRE_START_MINUTES", 5),
    postStartMinutes: num("POST_START_MINUTES", 30),
    lookaheadHours: num("LOOKAHEAD_HOURS", 168),
    runEveryMinutes: num("RUN_EVERY_MINUTES", 2),

    absoluteCheapThreshold: num("ABSOLUTE_CHEAP_THRESHOLD", 40),
    targetAllInPrice: num("TARGET_ALL_IN_PRICE", 85),
    dropPercentThreshold: num("DROP_PERCENT_THRESHOLD", 35),
    dropAbsoluteThreshold: num("DROP_ABSOLUTE_THRESHOLD", 20),
    alertCooldownMinutes: num("ALERT_COOLDOWN_MINUTES", 10),
    opportunityAlertScoreThreshold: num("OPPORTUNITY_ALERT_SCORE_THRESHOLD", 72),
    staleDataMinutes: num("STALE_DATA_MINUTES", 20),

    targetPlatforms: ["ticketmaster", "seatgeek", "stubhub", "tickpick", "vividseats"],
    feeMultipliers: mapNumber("FEE_MULTIPLIERS", defaultFees),

    ticketmasterApiKey: process.env.TICKETMASTER_API_KEY || "",
    seatgeekClientId: process.env.SEATGEEK_CLIENT_ID || "",

    stubhubFeedUrl: process.env.STUBHUB_FEED_URL || "",
    tickpickFeedUrl: process.env.TICKPICK_FEED_URL || "",
    customFeedUrls: list("CUSTOM_FEED_URLS"),

    alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || "",
    enableConsoleAlerts: bool("ENABLE_CONSOLE_ALERTS", true),
    enableWebSearchFallback: bool("ENABLE_WEB_SEARCH_FALLBACK", true),
    webSearchMaxEvents: num("WEB_SEARCH_MAX_EVENTS", 20),
    webSearchCacheMinutes: num("WEB_SEARCH_CACHE_MINUTES", 30),
    enableBrowserScraper: bool("ENABLE_BROWSER_SCRAPER", true),
    browserScraperTimeoutMs: num("BROWSER_SCRAPER_TIMEOUT_MS", 22000),
    browserScraperHeadless: bool("BROWSER_SCRAPER_HEADLESS", true),

    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || "",
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || "",
    twilioFromNumber: process.env.TWILIO_FROM_NUMBER || "",
    alertSmsTo: list("ALERT_SMS_TO"),

    defaultStrategyPreset: process.env.DEFAULT_STRATEGY_PRESET || "balanced"
  };
}
