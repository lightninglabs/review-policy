import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { buildRunUrl, formatAlertMessage, sendKeybaseAlert } from '../src/alert.mjs';
import { run } from '../src/main.mjs';
import { runClassify } from '../src/classify.mjs';
import { fakeGitHub, API } from './fakegh.mjs';
import { README_CONFIG, HEAD, APP } from './fixtures.mjs';

const REPO = 'lightninglabs/lnd-test';
const WEBHOOK = 'https://bots.keybase.test/webhookbot/secret-token';
const ANTHROPIC_API = 'https://api.anthropic.test';
const { privateKey: KEY, publicKey: PUB } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const APP_CFG = { id: 6002788, slug: 'lightninglabs-review-policy', installationId: 42, publicKey: PUB };

function makeEventEnv(eventName, event, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rp-alert-'));
  const path = join(dir, 'event.json');
  writeFileSync(path, JSON.stringify(event));
  return {
    GITHUB_REPOSITORY: REPO,
    GITHUB_API_URL: API,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '123456',
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: path,
    INPUT_KEYBASE_WEBHOOK_URL: WEBHOOK,
    INPUT_ALERT_OWNER: 'saubyk',
    ...extra,
  };
}

describe('Keybase alert helpers', () => {
  test('buildRunUrl builds Actions run URL when run id is present', () => {
    assert.equal(
      buildRunUrl({ GITHUB_SERVER_URL: 'https://github.com/', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '99' }),
      `https://github.com/${REPO}/actions/runs/99`,
    );
    assert.equal(buildRunUrl({ GITHUB_REPOSITORY: REPO }), null);
  });

  test('formatAlertMessage formats target, owner mention, error, and run URL', () => {
    const msg = formatAlertMessage({
      source: 'review-policy',
      repo: REPO,
      eventName: 'pull_request_target',
      prNumber: 7,
      owner: 'saubyk',
      error: new Error('Anthropic API 529:\noverloaded'),
      runUrl: 'https://github.com/lightninglabs/lnd-test/actions/runs/99',
    });
    assert.match(msg, /^\[ALERT\] review-policy failed on lightninglabs\/lnd-test #7 \(pull_request_target\) @saubyk/);
    assert.match(msg, /Error: Anthropic API 529: overloaded/);
    assert.match(msg, /Run: https:\/\/github\.com\/lightninglabs\/lnd-test\/actions\/runs\/99/);
  });

  test('sendKeybaseAlert is a no-op when unconfigured', async () => {
    let called = false;
    const res = await sendKeybaseAlert({
      env: {},
      source: 'review-policy',
      error: new Error('boom'),
      fetch: async () => { called = true; return new Response('ok'); },
      log: () => {},
    });
    assert.equal(res.sent, false);
    assert.equal(res.reason, 'unconfigured');
    assert.equal(called, false);
  });

  test('sendKeybaseAlert rejects non-https URLs and masks the input', async () => {
    const logs = [];
    const res = await sendKeybaseAlert({
      env: { INPUT_KEYBASE_WEBHOOK_URL: 'http://insecure.example/hook' },
      source: 'review-policy',
      error: new Error('boom'),
      fetch: async () => { throw new Error('should not fetch'); },
      log: (m) => logs.push(m),
    });
    assert.equal(res.sent, false);
    assert.equal(res.reason, 'insecure_url');
    assert.ok(logs.some((l) => l === '::add-mask::http://insecure.example/hook'));
    assert.ok(logs.some((l) => l.includes('must use https')));
  });

  test('sendKeybaseAlert posts JSON {msg} and swallows webhook failures with a warning', async () => {
    const sent = [];
    const logs = [];
    const ok = await sendKeybaseAlert({
      env: { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '77', INPUT_KEYBASE_WEBHOOK_URL: WEBHOOK, INPUT_ALERT_OWNER: '@saubyk' },
      source: 'review-policy',
      prNumber: 12,
      error: new Error('token expired'),
      fetch: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body) });
        return new Response('ok', { status: 200 });
      },
      log: (m) => logs.push(m),
    });
    assert.equal(ok.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, WEBHOOK);
    assert.match(sent[0].body.msg, /@saubyk/);
    assert.match(sent[0].body.msg, /token expired/);
    assert.ok(logs.includes(`::add-mask::${WEBHOOK}`));

    const warnLogs = [];
    const failed = await sendKeybaseAlert({
      env: { GITHUB_REPOSITORY: REPO, INPUT_KEYBASE_WEBHOOK_URL: WEBHOOK },
      source: 'review-policy',
      error: new Error('boom'),
      fetch: async () => new Response('down', { status: 503 }),
      log: (m) => warnLogs.push(m),
    });
    assert.equal(failed.sent, false);
    assert.equal(failed.status, 503);
    assert.ok(warnLogs.some((l) => l.includes('HTTP 503')));
  });
});

describe('Keybase alert integration', () => {
  test('review-policy alerts on operational error and does NOT alert on normal PR policy FAIL', async () => {
    const alerts = [];
    const gh = fakeGitHub({
      repo: REPO,
      config: { master: README_CONFIG },
      permissions: { author: 'write' },
      prs: {
        7: {
          pull: { number: 7, user: { login: 'author' }, head: { sha: HEAD }, base: { ref: 'master' }, labels: [], changed_files: 1 },
          files: [{ filename: 'docs/a.md' }],
          reviews: [],
          timeline: [],
        },
      },
    });
    const fetch = async (href, init) => {
      if (href === WEBHOOK) {
        alerts.push(JSON.parse(init.body).msg);
        return new Response('ok', { status: 200 });
      }
      return gh.fetch(href, init);
    };

    // Normal policy failure ("needs severity") must NOT trigger an alert.
    const [r] = await run({
      env: makeEventEnv('pull_request_target', { pull_request: { number: 7 } }, { INPUT_TOKEN: 't0ken', INPUT_APP_LOGIN: APP }),
      fetch,
      log: () => {},
    });
    assert.equal(r.pass, false);
    assert.equal(alerts.length, 0);

    // Operational error (bad App private key) MUST trigger an alert and rethrow.
    await assert.rejects(
      run({
        env: makeEventEnv('pull_request_target', { pull_request: { number: 7 } }, { INPUT_APP_ID: '6002788', INPUT_PRIVATE_KEY: 'not-a-key' }),
        fetch,
        log: () => {},
      }),
      /PEM private key/,
    );
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /\[ALERT\] review-policy failed on lightninglabs\/lnd-test #7 .* @saubyk/);
    assert.match(alerts[0], /PEM private key/);
  });

  test('review-policy/classify alerts on Anthropic 529 while still clearing stale App labels', async () => {
    const alerts = [];
    const deleted = [];
    const gh = fakeGitHub({
      repo: REPO,
      app: APP_CFG,
      config: { master: README_CONFIG },
      permissions: { author: 'write' },
      prs: {
        7: {
          pull: {
            number: 7,
            title: 'fix',
            body: '',
            user: { login: 'author' },
            head: { sha: HEAD },
            base: { ref: 'master' },
            labels: [{ name: 'severity-low' }],
            changed_files: 1,
          },
          files: [{ filename: 'lnrpc/rpc.go', patch: '+x' }],
          reviews: [],
          timeline: [{ event: 'labeled', label: { name: 'severity-low' }, actor: { login: `${APP_CFG.slug}[bot]` } }],
        },
      },
    });
    const fetch = async (href, init) => {
      if (href === WEBHOOK) {
        alerts.push(JSON.parse(init.body).msg);
        return new Response('ok', { status: 200 });
      }
      if (href.startsWith(ANTHROPIC_API)) {
        return new Response('overloaded', { status: 529 });
      }
      if ((init?.method ?? 'GET') === 'DELETE' && href.includes('/labels/')) {
        deleted.push(href);
        return new Response(null, { status: 204 });
      }
      return gh.fetch(href, init);
    };

    await assert.rejects(
      runClassify({
        env: makeEventEnv('pull_request_target', { pull_request: { number: 7 } }, {
          INPUT_APP_ID: String(APP_CFG.id),
          INPUT_PRIVATE_KEY: KEY,
          INPUT_ANTHROPIC_API_KEY: 'sk-ant-test',
          INPUT_ANTHROPIC_API_URL: ANTHROPIC_API,
        }),
        fetch,
        log: () => {},
      }),
      /Anthropic API 529/,
    );
    assert.equal(deleted.length, 1);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /\[ALERT\] review-policy\/classify failed on lightninglabs\/lnd-test #7 .* @saubyk/);
    assert.match(alerts[0], /Anthropic API 529/);
  });
});
