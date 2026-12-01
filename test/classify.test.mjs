import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import {
  DEFAULT_MODEL,
  buildClassifierPrompt,
  computePathFloor,
  findTrustedOverride,
  hasTrustedTrigger,
  parseClassification,
  runClassify,
} from '../src/classify.mjs';
import { CLASSIFY_APP_PERMISSIONS } from '../src/app.mjs';
import { fakeGitHub, API } from './fakegh.mjs';
import { config, README_CONFIG, HEAD } from './fixtures.mjs';

const REPO = 'lightninglabs/lnd-test';
const ANTHROPIC_API = 'https://api.anthropic.test';
const { privateKey: KEY, publicKey: PUB } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const APP_CFG = { id: 6002788, slug: 'lightninglabs-review-policy', installationId: 42, publicKey: PUB };
const quiet = () => {};

function makeEnv(eventName, event, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rp-cls-'));
  const path = join(dir, 'event.json');
  writeFileSync(path, JSON.stringify(event));
  return {
    GITHUB_REPOSITORY: REPO,
    GITHUB_API_URL: API,
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: path,
    INPUT_APP_ID: String(APP_CFG.id),
    INPUT_PRIVATE_KEY: KEY,
    INPUT_ANTHROPIC_API_KEY: 'sk-ant-test',
    INPUT_ANTHROPIC_API_URL: ANTHROPIC_API,
    GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
    ...extra,
  };
}

function makeWorld({ pr = {}, files = [{ filename: 'lnrpc/rpc.go', patch: '+// comment' }], timeline = [], permissions = { author: 'write', maint1: 'write' }, llmResponse = { severity: 'low', reason: 'comment only' } } = {}) {
  const labels = (pr.labels ?? []).map((name) => (typeof name === 'string' ? { name } : name));
  const state = {
    repo: REPO,
    app: APP_CFG,
    config: { master: README_CONFIG },
    permissions,
    prs: {
      7: {
        pull: {
          number: 7,
          title: pr.title ?? 'docs: tweak comment',
          body: pr.body ?? 'Minor cleanup',
          user: { login: pr.author ?? 'author' },
          head: { sha: HEAD },
          base: { ref: 'master' },
          labels,
          changed_files: files.length,
        },
        files,
        reviews: [],
        timeline,
      },
    },
  };
  const gh = fakeGitHub(state);
  const labelOps = [];
  const llmCalls = [];

  async function fetch(href, init) {
    const url = new URL(href);
    const method = init?.method ?? 'GET';
    if (href.startsWith(ANTHROPIC_API)) {
      const body = JSON.parse(init.body);
      llmCalls.push({ url: href, headers: init.headers, body });
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(llmResponse) }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const addMatch = method === 'POST' && new RegExp(`^/repos/${REPO}/issues/(\\d+)/labels$`).exec(url.pathname);
    if (addMatch) {
      const body = JSON.parse(init.body);
      labelOps.push({ op: 'add', labels: body.labels });
      return new Response(JSON.stringify(body.labels.map((name) => ({ name }))), { status: 200 });
    }
    const delMatch = method === 'DELETE' && new RegExp(`^/repos/${REPO}/issues/(\\d+)/labels/(.+)$`).exec(url.pathname);
    if (delMatch) {
      labelOps.push({ op: 'delete', label: decodeURIComponent(delMatch[2]) });
      return new Response(null, { status: 204 });
    }
    return gh.fetch(href, init);
  }

  return { gh, fetch, labelOps, llmCalls, state };
}

describe('classify pure helpers', () => {
  test('computePathFloor finds highest floor', () => {
    const r = computePathFloor(config, [{ filename: 'htlcswitch/a.go' }, { filename: 'sqldb/b.go' }]);
    assert.equal(r.floorSeverity, 'critical');
    assert.deepEqual(r.flooredPaths, ['htlcswitch/a.go', 'sqldb/b.go']);
  });

  test('parseClassification parses plain and fenced JSON', () => {
    assert.deepEqual(parseClassification('{"severity":"HIGH","reason":"touches HTLCs"}'), {
      severity: 'high',
      reason: 'touches HTLCs',
    });
    assert.deepEqual(parseClassification('```json\n{"severity": "low", "reason": "docs"}\n```'), {
      severity: 'low',
      reason: 'docs',
    });
    assert.throws(() => parseClassification('{"severity":"extreme"}'), /invalid severity/);
    assert.throws(() => parseClassification('not json'), /JSON object/);
  });

  test('findTrustedOverride ignores author and non-write actors', () => {
    const perms = { maint1: 'write', reader: 'read', author: 'write' };
    const tl = [
      { event: 'labeled', label: 'severity-override-low', actor: 'author' },
      { event: 'labeled', label: 'severity-override-medium', actor: 'reader' },
      { event: 'labeled', label: 'severity-override-high', actor: 'maint1' },
    ];
    assert.equal(
      findTrustedOverride(['severity-override-low', 'severity-override-medium', 'severity-override-high'], tl, 'author', perms),
      'high',
    );
  });

  test('hasTrustedTrigger requires write maintainer other than author', () => {
    const perms = { maint1: 'write', author: 'read' };
    assert.equal(
      hasTrustedTrigger(['severity-check'], [{ event: 'labeled', label: 'severity-check', actor: 'author' }], 'severity-check', 'author', perms),
      false,
    );
    assert.equal(
      hasTrustedTrigger(['severity-check'], [{ event: 'labeled', label: 'severity-check', actor: 'maint1' }], 'severity-check', 'author', perms),
      true,
    );
  });

  test('buildClassifierPrompt includes rubric and untrusted delimiters', () => {
    const p = buildClassifierPrompt({ title: 'fix', body: 'desc', files: [{ filename: 'a.go', patch: '+x' }], floorSeverity: 'high' });
    assert.match(p, /Deterministic path floor on this PR: HIGH/);
    assert.match(p, /<untrusted_pr_title>/);
    assert.match(p, /<untrusted_diff>/);
  });
});

describe('runClassify end-to-end', () => {
  test('trusted author runs claude-opus-5-5, refines upward, and mints least-privilege token', async () => {
    const w = makeWorld({ llmResponse: { severity: 'medium', reason: 'changes RPC output' } });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'medium');
    assert.equal(res.source, 'llm');
    assert.equal(w.llmCalls.length, 1);
    assert.equal(w.llmCalls[0].body.model, DEFAULT_MODEL);
    assert.deepEqual(w.labelOps, [{ op: 'add', labels: ['severity-medium'] }]);
    assert.deepEqual(w.state.tokenRequests[0].permissions, CLASSIFY_APP_PERMISSIONS);
    assert.equal(w.gh.revoked.size, 1);
  });

  test('LLM cannot downgrade below deterministic path floor', async () => {
    const w = makeWorld({
      files: [{ filename: 'htlcswitch/switch.go', patch: '+// typo' }],
      llmResponse: { severity: 'low', reason: 'comment only' },
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'high');
    assert.equal(res.source, 'floor');
    assert.equal(w.llmCalls.length, 1);
    assert.deepEqual(w.labelOps, [{ op: 'add', labels: ['severity-high'] }]);
  });

  test('CRITICAL path floor skips LLM call completely', async () => {
    const w = makeWorld({
      files: [{ filename: 'sqldb/mig.sql', patch: '+ALTER TABLE ...' }],
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'critical');
    assert.equal(res.source, 'floor');
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, [{ op: 'add', labels: ['severity-critical'] }]);
  });

  test('external author without trigger skips LLM when no floor', async () => {
    const w = makeWorld({ pr: { author: 'outsider' } });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.skipped, true);
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, []);
  });

  test('external author without trigger still gets deterministic floor', async () => {
    const w = makeWorld({
      pr: { author: 'outsider' },
      files: [{ filename: 'routing/router.go', patch: '+x' }],
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'high');
    assert.equal(res.source, 'floor');
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, [{ op: 'add', labels: ['severity-high'] }]);
  });

  test('external author with maintainer severity-check trigger runs LLM and removes trigger', async () => {
    const w = makeWorld({
      pr: { author: 'outsider', labels: ['severity-check', 'severity-low'] },
      timeline: [{ event: 'labeled', label: { name: 'severity-check' }, actor: { login: 'maint1' } }],
      llmResponse: { severity: 'medium', reason: 'updates CLI flags' },
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'medium');
    assert.equal(res.source, 'llm');
    assert.equal(w.llmCalls.length, 1);
    assert.deepEqual(w.labelOps, [
      { op: 'delete', label: 'severity-check' },
      { op: 'delete', label: 'severity-low' },
      { op: 'add', labels: ['severity-medium'] },
    ]);
  });

  test('maintainer severity-override-* skips LLM and respects path floor', async () => {
    const w = makeWorld({
      pr: { labels: ['severity-override-low'] },
      files: [{ filename: 'htlcswitch/a.go', patch: '+x' }],
      timeline: [{ event: 'labeled', label: { name: 'severity-override-low' }, actor: { login: 'maint1' } }],
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'high');
    assert.equal(res.source, 'override');
    assert.equal(w.llmCalls.length, 0);
  });

  test('skip-severity-check is a clean no-op', async () => {
    const w = makeWorld({ pr: { labels: ['skip-severity-check'] } });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.skipped, true);
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, []);
  });
});
