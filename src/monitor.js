import { notify } from "./notifier.js";
import { fetchAllPlatforms } from "./providers.js";
import { appendAlert, loadState, pruneEvents, saveState } from "./store.js";
import { buildMarketEvents, estimateAllInPrice, inLiveWindow, minutesBetween } from "./intelligence.js";
import { resolveStrategy } from "./strategy.js";

function cooldownSatisfied(lastAlertAtIso, now, cooldownMinutes) {
  if (!lastAlertAtIso) return true;
  const elapsed = minutesBetween(new Date(lastAlertAtIso), now);
  return elapsed >= cooldownMinutes;
}

function toEntryAlert({ event, reason, now, dropPercent, dropAbsolute }) {
  return {
    id: `${event.platform}:${event.eventId}:${now.toISOString()}`,
    type: "entry",
    when: now.toISOString(),
    reason,
    platform: event.platform,
    eventId: event.eventId,
    title: event.title,
    startsAtIso: event.startsAtIso,
    url: event.url,
    minPrice: event.lastSeenAllInPrice,
    rawPrice: event.lastSeenPrice,
    currency: event.currency || "USD",
    dropPercent,
    dropAbsolute,
    score: null,
    recommendation: null
  };
}

function toOpportunityAlert(group, now) {
  return {
    id: `market:${group.id}:${now.toISOString()}`,
    type: "opportunity",
    when: now.toISOString(),
    reason: group.recommendationReason,
    platform: group.bestEntry?.platform || "market",
    eventId: group.id,
    title: group.title,
    startsAtIso: group.startsAtIso,
    url: group.bestEntry?.url || "",
    minPrice: group.prices.minAllIn,
    rawPrice: group.bestEntry?.rawPrice ?? null,
    currency: "USD",
    dropPercent: group.maxDropPercent,
    dropAbsolute: null,
    score: group.score,
    recommendation: group.recommendation
  };
}

export async function runMonitor(config, now = new Date()) {
  const state = loadState();
  const { active: strategy } = resolveStrategy(config, state.settings);

  const windowStart = new Date(now.getTime() - strategy.postStartMinutes * 60000);
  const windowEnd = new Date(now.getTime() + config.lookaheadHours * 3600000);

  const { quotes, sourceHealth } = await fetchAllPlatforms(config, windowStart, windowEnd);
  const seenKeys = new Set();

  let entryAlerts = 0;
  for (const quote of quotes) {
    const startsAt = new Date(quote.startsAtIso);
    const hasRawPrice = typeof quote.minPrice === "number" && Number.isFinite(quote.minPrice);
    const allInPrice = estimateAllInPrice(quote.minPrice, quote.platform, config, quote.feesIncluded);
    const hasAllIn = typeof allInPrice === "number" && Number.isFinite(allInPrice);

    const key = `${quote.platform}:${quote.eventId}`;
    seenKeys.add(key);
    const prev = state.events[key] || {
      baselineAllInPrice: hasAllIn ? allInPrice : null,
      lowestSeenAllInPrice: hasAllIn ? allInPrice : null,
      lastAlertAtIso: null,
      priceHistory: []
    };

    const prevBaseline = typeof prev.baselineAllInPrice === "number" ? prev.baselineAllInPrice : null;
    const baselineAllInPrice = hasAllIn
      ? startsAt > now
        ? Math.max(prevBaseline ?? allInPrice, allInPrice)
        : prevBaseline ?? allInPrice
      : prevBaseline;

    const dropAbsolute = hasAllIn && typeof baselineAllInPrice === "number"
      ? baselineAllInPrice - allInPrice
      : 0;
    const dropPercent = hasAllIn && typeof baselineAllInPrice === "number" && baselineAllInPrice > 0
      ? (dropAbsolute / baselineAllInPrice) * 100
      : 0;

    const liveWindow = inLiveWindow(
      quote.startsAtIso,
      now,
      strategy.preStartMinutes,
      strategy.postStartMinutes
    );

    const isCheap = hasAllIn && allInPrice <= strategy.absoluteCheapThreshold;
    const isDip =
      hasAllIn &&
      dropPercent >= strategy.dropPercentThreshold &&
      dropAbsolute >= strategy.dropAbsoluteThreshold;

    const reason = isCheap ? "absolute_cheap" : isDip ? "dip" : null;
    const canAlert = Boolean(
      reason &&
      liveWindow &&
      cooldownSatisfied(prev.lastAlertAtIso, now, config.alertCooldownMinutes)
    );

    const history = Array.isArray(prev.priceHistory) ? [...prev.priceHistory] : [];
    if (hasAllIn) {
      history.push({ atIso: now.toISOString(), rawPrice: quote.minPrice, allInPrice });
    }

    const prevLowestAllIn = typeof prev.lowestSeenAllInPrice === "number" ? prev.lowestSeenAllInPrice : null;
    const nextLowestAllIn = hasAllIn
      ? prevLowestAllIn === null
        ? allInPrice
        : Math.min(prevLowestAllIn, allInPrice)
      : prevLowestAllIn;

    state.events[key] = {
      key,
      platform: quote.platform,
      eventId: quote.eventId,
      title: quote.title,
      startsAtIso: quote.startsAtIso,
      url: quote.url,
      venue: quote.venue || config.venueKeyword,
      listingCount: quote.listingCount ?? null,
      feesIncluded: Boolean(quote.feesIncluded),
      currency: quote.currency || "USD",

      baselineAllInPrice,
      lowestSeenAllInPrice: nextLowestAllIn,
      lastSeenAllInPrice: hasAllIn ? allInPrice : prev.lastSeenAllInPrice ?? null,
      lastSeenPrice: hasRawPrice ? quote.minPrice : prev.lastSeenPrice ?? null,
      lastSeenAtIso: now.toISOString(),
      lastAlertAtIso: prev.lastAlertAtIso,

      lastDropPercent: Number(dropPercent.toFixed(2)),
      lastDropAbsolute: Number(dropAbsolute.toFixed(2)),
      inLiveWindow: liveWindow,
      priceHistory: history.slice(-120)
    };

    if (canAlert) {
      const entryEvent = state.events[key];
      const alert = toEntryAlert({
        event: entryEvent,
        reason,
        now,
        dropPercent: Number(dropPercent.toFixed(2)),
        dropAbsolute: Number(dropAbsolute.toFixed(2))
      });

      const message = {
        text: `[${reason}] ${entryEvent.title} ${entryEvent.lastSeenAllInPrice ? `$${entryEvent.lastSeenAllInPrice.toFixed(2)} all-in` : "price update"}`,
        alert
      };

      const result = await notify(config, message);
      if (result.ok) {
        appendAlert(state, alert);
        state.events[key].lastAlertAtIso = now.toISOString();
        entryAlerts += 1;
      } else {
        state.meta.lastNotificationError = result.error || "notification_failed";
      }
    }
  }

  // Remove stale rows for providers that were queried successfully this run.
  const providerOk = new Set(
    sourceHealth
      .filter((source) => source.configured && source.ok)
      .map((source) => source.provider)
  );
  for (const [key, event] of Object.entries(state.events)) {
    const platform = String(event?.platform || "");
    if (providerOk.has(platform) && !seenKeys.has(key)) {
      delete state.events[key];
    }
  }

  pruneEvents(state, now, 120);

  const marketEvents = buildMarketEvents(Object.values(state.events), config, now, strategy);
  const pricedMarketEvents = marketEvents.filter((event) => typeof event?.prices?.minAllIn === "number").length;
  const nearTerm = marketEvents.filter((group) => {
    return group.recommendation !== "WAIT" && group.startsInMinutes <= 90 && group.startsInMinutes >= -120;
  });

  let marketAlerts = 0;
  for (const group of nearTerm.slice(0, 5)) {
    const lastMarketAlert = state.marketAlertState[group.id]?.lastAlertAtIso || null;
    const shouldAlertMarket =
      group.score >= strategy.opportunityAlertScoreThreshold &&
      cooldownSatisfied(lastMarketAlert, now, config.alertCooldownMinutes);

    if (!shouldAlertMarket) continue;

    const alert = toOpportunityAlert(group, now);
    const message = {
      text: `[${group.recommendation}] ${group.title} | score ${group.score} | best ${group.prices.minAllIn ? `$${group.prices.minAllIn.toFixed(2)} all-in` : "N/A"}`,
      alert
    };

    const result = await notify(config, message);
    if (result.ok) {
      appendAlert(state, alert);
      state.marketAlertState[group.id] = {
        lastAlertAtIso: now.toISOString(),
        score: group.score,
        recommendation: group.recommendation
      };
      marketAlerts += 1;
    } else {
      state.meta.lastNotificationError = result.error || "notification_failed";
    }
  }

  const providerErrors = sourceHealth
    .filter((provider) => provider.configured && !provider.ok && provider.error)
    .map((provider) => `${provider.provider}: ${provider.error}`);

  state.meta.lastRunAtIso = now.toISOString();
  state.meta.runs += 1;
  state.meta.lastFetchedCount = quotes.length;
  state.meta.lastFetchError = providerErrors.length ? providerErrors.join(" | ") : null;
  state.meta.providerStatus = sourceHealth;

  saveState(state);

  return {
    scanned: quotes.length,
    entryAlerts,
    marketAlerts,
    alerted: entryAlerts + marketAlerts,
    sourceHealth,
    strategy,
    topRecommendations: marketEvents.slice(0, 5).map((event) => ({
      id: event.id,
      title: event.title,
      startsAtIso: event.startsAtIso,
      recommendation: event.recommendation,
      score: event.score,
      minAllIn: event.prices.minAllIn,
      confidence: event.confidence
    })),
    pricedMarketEvents,
    lastRunAtIso: state.meta.lastRunAtIso,
    fetchError: state.meta.lastFetchError
  };
}
