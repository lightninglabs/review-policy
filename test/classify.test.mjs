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
  findTrustedSeverity,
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
const APP_BOT = `${APP_CFG.slug}[bot]`;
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

function makeWorld({
  pr = {},
  files = [{ filename: 'lnrpc/rpc.go', patch: '+// comment' }],
  changedFiles,
  timeline = [],
  permissions = { author: 'write', maint1: 'write' },
  llmResponse = { severity: 'low', reason: 'comment only' },
  stopReason = 'end_turn',
  llmStatus = 200,
} = {}) {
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
          changed_files: changedFiles ?? files.length,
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
      if (llmStatus !== 200) {
        return new Response('overloaded', { status: llmStatus });
      }
      return new Response(
        JSON.stringify({
          stop_reason: stopReason,
          content: [{ type: 'text', text: JSON.stringify(llmResponse) }],
        }),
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

  test('findTrustedSeverity returns highest maintainer-applied severity-* label', () => {
    const perms = { maint1: 'write', author: 'write' };
    const tl = [
      { event: 'labeled', label: 'severity-low', actor: APP_BOT },
      { event: 'labeled', label: 'severity-critical', actor: 'maint1' },
    ];
    assert.equal(findTrustedSeverity(['severity-low', 'severity-critical'], tl, 'author', perms), 'critical');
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

  test('buildClassifierPrompt includes rubric, untrusted delimiters, and tracks incomplete diffs', () => {
    const ok = buildClassifierPrompt({ title: 'fix', body: 'desc', files: [{ filename: 'a.go', patch: '+x' }], filesTotal: 1, floorSeverity: 'high' });
    assert.equal(ok.diffIncomplete, false);
    assert.match(ok.prompt, /Deterministic path floor on this PR: HIGH/);
    assert.match(ok.prompt, /<untrusted_pr_title>/);
    assert.match(ok.prompt, /<untrusted_changed_files>/);
    assert.match(ok.prompt, /<untrusted_diff>/);

    const missingPatch = buildClassifierPrompt({ title: 'bin', body: '', files: [{ filename: 'a.bin' }], filesTotal: 1, floorSeverity: null });
    assert.equal(missingPatch.diffIncomplete, true);

    const missingFiles = buildClassifierPrompt({ title: 'huge', body: '', files: [{ filename: 'a.go', patch: '+x' }], filesTotal: 3001, floorSeverity: null });
    assert.equal(missingFiles.diffIncomplete, true);
  });
});

describe('runClassify end-to-end', () => {
  test('trusted author runs claude-opus-5-5 with valid Opus 5.5 request body and least-privilege token', async () => {
    const w = makeWorld({ llmResponse: { severity: 'medium', reason: 'changes RPC output' } });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'medium');
    assert.equal(res.source, 'llm');
    assert.equal(w.llmCalls.length, 1);
    const req = w.llmCalls[0].body;
    assert.equal(req.model, DEFAULT_MODEL);
    assert.equal('temperature' in req, false);
    assert.equal('top_p' in req, false);
    assert.equal('top_k' in req, false);
    assert.ok(req.max_tokens >= 4096);
    assert.equal(req.output_config?.effort, 'low');
    assert.equal(req.output_config?.format?.type, 'json_schema');
    assert.deepEqual(w.labelOps, [{ op: 'add', labels: ['severity-medium'] }]);
    assert.deepEqual(w.state.tokenRequests[0].permissions, CLASSIFY_APP_PERMISSIONS);
    assert.equal(w.gh.revoked.size, 1);
  });

  test('rejects truncated or refused Anthropic responses clearly', async () => {
    for (const stopReason of ['max_tokens', 'refusal']) {
      const w = makeWorld({ stopReason });
      await assert.rejects(
        runClassify({
          env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
          fetch: w.fetch,
          log: quiet,
        }),
        new RegExp(`stop_reason="${stopReason}"`),
      );
    }
  });

  test('clears stale App severity-low when Anthropic fails (529), preserving maintainer labels', async () => {
    const w = makeWorld({
      pr: { labels: ['severity-low', 'severity-medium'] },
      timeline: [
        { event: 'labeled', label: { name: 'severity-low' }, actor: { login: APP_BOT } },
        { event: 'labeled', label: { name: 'severity-medium' }, actor: { login: 'maint1' } },
      ],
      llmStatus: 529,
    });
    await assert.rejects(
      runClassify({
        env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
        fetch: w.fetch,
        log: quiet,
      }),
      /Anthropic API 529/,
    );
    assert.deepEqual(w.labelOps, [{ op: 'delete', label: 'severity-low' }]);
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

  test('maintainer-applied severity-critical is never removed or lowered by LLM', async () => {
    const w = makeWorld({
      pr: { labels: ['severity-critical'] },
      timeline: [{ event: 'labeled', label: { name: 'severity-critical' }, actor: { login: 'maint1' } }],
      llmResponse: { severity: 'low', reason: 'looks minor' },
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'critical');
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, []);
  });

  test('maintainer-applied severity-high is preserved when LLM returns low', async () => {
    const w = makeWorld({
      pr: { labels: ['severity-high'] },
      timeline: [{ event: 'labeled', label: { name: 'severity-high' }, actor: { login: 'maint1' } }],
      llmResponse: { severity: 'low', reason: 'looks minor' },
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'high');
    assert.equal(res.source, 'maintainer');
    assert.deepEqual(w.labelOps, []);
  });

  test('external author push without trigger clears stale App severity-low', async () => {
    const w = makeWorld({
      pr: { author: 'outsider', labels: ['severity-low'] },
      timeline: [{ event: 'labeled', label: { name: 'severity-low' }, actor: { login: APP_BOT } }],
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.skipped, true);
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, [{ op: 'delete', label: 'severity-low' }]);
  });

  test('external author push without trigger and non-critical floor clears stale App severity-critical instead of lowering to high', async () => {
    const w = makeWorld({
      pr: { author: 'outsider', labels: ['severity-critical'] },
      files: [{ filename: 'routing/router.go', patch: '+x' }],
      timeline: [{ event: 'labeled', label: { name: 'severity-critical' }, actor: { login: APP_BOT } }],
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.skipped, true);
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, [{ op: 'delete', label: 'severity-critical' }]);
  });

  test('external author push without trigger preserves maintainer-applied severity-* label', async () => {
    const w = makeWorld({
      pr: { author: 'outsider', labels: ['severity-medium'] },
      timeline: [{ event: 'labeled', label: { name: 'severity-medium' }, actor: { login: 'maint1' } }],
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.skipped, true);
    assert.equal(w.llmCalls.length, 0);
    assert.deepEqual(w.labelOps, []);
  });

  test('external author with maintainer severity-check trigger runs LLM, replaces App label, and removes trigger', async () => {
    const w = makeWorld({
      pr: { author: 'outsider', labels: ['severity-check', 'severity-low'] },
      timeline: [
        { event: 'labeled', label: { name: 'severity-low' }, actor: { login: APP_BOT } },
        { event: 'labeled', label: { name: 'severity-check' }, actor: { login: 'maint1' } },
      ],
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

  test('incomplete diff clamps LLM low rating up to medium', async () => {
    const w = makeWorld({
      files: [{ filename: 'lnrpc/large.go' }],
      llmResponse: { severity: 'low', reason: 'looks minor' },
    });
    const res = await runClassify({
      env: makeEnv('pull_request_target', { pull_request: { number: 7 } }),
      fetch: w.fetch,
      log: quiet,
    });
    assert.equal(res.severity, 'medium');
    assert.equal(res.source, 'llm-clamped');
    assert.equal(res.diffIncomplete, true);
    assert.deepEqual(w.labelOps, [{ op: 'add', labels: ['severity-medium'] }]);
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
