function toSmsBody(payload) {
  const alert = payload?.alert || {};
  const title = alert.title || payload.text || "Ticket alert";
  const price = typeof alert.minPrice === "number" ? `$${alert.minPrice.toFixed(2)}` : "N/A";
  const score = typeof alert.score === "number" ? ` score ${alert.score}` : "";
  const link = alert.url || "";
  return `[TD Garden Pulse] ${title} | ${price}${score}${link ? ` | ${link}` : ""}`.slice(0, 1500);
}

async function notifyWebhook(config, payload) {
  if (!config.alertWebhookUrl) return { attempted: false, ok: true, channel: "webhook" };

  const res = await fetch(config.alertWebhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    throw new Error(`webhook ${res.status}`);
  }
  return { attempted: true, ok: true, channel: "webhook" };
}

async function notifyTwilio(config, payload) {
  if (
    !config.twilioAccountSid ||
    !config.twilioAuthToken ||
    !config.twilioFromNumber ||
    !Array.isArray(config.alertSmsTo) ||
    config.alertSmsTo.length === 0
  ) {
    return { attempted: false, ok: true, channel: "sms" };
  }

  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${config.twilioAccountSid}/Messages.json`;
  const basic = Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString("base64");
  const body = toSmsBody(payload);

  for (const to of config.alertSmsTo) {
    const form = new URLSearchParams();
    form.set("To", to);
    form.set("From", config.twilioFromNumber);
    form.set("Body", body);

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: form.toString()
    });

    if (!res.ok) {
      throw new Error(`twilio ${res.status}`);
    }
  }

  return { attempted: true, ok: true, channel: "sms", recipients: config.alertSmsTo.length };
}

export async function notify(config, payload) {
  const outcomes = [];

  try {
    outcomes.push(await notifyWebhook(config, payload));
    outcomes.push(await notifyTwilio(config, payload));

    if (config.enableConsoleAlerts) {
      console.log("ALERT", JSON.stringify(payload));
    }

    return {
      ok: true,
      outcomes
    };
  } catch (error) {
    if (config.enableConsoleAlerts) {
      console.error("ALERT_FAILED", String(error), JSON.stringify(payload));
    }

    return {
      ok: false,
      outcomes,
      error: String(error)
    };
  }
}
