function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return round2((sorted[mid - 1] + sorted[mid]) / 2);
  return round2(sorted[mid]);
}

export function toBostonDateKey(iso, timeZone) {
  const d = new Date(iso);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return fmt.format(d);
}

export function sameBostonDay(aIso, bDate, timeZone) {
  return toBostonDateKey(aIso, timeZone) === toBostonDateKey(bDate.toISOString(), timeZone);
}

export function normalizeTitle(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .replace(/with special guests?.*/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyEventType(title) {
  const t = normalizeTitle(title);
  if (/(celtics|bruins|vs|game|preseason|playoffs|nhl|nba)/.test(t)) return "sports";
  if (/(tour|concert|live|orchestra|festival|band|singer|dj)/.test(t)) return "concert";
  if (/(comedy|standup|comedian)/.test(t)) return "comedy";
  return "other";
}

export function minutesBetween(a, b) {
  return (b.getTime() - a.getTime()) / 60000;
}

export function inLiveWindow(startsAtIso, now, preStartMinutes, postStartMinutes) {
  const startsAt = new Date(startsAtIso);
  const fromStart = minutesBetween(startsAt, now);
  return fromStart >= -preStartMinutes && fromStart <= postStartMinutes;
}

export function estimateAllInPrice(rawPrice, platform, config, feesIncluded) {
  if (typeof rawPrice !== "number" || !Number.isFinite(rawPrice)) return null;
  if (feesIncluded) return round2(rawPrice);
  const factor =
    config.feeMultipliers[String(platform || "").toLowerCase()] ??
    config.feeMultipliers.custom ??
    1.2;
  return round2(rawPrice * factor);
}

export function buildMarketEvents(events, config, now, strategy) {
  const map = new Map();
  for (const entry of events) {
    if (!entry?.startsAtIso || !entry?.title) continue;
    const key = `${toBostonDateKey(entry.startsAtIso, config.timezone)}|${normalizeTitle(entry.title)}`;
    if (!map.has(key)) {
      map.set(key, {
        id: key,
        title: entry.title,
        startsAtIso: entry.startsAtIso,
        venue: entry.venue || config.venueKeyword,
        eventType: classifyEventType(entry.title),
        entries: []
      });
    }

    const group = map.get(key);
    group.entries.push({
      key: entry.key,
      platform: entry.platform,
      url: entry.url,
      startsAtIso: entry.startsAtIso,
      lastSeenAtIso: entry.lastSeenAtIso,
      rawPrice: entry.lastSeenPrice,
      allInPrice: entry.lastSeenAllInPrice,
      lowestAllIn: entry.lowestSeenAllInPrice,
      dropPercent: entry.lastDropPercent || 0,
      dropAbsolute: entry.lastDropAbsolute || 0,
      listingCount: entry.listingCount || null,
      feesIncluded: Boolean(entry.feesIncluded)
    });
  }

  const output = [];
  for (const group of map.values()) {
    group.entries.sort((a, b) => {
      const pa = typeof a.allInPrice === "number" ? a.allInPrice : Number.POSITIVE_INFINITY;
      const pb = typeof b.allInPrice === "number" ? b.allInPrice : Number.POSITIVE_INFINITY;
      return pa - pb;
    });

    const startsAt = new Date(group.startsAtIso);
    const startsInMinutes = minutesBetween(now, startsAt);
    const liveWindow = inLiveWindow(group.startsAtIso, now, strategy.preStartMinutes, strategy.postStartMinutes);

    const priced = group.entries.filter((e) => typeof e.allInPrice === "number" && Number.isFinite(e.allInPrice));
    const prices = priced.map((e) => e.allInPrice);
    const fallbackWithLink = group.entries.find((entry) => entry.url) || null;
    const best = priced[0] || fallbackWithLink || group.entries[0] || null;
    const minPrice = prices.length ? Math.min(...prices) : null;
    const maxPrice = prices.length ? Math.max(...prices) : null;
    const marketMedian = median(prices);
    const spreadAbsolute = minPrice !== null && maxPrice !== null ? round2(maxPrice - minPrice) : null;

    const platformsPresent = [...new Set(group.entries.map((e) => String(e.platform || "unknown").toLowerCase()))];
    const coverageRatio = platformsPresent.length / Math.max(config.targetPlatforms.length, 1);
    const pricingCompleteness = priced.length / Math.max(group.entries.length, 1);

    const freshestMinutes = group.entries
      .map((e) => (e.lastSeenAtIso ? minutesBetween(new Date(e.lastSeenAtIso), now) : Number.POSITIVE_INFINITY))
      .reduce((acc, v) => (v < acc ? v : acc), Number.POSITIVE_INFINITY);
    const freshnessScore =
      freshestMinutes === Number.POSITIVE_INFINITY
        ? 0
        : clamp(100 - (freshestMinutes / config.staleDataMinutes) * 100, 0, 100);

    const confidence = Math.round(
      clamp(coverageRatio * 45 + pricingCompleteness * 35 + freshnessScore * 0.2, 0, 100)
    );

    const maxDropPercent = group.entries.reduce((acc, e) => (e.dropPercent > acc ? e.dropPercent : acc), 0);
    const cheapnessScore = (() => {
      if (minPrice === null) return 0;
      if (minPrice <= strategy.targetAllInPrice) {
        return clamp(55 + ((strategy.targetAllInPrice - minPrice) / strategy.targetAllInPrice) * 22, 0, 80);
      }
      return clamp(55 - ((minPrice - strategy.targetAllInPrice) / strategy.targetAllInPrice) * 60, 0, 55);
    })();
    const dropScore = clamp(maxDropPercent, 0, 70) * 0.4;
    const timingScore = liveWindow ? 25 : startsInMinutes <= 60 ? 18 : startsInMinutes <= 180 ? 10 : 4;
    const coverageScore = coverageRatio * 12;
    const confidenceAdj = (confidence - 50) / 5;

    const score = Math.round(
      clamp(cheapnessScore + dropScore + timingScore + coverageScore + confidenceAdj, 0, 100)
    );

    const recommendation = resolveRecommendation(score, startsInMinutes, liveWindow, confidence);
    const recommendationReason = buildReason({
      minPrice,
      strategy,
      maxDropPercent,
      liveWindow,
      coverageRatio,
      confidence,
      startsInMinutes
    });

    output.push({
      ...group,
      startsInMinutes: Math.round(startsInMinutes),
      liveWindow,
      platformCount: platformsPresent.length,
      platformsPresent,
      prices: {
        minAllIn: minPrice,
        medianAllIn: marketMedian,
        spreadAbsolute,
        maxAllIn: maxPrice
      },
      maxDropPercent: round2(maxDropPercent),
      confidence,
      freshnessMinutes: freshestMinutes === Number.POSITIVE_INFINITY ? null : round2(freshestMinutes),
      score,
      recommendation,
      recommendationReason,
      bestEntry: best
    });
  }

  output.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return new Date(a.startsAtIso).getTime() - new Date(b.startsAtIso).getTime();
  });

  return output;
}

export function splitMarketEvents(marketEvents, config, now, strategy) {
  const today = marketEvents.filter((event) => sameBostonDay(event.startsAtIso, now, config.timezone));
  const live = marketEvents.filter((event) =>
    inLiveWindow(event.startsAtIso, now, strategy.preStartMinutes, strategy.postStartMinutes)
  );
  const upcoming = marketEvents.filter((event) => new Date(event.startsAtIso).getTime() > now.getTime());

  return {
    today,
    live,
    upcoming
  };
}

function resolveRecommendation(score, startsInMinutes, liveWindow, confidence) {
  if (liveWindow && score >= 72 && confidence >= 45) return "WALK_NOW";
  if (startsInMinutes <= 60 && score >= 60) return "WATCH_CLOSELY";
  if (score >= 68 && startsInMinutes > 60) return "PLAN_ENTRY";
  if (score >= 52) return "MONITOR";
  return "WAIT";
}

function buildReason({ minPrice, strategy, maxDropPercent, liveWindow, coverageRatio, confidence, startsInMinutes }) {
  const bits = [];
  if (typeof minPrice === "number") {
    if (minPrice <= strategy.targetAllInPrice) bits.push("best all-in under target");
    else bits.push("best all-in still above target");
  } else {
    bits.push("no priced listings yet");
  }

  if (maxDropPercent >= strategy.dropPercentThreshold) bits.push("drop threshold hit");
  if (liveWindow) bits.push("inside live decision window");
  if (startsInMinutes > 0 && startsInMinutes <= 90) bits.push("start time is near");

  bits.push(`coverage ${(coverageRatio * 100).toFixed(0)}%`);
  bits.push(`confidence ${confidence}%`);
  return bits.join("; ");
}
