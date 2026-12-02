// Best-effort notification to HQ (Kenny's command center) about a new lead.
// Never throws, never logs the key or response bodies.

const MAX_RETRY_AFTER_MS = 10000;
const DEFAULT_TIMEOUT_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayFor(response, fallbackMs) {
  const header = response && response.headers && response.headers.get('retry-after');
  const seconds = header === null || header === undefined || header === '' ? NaN : Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  return fallbackMs;
}

async function notifyHq(lead, {
  url = process.env.HQ_WEBHOOK_URL,
  key = process.env.HQ_WEBHOOK_KEY,
  fetchImpl = fetch,
  retryDelayMs = 2000,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  try {
    if (!url || !key) {
      return 'skipped';
    }

    const body = JSON.stringify({
      name: lead.name,
      company: lead.company,
      phone: lead.phone,
      email: lead.email,
      source: lead.source,
      text_consent: lead.text_consent === 1 || lead.text_consent === true,
      leadflow_id: lead.id
    });
    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body
    };

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let response = null;
      try {
        // Give up on an attempt that HQ never answers, so a hung HQ can't pile up open requests.
        response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        if (attempt === 2) {
          console.warn(`HQ webhook failed: network error (${error && error.code ? error.code : 'unknown'}).`);
          return 'failed';
        }
        await sleep(retryDelayMs);
        continue;
      }

      if (response.status >= 200 && response.status < 300) {
        return 'sent';
      }

      if (response.status >= 500) {
        if (attempt === 2) {
          console.warn(`HQ webhook failed: HQ answered ${response.status} twice.`);
          return 'failed';
        }
        await sleep(retryDelayFor(response, retryDelayMs));
        continue;
      }

      console.warn(
        response.status === 409
          ? 'HQ webhook not sent: HQ is not configured for LeadFlow (409).'
          : `HQ webhook rejected with status ${response.status}; not retrying.`
      );
      return 'failed';
    }
    return 'failed';
  } catch (error) {
    return 'failed';
  }
}

module.exports = { notifyHq };
