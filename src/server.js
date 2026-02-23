import "dotenv/config";
import express from "express";
import cron from "node-cron";
import { getConfig } from "./config.js";
import { notify } from "./notifier.js";
import { runMonitor } from "./monitor.js";
import { buildMarketEvents, estimateAllInPrice, splitMarketEvents } from "./intelligence.js";
import { loadState, saveState } from "./store.js";
import { resolveStrategy } from "./strategy.js";
import { enrichEventPlatforms } from "./providers.js";

const app = express();
const config = getConfig();

app.use(express.json());
app.use(express.static("public"));

const PLATFORM_LABELS = {
  ticketmaster: "Ticketmaster",
  seatgeek: "SeatGeek",
  stubhub: "StubHub",
  tickpick: "TickPick",
  vividseats: "Vivid Seats"
};
const PLATFORM_DOMAINS = {
  ticketmaster: "ticketmaster.com",
  seatgeek: "seatgeek.com",
  stubhub: "stubhub.com",
  tickpick: "tickpick.com",
  vividseats: "vividseats.com"
};
const PLATFORM_ESTIMATE_BIAS = {
  ticketmaster: 1.14,
  seatgeek: 1.08,
  stubhub: 1.1,
  tickpick: 1.0,
  vividseats: 1.04
};

function round2(value) {
  return Math.round(value * 100) / 100;
}

function buildPlatformSearchUrl(title, startsAtIso, platform) {
  const start = new Date(startsAtIso);
  const monthDay = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric"
  }).format(start);
  const year = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric"
  }).format(start);
  const domain = PLATFORM_DOMAINS[platform] || "";
  const query = `${title} TD Garden ${monthDay} ${year} tickets ${domain ? `site:${domain}` : ""}`.trim();
  return `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
}

function estimateOfferAllIn(event, platform, currentOffers) {
  const known = currentOffers
    .map((offer) => offer.allInPrice)
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  const baseline =
    event?.prices?.medianAllIn ??
    event?.prices?.minAllIn ??
    (known.length ? Math.min(...known) : null);
  if (typeof baseline !== "number") return null;

  const bias = PLATFORM_ESTIMATE_BIAS[platform] ?? 1.0;
  return round2(baseline * bias);
}

function applyOfferEstimates(event, offers, config) {
  return offers.map((offer) => {
    if (typeof offer.allInPrice === "number") {
      return { ...offer, estimated: false, estimateReason: null };
    }

    const estimatedAllIn = estimateOfferAllIn(event, offer.platform, offers);
    if (typeof estimatedAllIn !== "number") {
      return { ...offer, estimated: false, estimateReason: null };
    }

    const fee = config.feeMultipliers?.[offer.platform] || 1;
    const estimatedRaw = fee > 0 ? round2(estimatedAllIn / fee) : null;
    return {
      ...offer,
      allInPrice: estimatedAllIn,
      rawPrice: estimatedRaw,
      hasPrice: true,
      estimated: true,
      estimateReason: "derived_from_market"
    };
  });
}

function buildSetup(state) {
  const sourceHealth = Array.isArray(state.meta.providerStatus) ? state.meta.providerStatus : [];
  const envConfiguredCount =
    (config.ticketmasterApiKey ? 1 : 0) +
    (config.stubhubFeedUrl ? 1 : 0) +
    (config.tickpickFeedUrl ? 1 : 0) +
    config.customFeedUrls.length;
  const configuredCount = Math.max(
    envConfiguredCount,
    sourceHealth.filter((source) => source.configured).length
  );
  const healthyCount = sourceHealth.filter((source) => source.configured && source.ok).length;

  const blockers = [];
  if (!config.ticketmasterApiKey && config.customFeedUrls.length === 0 && !config.stubhubFeedUrl && !config.tickpickFeedUrl) {
    blockers.push("Add Ticketmaster API key or custom feed URL for event discovery.");
  }
  if (configuredCount > 0 && healthyCount === 0) {
    blockers.push("All configured providers failed on the latest run.");
  }

  return {
    blockers,
    sourceSummary: {
      configuredCount,
      healthyCount,
      totalProviders: sourceHealth.length
    },
    notificationsConfigured: {
      webhook: Boolean(config.alertWebhookUrl),
      sms: Boolean(config.twilioAccountSid && config.twilioAuthToken && config.twilioFromNumber && config.alertSmsTo.length)
    }
  };
}

function buildComparisonRows(marketEvents) {
  return marketEvents.slice(0, 60).map((event) => {
    const byPlatform = {};
    for (const platform of ["ticketmaster", "seatgeek", "stubhub", "tickpick", "vividseats"]) {
      const candidate = event.entries
        .filter((entry) => entry.platform === platform && typeof entry.allInPrice === "number")
        .sort((a, b) => a.allInPrice - b.allInPrice)[0];
      byPlatform[platform] = candidate?.allInPrice ?? null;
    }

    return {
      id: event.id,
      title: event.title,
      startsAtIso: event.startsAtIso,
      recommendation: event.recommendation,
      score: event.score,
      confidence: event.confidence,
      prices: {
        minAllIn: event.prices.minAllIn,
        medianAllIn: event.prices.medianAllIn,
        spreadAbsolute: event.prices.spreadAbsolute
      },
      byPlatform,
      bestLink: event.bestEntry?.url || "",
      platformsPresent: event.platformsPresent
    };
  });
}

function actionLabel(value) {
  const map = {
    WALK_NOW: "Walk Now",
    WATCH_CLOSELY: "Watch Closely",
    PLAN_ENTRY: "Plan Entry",
    MONITOR: "Keep Watching",
    WAIT: "Wait"
  };
  return map[value] || value || "Wait";
}

function buildActionBoardRows(marketEvents) {
  const platforms = ["ticketmaster", "seatgeek", "stubhub", "tickpick", "vividseats"];

  return marketEvents
    .filter((event) => event.bestEntry?.url || typeof event.prices?.minAllIn === "number")
    .slice(0, 80)
    .map((event) => {
      const platformOffers = platforms.map((platform) => {
        const offer = event.entries
          .filter((entry) => entry.platform === platform)
          .sort((a, b) => {
            const pa = typeof a.allInPrice === "number" ? a.allInPrice : Number.POSITIVE_INFINITY;
            const pb = typeof b.allInPrice === "number" ? b.allInPrice : Number.POSITIVE_INFINITY;
            return pa - pb;
          })[0];

        return {
          platform,
          label: PLATFORM_LABELS[platform] || platform,
          link: offer?.url || buildPlatformSearchUrl(event.title, event.startsAtIso, platform),
          allInPrice: offer?.allInPrice ?? null,
          rawPrice: offer?.rawPrice ?? null,
          hasPrice: typeof offer?.allInPrice === "number",
          available: Boolean(offer?.url || offer?.allInPrice || offer?.rawPrice),
          estimated: false,
          estimateReason: null
        };
      });
      const hasPricedOffer = platformOffers.some((offer) => typeof offer.allInPrice === "number");
      if (!hasPricedOffer && typeof event.prices?.minAllIn === "number") {
        const bestPlatform = String(event.bestEntry?.platform || "").toLowerCase();
        const bestIdx = platformOffers.findIndex((offer) => offer.platform === bestPlatform);
        if (bestIdx >= 0) {
          platformOffers[bestIdx] = {
            ...platformOffers[bestIdx],
            allInPrice: event.prices.minAllIn,
            rawPrice:
              typeof event.bestEntry?.rawPrice === "number" ? event.bestEntry.rawPrice : platformOffers[bestIdx].rawPrice,
            hasPrice: true,
            available: true
          };
        }
      }
      const filledOffers = applyOfferEstimates(event, platformOffers, config);

      return {
      id: event.id,
      startsAtIso: event.startsAtIso,
      title: event.title,
      recommendation: event.recommendation,
      actionLabel: actionLabel(event.recommendation),
      score: event.score,
      confidence: event.confidence,
      reason: event.recommendationReason,
      bestAllIn: event.prices.minAllIn,
      platformCount: event.platformCount,
      platformsPresent: event.platformsPresent,
      bestLink: event.bestEntry?.url || "",
      spreadAllIn: event.prices.spreadAbsolute,
      platformOffers: filledOffers
      };
    });
}

app.get("/api/health", (_req, res) => {
  const state = loadState();
  res.json({
    ok: true,
    nowIso: new Date().toISOString(),
    lastRunAtIso: state.meta.lastRunAtIso,
    runs: state.meta.runs,
    lastFetchedCount: state.meta.lastFetchedCount,
    lastFetchError: state.meta.lastFetchError,
    providerStatus: state.meta.providerStatus || []
  });
});

app.get("/api/state", (_req, res) => {
  res.json(loadState());
});

app.get("/api/settings", (_req, res) => {
  const state = loadState();
  const strategy = resolveStrategy(config, state.settings);
  res.json({
    settings: state.settings,
    strategy,
    defaults: {
      preStartMinutes: config.preStartMinutes,
      postStartMinutes: config.postStartMinutes,
      lookaheadHours: config.lookaheadHours,
      runEveryMinutes: config.runEveryMinutes
    }
  });
});

app.post("/api/settings", (req, res) => {
  const state = loadState();
  const body = req.body || {};

  state.settings = {
    ...state.settings,
    preset: body.preset ?? state.settings.preset,
    absoluteCheapThreshold: asNumberOr(body.absoluteCheapThreshold, state.settings.absoluteCheapThreshold),
    targetAllInPrice: asNumberOr(body.targetAllInPrice, state.settings.targetAllInPrice),
    dropPercentThreshold: asNumberOr(body.dropPercentThreshold, state.settings.dropPercentThreshold),
    dropAbsoluteThreshold: asNumberOr(body.dropAbsoluteThreshold, state.settings.dropAbsoluteThreshold),
    preStartMinutes: asNumberOr(body.preStartMinutes, state.settings.preStartMinutes),
    postStartMinutes: asNumberOr(body.postStartMinutes, state.settings.postStartMinutes),
    opportunityAlertScoreThreshold: asNumberOr(
      body.opportunityAlertScoreThreshold,
      state.settings.opportunityAlertScoreThreshold
    )
  };

  saveState(state);
  res.json({ ok: true, settings: state.settings, strategy: resolveStrategy(config, state.settings) });
});

app.get("/api/dashboard", (_req, res) => {
  const now = new Date();
  const state = loadState();
  const strategy = resolveStrategy(config, state.settings);

  const eventRecords = Object.values(state.events || {});
  const marketEvents = buildMarketEvents(eventRecords, config, now, strategy.active);
  const split = splitMarketEvents(marketEvents, config, now, strategy.active);
  const topOpportunities = marketEvents.filter((event) => event.recommendation !== "WAIT").length
    ? marketEvents.filter((event) => event.recommendation !== "WAIT").slice(0, 8)
    : marketEvents.slice(0, 8);
  const pricedMarketEvents = marketEvents.filter((event) => typeof event?.prices?.minAllIn === "number").length;
  const setup = buildSetup(state);
  if (marketEvents.length > 0 && pricedMarketEvents === 0) {
    setup.blockers.push(
      "Events were discovered, but price extraction failed this run. Open an event to inspect platform links."
    );
  }

  res.json({
    nowIso: now.toISOString(),
    meta: state.meta,
    setup,
    strategy,
    counts: {
      trackedSourceEntries: eventRecords.length,
      trackedMarketEvents: marketEvents.length,
      pricedMarketEvents,
      today: split.today.length,
      liveNow: split.live.length,
      upcoming: split.upcoming.length,
      alerts: (state.alerts || []).length
    },
    sourceHealth: state.meta.providerStatus || [],
    topOpportunities: topOpportunities.map((event) => ({
      ...event,
      actionLabel: actionLabel(event.recommendation)
    })),
    todayEvents: split.today,
    liveWindowEvents: split.live,
    upcomingEvents: split.upcoming.slice(0, 80),
    actionBoard: buildActionBoardRows(marketEvents),
    marketComparison: buildComparisonRows(marketEvents),
    recentAlerts: (state.alerts || []).slice(0, 120)
  });
});

app.post("/api/run", async (_req, res) => {
  try {
    const out = await runMonitor(config);
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.post("/api/test-alert", async (_req, res) => {
  const testPayload = {
    text: "[test] TD Garden Pulse alert pipeline check.",
    alert: {
      id: `test:${Date.now()}`,
      type: "test",
      title: "TD Garden test alert",
      when: new Date().toISOString(),
      minPrice: 59,
      url: "https://localhost:8787",
      score: 77,
      recommendation: "WALK_NOW"
    }
  };

  const result = await notify(config, testPayload);
  if (!result.ok) {
    return res.status(500).json({ ok: false, error: result.error, outcomes: result.outcomes });
  }

  return res.json({ ok: true, outcomes: result.outcomes });
});

app.post("/api/enrich-event", async (req, res) => {
  const title = String(req.body?.title || "").trim();
  const startsAtIso = String(req.body?.startsAtIso || "").trim();
  const preferredLinks = req.body?.preferredLinks && typeof req.body.preferredLinks === "object"
    ? req.body.preferredLinks
    : {};
  if (!title || !startsAtIso) {
    return res.status(400).json({ ok: false, error: "title and startsAtIso required" });
  }

  try {
    const offers = await enrichEventPlatforms(config, { title, startsAtIso, preferredLinks });
    const normalized = offers.map((offer) => ({
      platform: offer.platform,
      label: PLATFORM_LABELS[offer.platform] || offer.platform,
      link: offer.url || buildPlatformSearchUrl(title, startsAtIso, offer.platform),
      rawPrice: offer.minPrice,
      allInPrice: estimateAllInPrice(offer.minPrice, offer.platform, config, false),
      hasPrice: typeof offer.minPrice === "number",
      available: Boolean(offer.url || offer.minPrice),
      estimated: false,
      estimateReason: null
    }));
    const priced = normalized
      .map((offer) => offer.allInPrice)
      .filter((value) => typeof value === "number")
      .sort((a, b) => a - b);
    const eventLike = {
      title,
      startsAtIso,
      prices: {
        minAllIn: priced[0] ?? null,
        medianAllIn: priced.length ? priced[Math.floor(priced.length / 2)] : null
      }
    };
    const filled = applyOfferEstimates(eventLike, normalized, config);

    return res.json({
      ok: true,
      title,
      startsAtIso,
      fetchedAtIso: new Date().toISOString(),
      offers: filled
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: String(error) });
  }
});

app.get("/api/capabilities", (_req, res) => {
  res.json({
    guaranteedRealtimeAllPlatforms: false,
    supports: {
      ticketmaster: Boolean(config.ticketmasterApiKey),
      seatgeek: Boolean(config.seatgeekClientId),
      webSearchScraping: Boolean(config.enableWebSearchFallback),
      browserScraping: Boolean(config.enableBrowserScraper),
      customFeeds: config.customFeedUrls.length > 0 || Boolean(config.stubhubFeedUrl || config.tickpickFeedUrl),
      webhookAlerts: Boolean(config.alertWebhookUrl),
      smsAlerts: Boolean(config.twilioAccountSid && config.twilioAuthToken && config.twilioFromNumber && config.alertSmsTo.length)
    },
    limitations: [
      "Full listing-level parity across all resale platforms requires partner-level access.",
      "Price quality depends on provider feed granularity and refresh latency."
    ]
  });
});

const expression = `*/${Math.max(1, config.runEveryMinutes)} * * * *`;
cron.schedule(expression, async () => {
  try {
    const out = await runMonitor(config);
    console.log("scheduled_run", out);
  } catch (err) {
    console.error("scheduled_run_failed", String(err));
  }
});

app.listen(config.port, () => {
  console.log(`Ticket agent listening on http://localhost:${config.port}`);
});

function asNumberOr(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
