import { scrapePriceWithBrowser } from "./browser-scraper.js";

function toIso(d) {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

const detailCache = new Map();
const DETAIL_CACHE_TTL_MS = 20 * 60 * 1000;
const pagePriceCache = new Map();
const PAGE_CACHE_TTL_MS = 20 * 60 * 1000;
const webSearchCache = new Map();
const SEARCH_PLATFORMS = ["ticketmaster", "seatgeek", "stubhub", "tickpick", "vividseats"];
const PLATFORM_DOMAINS = {
  ticketmaster: "ticketmaster.com",
  seatgeek: "seatgeek.com",
  stubhub: "stubhub.com",
  tickpick: "tickpick.com",
  vividseats: "vividseats.com"
};
const STOP_WORDS = new Set([
  "the",
  "and",
  "with",
  "for",
  "vs",
  "at",
  "tour",
  "tickets",
  "ticket",
  "live",
  "world",
  "special",
  "guest",
  "garden",
  "boston"
]);

function slug(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

function normalizeFeedItem(item, defaultPlatform = "custom") {
  const platform = String(item?.platform || defaultPlatform).toLowerCase();
  const title = String(item?.title || "").trim();
  const startsAtIso = item?.startsAtIso ? String(item.startsAtIso) : "";
  if (!title || !startsAtIso) return null;

  const eventId = String(item?.eventId || `${slug(title)}-${startsAtIso}`);
  const url = String(item?.url || "").trim();
  const parsedPrice = Number(item?.minPrice);
  const minPrice = Number.isFinite(parsedPrice) ? parsedPrice : null;

  return {
    platform,
    eventId,
    title,
    startsAtIso,
    url,
    minPrice,
    currency: String(item?.currency || "USD"),
    venue: String(item?.venue || "TD Garden"),
    feesIncluded: Boolean(item?.feesIncluded),
    listingCount: Number.isFinite(Number(item?.listingCount)) ? Number(item.listingCount) : null
  };
}

function normalizeTitle(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isLikelyNoiseTitle(title) {
  const t = normalizeTitle(title);
  return (
    /\b(suite deposit|deposit|all access|pass|parking|vip|hospitality|travel package|premium seating|club access)\b/.test(t) ||
    /\b(insurance|ticket protection|upgrade)\b/.test(t)
  );
}

function isLikelyPrimaryUrl(url) {
  return /ticketmaster\.com\/.*\/event\//i.test(String(url || ""));
}

function platformFromUrl(url) {
  const u = String(url || "").toLowerCase();
  if (u.includes("ticketmaster.com")) return "ticketmaster";
  if (u.includes("seatgeek.com")) return "seatgeek";
  if (u.includes("stubhub.com")) return "stubhub";
  if (u.includes("tickpick.com")) return "tickpick";
  if (u.includes("vividseats.com")) return "vividseats";
  return null;
}

function stripTags(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPriceFromText(text) {
  const value = String(text || "");
  const all = [
    ...value.matchAll(/\$([0-9]{1,4}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/g),
    ...value.matchAll(/(?:from|starting at|as low as|tickets? at)\s*\$?\s*([0-9]{1,4}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/gi)
  ]
    .map((m) => Number(String(m[1] || "").replace(/,/g, "")))
    .filter((n) => Number.isFinite(n) && n >= 8 && n <= 5000);
  if (!all.length) return null;
  return Math.min(...all);
}

function normalizeDuckHref(href) {
  const value = String(href || "").trim().replace(/&amp;/g, "&");
  if (!value) return "";
  try {
    if (
      value.startsWith("//duckduckgo.com/l/?") ||
      value.startsWith("https://duckduckgo.com/l/?") ||
      value.startsWith("http://duckduckgo.com/l/?")
    ) {
      const u = new URL(value.startsWith("//") ? `https:${value}` : value);
      const uddg = u.searchParams.get("uddg");
      return uddg ? decodeURIComponent(uddg) : "";
    }
    if (value.startsWith("/l/?")) {
      const u = new URL(`https://duckduckgo.com${value}`);
      const uddg = u.searchParams.get("uddg");
      return uddg ? decodeURIComponent(uddg) : "";
    }
    if (value.startsWith("http://") || value.startsWith("https://")) return value;
    if (value.startsWith("//")) return `https:${value}`;
  } catch {
    return "";
  }
  return "";
}

async function fetchDuckDuckGoHtml(query) {
  const url = new URL("https://duckduckgo.com/html/");
  url.searchParams.set("q", query);
  const res = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    }
  });
  if (!res.ok) return "";
  return await res.text();
}

async function fetchDuckDuckGoViaJina(query) {
  const url = `https://r.jina.ai/http://duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: userAgentHeaders() });
  if (!res.ok) return "";
  return await res.text();
}

function parseDuckResults(html) {
  const titles = [...String(html || "").matchAll(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
  const snippets = [...String(html || "").matchAll(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)];

  const results = [];
  for (let i = 0; i < Math.min(titles.length, 24); i += 1) {
    const href = normalizeDuckHref(titles[i][1]);
    if (!href) continue;
    const title = stripTags(titles[i][2]);
    const snippet = stripTags(snippets[i]?.[1] || "");
    results.push({
      href,
      title,
      snippet,
      snippetPrice: extractPriceFromText(snippet)
    });
  }
  return results.slice(0, 20);
}

function userAgentHeaders() {
  return {
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
  };
}

function parseJinaDuckResults(markdown) {
  const value = String(markdown || "");
  const results = [];
  const regex = /\[([^\]]+)\]\((https?:\/\/duckduckgo\.com\/l\/\?uddg=[^)]+)\)/gi;
  let match;
  while ((match = regex.exec(value)) !== null) {
    const href = normalizeDuckHref(match[2]);
    if (!href) continue;
    const title = stripTags(match[1]);
    if (!title || /duckduckgo/i.test(title)) continue;
    const window = value.slice(regex.lastIndex, regex.lastIndex + 380);
    const snippet = stripTags(window);
    results.push({
      href,
      title,
      snippet,
      snippetPrice: extractPriceFromText(snippet)
    });
    if (results.length >= 20) break;
  }
  return results;
}

function eventTokens(title) {
  return normalizeTitle(title)
    .split(" ")
    .filter((part) => part.length > 2 && !STOP_WORDS.has(part))
    .slice(0, 10);
}

function eventDatePieces(startsAtIso) {
  const d = new Date(startsAtIso);
  const monthDay = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric"
  }).format(d);
  const year = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric"
  }).format(d);
  return { monthDay, year };
}

function buildPlatformSearchUrl(event, platform) {
  const domain = PLATFORM_DOMAINS[platform] || "";
  const { monthDay, year } = eventDatePieces(event.startsAtIso);
  const query = `${event.title} TD Garden ${monthDay} ${year} tickets ${domain ? `site:${domain}` : ""}`.trim();
  return `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
}

function platformPathBonus(platform, href) {
  const url = String(href || "").toLowerCase();
  if (platform === "ticketmaster") return /\/event\//.test(url) ? 4 : 1;
  if (platform === "stubhub") return /\/event\//.test(url) ? 4 : 1;
  if (platform === "tickpick") return /\/buy-/.test(url) ? 4 : 1;
  if (platform === "vividseats") return /\/production\//.test(url) ? 4 : 1;
  if (platform === "seatgeek") return /\/tickets/.test(url) ? 3 : 1;
  return 0;
}

function candidateScore(event, candidate, platform) {
  const hayRaw = `${candidate.title} ${candidate.snippet} ${candidate.href}`;
  const haystack = normalizeTitle(hayRaw);
  const tokens = eventTokens(event.title);
  let tokenHits = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) tokenHits += 1;
  }

  const eventYear = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric"
  }).format(new Date(event.startsAtIso));
  const yearMentions = [...String(hayRaw).matchAll(/\b(20[0-9]{2})\b/g)].map((m) => m[1]);
  const hasEventYear = yearMentions.includes(eventYear);
  const hasDifferentYear = yearMentions.length > 0 && !hasEventYear;

  const coverageScore = tokens.length ? (tokenHits / tokens.length) * 8 : 0;
  const venueBoost = /td\s*garden/i.test(candidate.title) || /td\s*garden/i.test(candidate.snippet) ? 2 : 0;
  const snippetBoost = typeof candidate.snippetPrice === "number" ? 1.5 : 0;
  const dateBoost = hasEventYear ? 2 : hasDifferentYear ? -3 : 0;
  const pathBoost = platformPathBonus(platform, candidate.href);
  return coverageScore + venueBoost + snippetBoost + pathBoost + dateBoost;
}

function eventYear(iso) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric"
  }).format(new Date(iso));
}

function candidateYears(candidate) {
  return [...String(`${candidate?.title || ""} ${candidate?.snippet || ""} ${candidate?.href || ""}`).matchAll(/\b(20[0-9]{2})\b/g)]
    .map((m) => m[1]);
}

async function searchCandidatesForQuery(query) {
  let html = await fetchDuckDuckGoHtml(query);
  let parsed = html ? parseDuckResults(html) : [];
  if (!parsed.length) {
    html = await fetchDuckDuckGoViaJina(query);
    parsed = parseJinaDuckResults(html);
  }
  if (!parsed.length) return [];

  return parsed
    .map((item) => ({
      ...item,
      platform: platformFromUrl(item.href)
    }))
    .filter((item) => item.platform !== null);
}

async function searchCandidatesForEvent(config, event) {
  const cacheMinutes = Number(config.webSearchCacheMinutes || 30);
  const cacheTtl = Math.max(5, cacheMinutes) * 60_000;
  const cacheKey = `search|${normalizeTitle(event.title)}|${String(event.startsAtIso).slice(0, 10)}`;
  const cached = webSearchCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.cachedAtMs < cacheTtl) {
    return cached.value;
  }

  const { monthDay, year } = eventDatePieces(event.startsAtIso);
  const baseQuery = `${event.title} TD Garden ${monthDay} ${year} tickets`;
  const found = [];
  const seenHref = new Set();

  const addResults = (items) => {
    for (const item of items) {
      if (!item?.href || seenHref.has(item.href)) continue;
      seenHref.add(item.href);
      found.push(item);
    }
  };

  try {
    addResults(await searchCandidatesForQuery(baseQuery));
    for (const platform of SEARCH_PLATFORMS) {
      if (found.some((item) => item.platform === platform)) continue;
      const domain = PLATFORM_DOMAINS[platform];
      if (!domain) continue;
      const query = `${event.title} TD Garden ${monthDay} ${year} tickets site:${domain}`;
      addResults(await searchCandidatesForQuery(query));
    }
  } catch {
    const empty = [];
    webSearchCache.set(cacheKey, { cachedAtMs: now, value: empty });
    return empty;
  }

  webSearchCache.set(cacheKey, { cachedAtMs: now, value: found });
  return found;
}

function pickCandidateForPlatform(candidates, platform, event) {
  const hits = candidates.filter((candidate) => candidate.platform === platform);
  if (!hits.length) return null;

  if (platform === "ticketmaster") {
    const year = eventYear(event.startsAtIso);
    const withEventYear = hits.filter((candidate) => candidateYears(candidate).includes(year));
    const withAnyYear = hits.filter((candidate) => candidateYears(candidate).length > 0);
    if (!withEventYear.length && withAnyYear.length) {
      return null;
    }
    const pool = withEventYear.length ? withEventYear : hits;
    const eventPages = pool.filter((candidate) => /\/event\//i.test(candidate.href));
    if (eventPages.length) {
      return eventPages
        .map((candidate) => ({
          candidate,
          score: candidateScore(event, candidate, platform)
        }))
        .sort((a, b) => b.score - a.score)[0]?.candidate || null;
    }
    return pool
      .map((candidate) => ({
        candidate,
        score: candidateScore(event, candidate, platform)
      }))
      .sort((a, b) => b.score - a.score)[0]?.candidate || null;
  }

  return hits
    .map((candidate) => ({
      candidate,
      score: candidateScore(event, candidate, platform)
    }))
    .sort((a, b) => b.score - a.score)[0]?.candidate || null;
}

function collectNumericCandidates(text, regex) {
  const values = [];
  for (const match of String(text || "").matchAll(regex)) {
    const value = Number(String(match[1] || "").replace(/,/g, ""));
    if (Number.isFinite(value) && value >= 8 && value <= 10000) {
      values.push(value);
    }
  }
  return values;
}

function extractJsonLdMinPrice(html) {
  const scripts = [...String(html || "").matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
  if (!scripts.length) return null;

  const prices = [];
  const queue = [];
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script[1]);
      queue.push(parsed);
    } catch {
      // ignore invalid JSON blobs
    }
  }

  while (queue.length) {
    const node = queue.shift();
    if (!node) continue;
    if (Array.isArray(node)) {
      for (const child of node) queue.push(child);
      continue;
    }
    if (typeof node !== "object") continue;
    for (const key of ["lowPrice", "minPrice", "price", "priceFrom", "startingPrice"]) {
      const raw = node[key];
      const value = Number(String(raw || "").replace(/,/g, ""));
      if (Number.isFinite(value) && value >= 8 && value <= 10000) {
        prices.push(value);
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") queue.push(value);
    }
  }

  return prices.length ? Math.min(...prices) : null;
}

function extractStructuredMinPrice(text, platform) {
  const patterns = [];
  patterns.push(/"lowPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi);
  patterns.push(/\\"lowPrice\\"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi);

  if (platform === "stubhub" || platform === "vividseats") {
    patterns.push(/"minPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi);
    patterns.push(/"lowestPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi);
    patterns.push(/"priceFrom"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi);
  }
  if (platform === "tickpick" || platform === "seatgeek") {
    patterns.push(/"startingPrice"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi);
    patterns.push(/"lowest_price"\s*:\s*([0-9]+(?:\.[0-9]+)?)/gi);
    patterns.push(/"starting_at"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi);
  }
  if (platform === "ticketmaster") {
    patterns.push(/"lowPrice"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi);
  }
  patterns.push(/"(?:min_price|minimum_price|cheapestPrice|bestPrice|ticketFromPrice)"\s*:\s*"?\$?([0-9]+(?:\.[0-9]+)?)"?/gi);

  const candidates = [];
  for (const pattern of patterns) {
    candidates.push(...collectNumericCandidates(text, pattern));
  }
  if (!candidates.length) return null;
  return Math.min(...candidates);
}

async function scrapePagePrice(config, url, platform) {
  if (!url) return null;
  const now = Date.now();
  const cached = pagePriceCache.get(url);
  if (cached && now - cached.cachedAtMs < PAGE_CACHE_TTL_MS) {
    return cached.value;
  }

  const parsePriceSet = (text) => {
    const jsonLd = extractJsonLdMinPrice(text);
    const structured = extractStructuredMinPrice(text, platform);
    const explicit = [jsonLd, structured].filter((v) => typeof v === "number");
    if (explicit.length) return Math.min(...explicit);
    const loose = extractPriceFromText(text.slice(0, 320_000));
    const candidates = [loose].filter((v) => typeof v === "number");
    return candidates.length ? Math.min(...candidates) : null;
  };

  try {
    const res = await fetch(url, { headers: userAgentHeaders() });
    let minPrice = null;
    if (res.ok) {
      const text = await res.text();
      minPrice = parsePriceSet(text);
    }
    if (minPrice === null) {
      const fallbackUrl = `https://r.jina.ai/http://${String(url).replace(/^https?:\/\//i, "")}`;
      const fallbackRes = await fetch(fallbackUrl, { headers: userAgentHeaders() });
      if (fallbackRes.ok) {
        const fallbackText = await fallbackRes.text();
        minPrice = parsePriceSet(fallbackText);
      }
    }
    if (minPrice === null) {
      const browserOut = await scrapePriceWithBrowser(config, url, platform);
      if (typeof browserOut.minPrice === "number") {
        minPrice = browserOut.minPrice;
      }
    }
    pagePriceCache.set(url, { cachedAtMs: now, value: minPrice });
    return minPrice;
  } catch {
    pagePriceCache.set(url, { cachedAtMs: now, value: null });
    return null;
  }
}

async function webSearchPriceFallback(config, event, platform) {
  const candidates = await searchCandidatesForEvent(config, event);
  const candidate = pickCandidateForPlatform(candidates, platform, event);
  if (!candidate) {
    return { platform, minPrice: null, url: buildPlatformSearchUrl(event, platform) };
  }

  if (platform === "ticketmaster" && !/\/event\//i.test(candidate.href)) {
    return { platform, minPrice: null, url: candidate.href };
  }

  const candidateUrl = String(candidate.href || "");
  let minPrice = candidate.snippetPrice;
  if (minPrice === null) {
    const snippetPrices = candidates
      .filter((item) => item.platform === platform && typeof item.snippetPrice === "number")
      .map((item) => item.snippetPrice);
    if (snippetPrices.length) {
      minPrice = Math.min(...snippetPrices);
    }
  }
  if (minPrice === null) {
    minPrice = await scrapePagePrice(config, candidateUrl, platform);
  }

  return { platform, minPrice, url: candidateUrl };
}

function qualityScore(event) {
  return (
    (isLikelyPrimaryUrl(event.url) ? 6 : event.url ? 3 : 0) +
    (typeof event.minPrice === "number" ? 5 : 0) +
    (event.listingCount ? 2 : 0) +
    Math.min(String(event.title || "").length, 70) / 70
  );
}

async function queryTicketmaster(config, windowStart, windowEnd, withCity) {
  const url = new URL("https://app.ticketmaster.com/discovery/v2/events.json");
  url.searchParams.set("apikey", config.ticketmasterApiKey);
  url.searchParams.set("keyword", config.venueKeyword);
  if (withCity) {
    url.searchParams.set("city", config.city);
  }
  url.searchParams.set("countryCode", config.countryCode);
  url.searchParams.set("startDateTime", toIso(windowStart));
  url.searchParams.set("endDateTime", toIso(windowEnd));
  url.searchParams.set("size", "200");
  url.searchParams.set("sort", "date,asc");

  const res = await fetch(url);
  if (!res.ok) throw new Error(`ticketmaster ${res.status}`);
  const json = await res.json();
  const events = json?._embedded?.events || [];

  return events
    .map((e) => {
      if (!e?.id || !e?.name || !e?.dates?.start?.dateTime) return null;
      const venueName = String(e?._embedded?.venues?.[0]?.name || "");
      const isGarden = /td\s*garden/i.test(venueName) || /td\s*garden/i.test(e.name || "");
      if (!isGarden) return null;
      const mins = (e.priceRanges || []).map((p) => p.min).filter((v) => typeof v === "number");
      const minPrice = mins.length ? Math.min(...mins) : null;
      return {
        platform: "ticketmaster",
        eventId: String(e.id),
        title: String(e.name),
        startsAtIso: String(e.dates.start.dateTime),
        url: String(e.url || ""),
        minPrice,
        currency: e?.priceRanges?.[0]?.currency || "USD",
        venue: venueName || config.venueKeyword,
        feesIncluded: false,
        listingCount: null
      };
    })
    .filter(Boolean);
}

async function fetchTicketmasterEventDetails(config, eventId) {
  const cached = detailCache.get(eventId);
  const now = Date.now();
  if (cached && now - cached.cachedAtMs < DETAIL_CACHE_TTL_MS) {
    return cached.value;
  }

  const url = new URL(`https://app.ticketmaster.com/discovery/v2/events/${eventId}.json`);
  url.searchParams.set("apikey", config.ticketmasterApiKey);

  const res = await fetch(url);
  if (!res.ok) {
    const fallback = { minPrice: null, url: "" };
    detailCache.set(eventId, { cachedAtMs: now, value: fallback });
    return fallback;
  }

  const payload = await res.json();
  const mins = (payload?.priceRanges || []).map((p) => p.min).filter((v) => typeof v === "number");
  const value = {
    minPrice: mins.length ? Math.min(...mins) : null,
    url: String(payload?.url || "")
  };
  detailCache.set(eventId, { cachedAtMs: now, value });
  return value;
}

async function fetchTicketmaster(config, windowStart, windowEnd) {
  if (!config.ticketmasterApiKey) return [];
  const primary = await queryTicketmaster(config, windowStart, windowEnd, true);
  const fallback = primary.length ? [] : await queryTicketmaster(config, windowStart, windowEnd, false);
  const merged = [...primary, ...fallback];
  const byId = new Map();
  for (const event of merged) {
    byId.set(`${event.platform}:${event.eventId}`, event);
  }
  let filtered = [...byId.values()].filter((event) => !isLikelyNoiseTitle(event.title));

  // Keep actionable rows only: usable link and/or price.
  filtered = filtered.filter((event) => event.url || typeof event.minPrice === "number");

  const hydrationCandidates = filtered
    .filter((event) => (event.minPrice === null || !isLikelyPrimaryUrl(event.url)))
    .sort((a, b) => new Date(a.startsAtIso).getTime() - new Date(b.startsAtIso).getTime())
    .slice(0, 10);

  for (const event of hydrationCandidates) {
    const details = await fetchTicketmasterEventDetails(config, event.eventId);
    if (event.minPrice === null && typeof details.minPrice === "number") {
      event.minPrice = details.minPrice;
    }
    if (!isLikelyPrimaryUrl(event.url) && isLikelyPrimaryUrl(details.url)) {
      event.url = details.url;
    }

    if (event.minPrice === null && isLikelyPrimaryUrl(event.url)) {
      const pagePrice = await scrapePagePrice(config, event.url, "ticketmaster");
      if (typeof pagePrice === "number") {
        event.minPrice = pagePrice;
      }
    }
  }

  const supplemental = [];
  if (config.enableWebSearchFallback) {
    const candidates = filtered
      .sort((a, b) => new Date(a.startsAtIso).getTime() - new Date(b.startsAtIso).getTime())
      .slice(0, Math.max(1, Number(config.webSearchMaxEvents || 20)));

    for (const event of candidates) {
      const probes = SEARCH_PLATFORMS.map((platform) => ({ platform }));

      for (const probe of probes) {
        const found = await webSearchPriceFallback(config, event, probe.platform);

        if (probe.platform === "ticketmaster") {
          if (event.minPrice === null && typeof found.minPrice === "number") {
            event.minPrice = found.minPrice;
          }
          if ((!event.url || !isLikelyPrimaryUrl(event.url)) && found.url) {
            event.url = found.url;
          }
          continue;
        }

        const searchUrl = buildPlatformSearchUrl(event, probe.platform);
        supplemental.push({
          platform: probe.platform,
          eventId: `${probe.platform}-${slug(event.title)}-${String(event.startsAtIso).slice(0, 10)}`,
          title: event.title,
          startsAtIso: event.startsAtIso,
          url: found.url || searchUrl,
          minPrice: typeof found.minPrice === "number" ? found.minPrice : null,
          currency: "USD",
          venue: event.venue || "TD Garden",
          feesIncluded: false,
          listingCount: null
        });
      }
    }
  }

  const combined = [...filtered, ...supplemental];
  const deduped = new Map();
  for (const event of combined) {
    const key = `${event.platform}|${normalizeTitle(event.title)}|${String(event.startsAtIso).slice(0, 16)}`;
    const prev = deduped.get(key);
    if (!prev || qualityScore(event) > qualityScore(prev)) {
      deduped.set(key, event);
    }
  }

  const output = [...deduped.values()];
  output.sort((a, b) => new Date(a.startsAtIso).getTime() - new Date(b.startsAtIso).getTime());
  return output;
}

async function fetchSeatGeek(config, windowStart, windowEnd) {
  if (!config.seatgeekClientId) return [];

  const url = new URL("https://api.seatgeek.com/2/events");
  url.searchParams.set("client_id", config.seatgeekClientId);
  url.searchParams.set("q", config.venueKeyword);
  url.searchParams.set("venue.city", config.city);
  url.searchParams.set("datetime_utc.gte", toIso(windowStart));
  url.searchParams.set("datetime_utc.lte", toIso(windowEnd));
  url.searchParams.set("per_page", "200");
  url.searchParams.set("sort", "datetime_utc.asc");

  const res = await fetch(url);
  if (!res.ok) throw new Error(`seatgeek ${res.status}`);
  const payload = await res.json();
  const events = payload?.events || [];

  return events
    .map((e) => {
      if (!e?.id || !e?.title || !e?.datetime_utc) return null;
      const venue = e?.venue?.name || "";
      const isGarden = /td\s*garden/i.test(venue) || /td\s*garden/i.test(e.title || "");
      if (!isGarden) return null;

      const normalized = normalizeFeedItem(
        {
          platform: "seatgeek",
          eventId: String(e.id),
          title: String(e.title),
          startsAtIso: String(e.datetime_utc),
          url: String(e.url || ""),
          minPrice: Number.isFinite(Number(e?.stats?.lowest_price)) ? Number(e.stats.lowest_price) : null,
          currency: "USD",
          venue: venue || "TD Garden",
          feesIncluded: false,
          listingCount: Number.isFinite(Number(e?.stats?.listing_count)) ? Number(e.stats.listing_count) : null
        },
        "seatgeek"
      );
      return normalized;
    })
    .filter(Boolean);
}

async function fetchNormalizedFeed(url, fallbackPlatform) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`feed ${res.status}`);
  const payload = await res.json();
  if (!Array.isArray(payload)) throw new Error("feed invalid payload");

  return payload
    .map((item) => normalizeFeedItem(item, fallbackPlatform))
    .filter(Boolean);
}

async function pullProvider(name, configured, fn) {
  const checkedAtIso = new Date().toISOString();
  if (!configured) {
    return {
      quotes: [],
      status: {
        provider: name,
        configured: false,
        ok: false,
        count: 0,
        checkedAtIso,
        error: "not_configured"
      }
    };
  }

  try {
    const quotes = await fn();
    return {
      quotes,
      status: {
        provider: name,
        configured: true,
        ok: true,
        count: quotes.length,
        checkedAtIso,
        error: null
      }
    };
  } catch (error) {
    return {
      quotes: [],
      status: {
        provider: name,
        configured: true,
        ok: false,
        count: 0,
        checkedAtIso,
        error: String(error)
      }
    };
  }
}

export async function fetchAllPlatforms(config, windowStart, windowEnd) {
  const customUrls = [
    ...config.customFeedUrls,
    ...[config.stubhubFeedUrl, config.tickpickFeedUrl].filter(Boolean)
  ];

  const pulls = [];
  if (config.ticketmasterApiKey) {
    pulls.push(
      pullProvider("ticketmaster", true, () =>
        fetchTicketmaster(config, windowStart, windowEnd)
      )
    );
  }
  if (config.seatgeekClientId) {
    pulls.push(
      pullProvider("seatgeek", true, () =>
        fetchSeatGeek(config, windowStart, windowEnd)
      )
    );
  }

  for (const url of customUrls) {
    const defaultPlatform = /stubhub/i.test(url)
      ? "stubhub"
      : /tickpick/i.test(url)
        ? "tickpick"
        : "custom";

    pulls.push(
      pullProvider(`feed:${url}`, true, () => fetchNormalizedFeed(url, defaultPlatform))
    );
  }

  const results = await Promise.all(pulls);
  const sourceHealth = results.map((r) => r.status);
  const quotes = results.flatMap((r) => r.quotes);

  const deduped = new Map();
  for (const quote of quotes) {
    deduped.set(`${quote.platform}:${quote.eventId}:${quote.startsAtIso}`, quote);
  }

  return {
    quotes: [...deduped.values()],
    sourceHealth
  };
}

export async function enrichEventPlatforms(config, event) {
  const normalized = {
    title: String(event?.title || "").trim(),
    startsAtIso: String(event?.startsAtIso || "")
  };
  if (!normalized.title || !normalized.startsAtIso) return [];

  const offers = [];
  const preferredLinks = event?.preferredLinks && typeof event.preferredLinks === "object" ? event.preferredLinks : {};
  for (const platform of SEARCH_PLATFORMS) {
    try {
      const preferredLink = String(preferredLinks[platform] || "").trim();
      let found = await webSearchPriceFallback(config, normalized, platform);

      if (preferredLink && (!found.url || found.url.includes("duckduckgo.com"))) {
        const preferredPrice = await scrapePagePrice(config, preferredLink, platform);
        if (typeof preferredPrice === "number") {
          found = { platform, minPrice: preferredPrice, url: preferredLink };
        } else if (!found.url) {
          found = { ...found, url: preferredLink };
        }
      }

      offers.push({
        platform,
        minPrice: typeof found.minPrice === "number" ? found.minPrice : null,
        url: found.url || buildPlatformSearchUrl(normalized, platform)
      });
    } catch {
      offers.push({
        platform,
        minPrice: null,
        url: buildPlatformSearchUrl(normalized, platform)
      });
    }
  }

  return offers;
}
