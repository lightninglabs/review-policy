// Best-effort Keybase failure alerting for operational errors.
//
// Sends a single concise message to a Keybase webhookbot endpoint when
// review-policy or review-policy/classify fails with an operational
// error (auth failure, GitHub/Anthropic API error, bad event payload).
// Never alerts on normal PR policy failures (missing approvals, etc.),
// and never masks the underlying error if the webhook itself fails.

const MAX_ALERT_ERROR_CHARS = 400;

export function buildRunUrl(env) {
  const server = String(env?.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/+$/, '');
  const repo = String(env?.GITHUB_REPOSITORY ?? '').trim();
  const runId = String(env?.GITHUB_RUN_ID ?? '').trim();
  if (!repo || !/^\d+$/.test(runId)) return null;
  return `${server}/${repo}/actions/runs/${runId}`;
}

export function formatAlertMessage({ source, repo, eventName, prNumber, owner, error, runUrl }) {
  const errText = String(error?.message ?? error ?? 'unknown error')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ALERT_ERROR_CHARS);
  const target = [repo || 'unknown repo', prNumber ? `#${prNumber}` : null, eventName ? `(${eventName})` : null]
    .filter(Boolean)
    .join(' ');
  const mention = owner ? ` ${owner.startsWith('@') ? owner : `@${owner}`}` : '';
  const lines = [
    `[ALERT] ${source} failed on ${target}${mention}`,
    `Error: ${errText}`,
  ];
  if (runUrl) lines.push(`Run: ${runUrl}`);
  return lines.join('\n');
}

export async function sendKeybaseAlert({ env = process.env, source, prNumber = null, error, fetch = globalThis.fetch, log = console.log } = {}) {
  const webhookUrl = String(env?.INPUT_KEYBASE_WEBHOOK_URL ?? '').trim();
  if (!webhookUrl) return { sent: false, reason: 'unconfigured' };
  log(`::add-mask::${webhookUrl}`);

  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    log('::warning::review-policy: keybase_webhook_url is not a valid URL; skipping alert');
    return { sent: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:') {
    log('::warning::review-policy: keybase_webhook_url must use https; skipping alert');
    return { sent: false, reason: 'insecure_url' };
  }

  const owner = String(env?.INPUT_ALERT_OWNER ?? '').trim() || null;
  const msg = formatAlertMessage({
    source,
    repo: env?.GITHUB_REPOSITORY,
    eventName: env?.GITHUB_EVENT_NAME,
    prNumber,
    owner,
    error,
    runUrl: buildRunUrl(env),
  });

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg }),
    });
    if (!res.ok) {
      log(`::warning::review-policy: Keybase alert failed with HTTP ${res.status}`);
      return { sent: false, status: res.status };
    }
    return { sent: true, status: res.status, msg };
  } catch (alertErr) {
    log(`::warning::review-policy: Keybase alert failed: ${alertErr?.message ?? alertErr}`);
    return { sent: false, reason: 'network_error' };
  }
}
