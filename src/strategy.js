export function getStrategyPresets(config) {
  return {
    sniper: {
      id: "sniper",
      label: "Sniper",
      description: "High confidence only, deep dips, near start.",
      absoluteCheapThreshold: Math.max(25, config.absoluteCheapThreshold - 10),
      targetAllInPrice: Math.max(45, config.targetAllInPrice - 20),
      dropPercentThreshold: Math.max(40, config.dropPercentThreshold + 10),
      dropAbsoluteThreshold: Math.max(25, config.dropAbsoluteThreshold + 10),
      preStartMinutes: 3,
      postStartMinutes: 25,
      opportunityAlertScoreThreshold: Math.max(78, config.opportunityAlertScoreThreshold + 6)
    },
    balanced: {
      id: "balanced",
      label: "Balanced",
      description: "Reliable alerts with moderate deal filters.",
      absoluteCheapThreshold: config.absoluteCheapThreshold,
      targetAllInPrice: config.targetAllInPrice,
      dropPercentThreshold: config.dropPercentThreshold,
      dropAbsoluteThreshold: config.dropAbsoluteThreshold,
      preStartMinutes: config.preStartMinutes,
      postStartMinutes: config.postStartMinutes,
      opportunityAlertScoreThreshold: config.opportunityAlertScoreThreshold
    },
    sweep: {
      id: "sweep",
      label: "Market Sweep",
      description: "Catch more opportunities early, higher noise.",
      absoluteCheapThreshold: config.absoluteCheapThreshold + 20,
      targetAllInPrice: config.targetAllInPrice + 25,
      dropPercentThreshold: Math.max(18, config.dropPercentThreshold - 12),
      dropAbsoluteThreshold: Math.max(8, config.dropAbsoluteThreshold - 10),
      preStartMinutes: Math.max(config.preStartMinutes, 15),
      postStartMinutes: Math.max(config.postStartMinutes, 45),
      opportunityAlertScoreThreshold: Math.max(58, config.opportunityAlertScoreThreshold - 12)
    }
  };
}

export function resolveStrategy(config, settings) {
  const presets = getStrategyPresets(config);
  const requestedPreset = String(settings?.preset || config.defaultStrategyPreset || "balanced").toLowerCase();
  const preset = presets[requestedPreset] ? requestedPreset : "balanced";

  const active = {
    ...presets[preset],
    absoluteCheapThreshold: numberOr(settings?.absoluteCheapThreshold, presets[preset].absoluteCheapThreshold),
    targetAllInPrice: numberOr(settings?.targetAllInPrice, presets[preset].targetAllInPrice),
    dropPercentThreshold: numberOr(settings?.dropPercentThreshold, presets[preset].dropPercentThreshold),
    dropAbsoluteThreshold: numberOr(settings?.dropAbsoluteThreshold, presets[preset].dropAbsoluteThreshold),
    preStartMinutes: numberOr(settings?.preStartMinutes, presets[preset].preStartMinutes),
    postStartMinutes: numberOr(settings?.postStartMinutes, presets[preset].postStartMinutes),
    opportunityAlertScoreThreshold: numberOr(
      settings?.opportunityAlertScoreThreshold,
      presets[preset].opportunityAlertScoreThreshold
    )
  };

  return {
    active,
    preset,
    presets
  };
}

function numberOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
