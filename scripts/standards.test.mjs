import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { coversTag, createChecks, formatReport, releasePleaseProblems, runChecks } from './drift.mjs';
import { createRequest } from './github.mjs';
import { parseReleases, setTitles } from './release-result.mjs';
import { parseLabels } from './labels.mjs';
import { isBreaking, isValidTitle, labelBreaking } from './pr-standards.mjs';

// Inside a Git hook these would point the temporary repositories at this one.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const labels = parseLabels(read('labels.yml'));

test('accepts Conventional Commit titles only', () => {
  for (const title of ['fix(server): reject tokens', 'feat!: drop API', 'chore(main): release api 1.2.3']) {
    assert.ok(isValidTitle(title), title);
  }
  for (const title of ['Update things', 'fix:missing space', 'Fix: case', 'fix(a b): x', 'fix: ', 'fix: a\nb']) {
    assert.ok(!isValidTitle(title), title);
  }
});

test('detects breaking changes, but not in quoted upstream release notes', () => {
  const pull = (title, body, login = 'someone') => ({ title, body, user: { login } });
  assert.ok(isBreaking(pull('refactor(api)!: replace protocol', null)));
  assert.ok(isBreaking(pull('fix: x', 'Text\r\n\r\nBREAKING CHANGE: new format\r\n')));
  assert.ok(!isBreaking(pull('fix: wow!', 'No BREAKING CHANGE: here')));
  assert.ok(!isBreaking(pull('fix(deps): x', 'BREAKING CHANGE: upstream', 'renovate[bot]')));
  assert.ok(isBreaking(pull('fix(deps)!: x', '', 'renovate[bot]')));
});

test('labels once and only gives a notice with a read-only token', async () => {
  const calls = [];
  const respond = (status) =>
    createRequest('token', {
      fetchImpl: async (url, { body }) => {
        calls.push([new URL(url).pathname, JSON.parse(body)]);
        return new Response('[]', { status });
      },
    });
  const pull = {
    number: 5,
    title: 'feat!: x',
    body: '',
    labels: [],
    user: { login: 'someone' },
    head: { repo: { full_name: 'org/a' } },
  };
  await labelBreaking(respond(200), 'org/a', pull);
  assert.deepEqual(calls, [['/repos/org/a/issues/5/labels', { labels: ['breaking-change'] }]]);
  await labelBreaking(respond(200), 'org/a', { ...pull, labels: [{ name: 'breaking-change' }] });
  assert.equal(calls.length, 1);
  const fork = { ...pull, head: { repo: { full_name: 'other/a' } } };
  const dependabot = { ...pull, user: { login: 'dependabot[bot]' } };
  assert.match(await labelBreaking(respond(403), 'org/a', fork), /^::notice::/);
  assert.match(await labelBreaking(respond(403), 'org/a', dependabot), /^::notice::/);
  // A rate limit is also a 403 and must not look like success.
  await assert.rejects(labelBreaking(respond(403), 'org/a', pull), /HTTP 403/);
  await assert.rejects(labelBreaking(respond(500), 'org/a', pull), /HTTP 500/);
});

const file = (value) => ({ content: Buffer.from(JSON.stringify(value)).toString('base64') });
const release = (tag, extra) => ({ tag_name: tag, name: tag, draft: false, prerelease: false, immutable: true, ...extra });
const mergeSettings = (changes) => ({
  data: {
    repository: {
      squashMergeAllowed: true,
      mergeCommitAllowed: false,
      rebaseMergeAllowed: false,
      squashMergeCommitTitle: 'PR_TITLE',
      ...changes,
    },
  },
});
const NOW = Date.parse('2027-01-31T00:00:00Z');
/** API responses of a repository that meets every check. */
const compliant = () => ({
  '/repos/org/a': { default_branch: 'main' },
  '/graphql': mergeSettings({}),
  '/repos/org/a/contents/': [{ name: 'release-please-config.json' }],
  '/repos/org/a/contents/renovate.json': file({ extends: ['local>Heey-Global/.github'] }),
  '/repos/org/a/contents/release-please-config.json': file({
    packages: { 'apps/api': { component: 'api' }, 'apps/web': { component: 'web' } },
  }),
  '/repos/org/a/labels': labels,
  '/repos/org/a/pulls': [{ number: 9, user: { login: 'renovate[bot]' }, labels: [{ name: 'dependencies' }] }],
  '/repos/org/a/issues': [productionPull(8, new Date(NOW - 86_400_000).toISOString())],
  '/repos/org/a/pulls/8': mergedBy(8, 'User'),
  '/repos/org/a/releases': [release('web-v1.0.0'), release('api-v1.9.0'), release('api-v1.10.0')],
  '/repos/org/a/releases/latest': release('api-v1.10.0'),
  '/repos/org/a/rulesets': [{ id: 1, target: 'tag', enforcement: 'active' }],
  '/repos/org/a/rulesets/1': {
    rules: [{ type: 'deletion' }, { type: 'update' }],
    conditions: { ref_name: { include: ['refs/tags/v*', 'refs/tags/*-v*'], exclude: [] } },
  },
  '/repos/org/a/rules/branches/main': [
    { type: 'workflows', parameters: { workflows: [{ path: '.github/workflows/digest-age-check.yml' }] } },
  ],
  '/repos/Heey-Global/.github/releases': [
    release('v1.0.0', { published_at: '2026-12-01T00:00:00Z' }),
    release('v1.1.0', { published_at: '2027-01-01T00:00:00Z' }),
  ],
  '/repos/Heey-Global/.github/commits/v1.1.0': { sha: 'abc' },
});

const productionPull = (number, mergedAt) => ({ number, pull_request: { merged_at: mergedAt } });
const mergedBy = (number, type, login = 'renovate[bot]') => ({ number, merged_by: type && { type, login } });

/** Runs all checks; a number in `changes` is answered as that HTTP status. */
async function check(changes = {}, { exceptions, latestComponent = 'api' } = {}) {
  const responses = { ...compliant(), ...changes };
  const request = createRequest('token', {
    fetchImpl: async (url, { method, body }) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/issues')) {
        assert.deepEqual([searchParams.get('labels'), searchParams.get('state')], ['production', 'closed']);
        assert.ok(Date.parse(searchParams.get('since')) < NOW);
      }
      assert.ok(!url.slice(url.indexOf('?') + 1).includes('?'), `malformed query: ${url}`);
      if (pathname === '/graphql') assert.match(JSON.parse(body).query, /^query /);
      else assert.equal(method, 'GET', 'the report must stay read-only');
      const response = responses[pathname] ?? 404;
      if (Array.isArray(response) && searchParams.has('page')) {
        const end = Number(searchParams.get('page')) * 100;
        return new Response(JSON.stringify(response.slice(end - 100, end)));
      }
      return typeof response === 'number'
        ? new Response('{}', { status: response })
        : new Response(JSON.stringify(response));
    },
  });
  const checks = createChecks({ request, repository: 'org/a', labels, workflowSha: 'abc', latestComponent, now: NOW });
  const results = await runChecks(checks, exceptions);
  return { results, status: Object.fromEntries(results.map((r) => [r.check, r.status])) };
}

test('a compliant repository passes every check', async () => {
  const { results } = await check();
  assert.deepEqual(results.filter(({ status }) => status !== 'ok'), []);
  assert.equal(results.length, 13);
});

test('each deviation is reported by its own check only', async () => {
  const cases = {
    'renovate-preset': { '/repos/org/a/contents/renovate.json': file({ extends: ['config:recommended'] }) },
    'package-version': { '/repos/Heey-Global/.github/commits/v1.1.0': { sha: 'def' } },
    labels: { '/repos/org/a/labels': labels.slice(1) },
    'bot-labels': { '/repos/org/a/pulls': [{ number: 9, user: { login: 'renovate[bot]' }, labels: [] }] },
    'release-tags': {
      '/repos/org/a/releases': [release('1.2.3'), release('web-v1.0.0'), release('api-v1.10.0')],
    },
    'release-titles': {
      '/repos/org/a/releases': [release('web-v1.0.0'), release('api-v1.10.0', { name: 'api: v1.10.0' })],
    },
    'immutable-releases': {
      '/repos/org/a/releases': [release('web-v1.0.0', { immutable: false }), release('api-v1.10.0')],
    },
    latest: { '/repos/org/a/releases/latest': release('web-v1.0.0') },
    'squash-merge': { '/graphql': mergeSettings({ squashMergeCommitTitle: 'COMMIT_OR_PR_TITLE' }) },
    'tag-protection': { '/repos/org/a/rulesets': [{ id: 1, target: 'tag', enforcement: 'evaluate' }] },
    'digest-age': { '/repos/org/a/rules/branches/main': [] },
    'production-approval': { '/repos/org/a/pulls/8': mergedBy(8, 'Bot') },
    'release-please': {
      '/repos/org/a/contents/release-please-config.json': file({
        packages: { '.': { component: 'server', 'include-component-in-tag': false }, web: { component: 'web' } },
      }),
    },
  };
  for (const [name, changes] of Object.entries(cases)) {
    const { results } = await check(changes);
    assert.deepEqual(results.filter(({ status }) => status !== 'ok').map((r) => [r.check, r.status]), [[name, 'drift']]);
  }
  assert.deepEqual(Object.keys(cases).sort(), Object.keys((await check()).status).sort());
});

test('production approval covers every production merge of the last week', async () => {
  const daysAgo = (days) => new Date(NOW - days * 86_400_000).toISOString();
  const status = async (issues, seven = 'Bot', login) =>
    (
      await check({ '/repos/org/a/issues': issues, '/repos/org/a/pulls/7': mergedBy(7, seven, login) })
    ).status['production-approval'];
  // A later merge by a person must not hide an earlier one by a bot.
  assert.equal(await status([productionPull(8, daysAgo(1)), productionPull(7, daysAgo(2))]), 'drift');
  assert.equal(await status([productionPull(8, daysAgo(1)), productionPull(7, daysAgo(8))]), 'ok');
  assert.equal(await status([productionPull(7, daysAgo(1))], null), 'unknown');
  // A person merging in Verity appears as its app, unlike any other bot.
  assert.equal(await status([productionPull(7, daysAgo(1))], 'Bot', 'verity-fcgzv6b1[bot]'), 'ok');
  // Closed without a merge, or a project that only builds images.
  assert.equal(await status([productionPull(7, null)]), 'not applicable');
  assert.equal(await status([]), 'not applicable');
});

test('unreadable data is unknown and never passes', async () => {
  const denied = Object.fromEntries(Object.keys(compliant()).map((path) => [path, 403]));
  const { results } = await check(denied);
  assert.ok(results.every(({ status }) => status === 'unknown'), JSON.stringify(results));
  assert.equal((await check({ '/graphql': { data: null, errors: [{}] } })).status['squash-merge'], 'unknown');
});

test('the update window covers one missed package version, not older ones', async () => {
  const status = async (shas) =>
    (
      await check({
        '/repos/Heey-Global/.github/releases': [
          release('v1.2.0', { published_at: '2027-01-28T00:00:00Z' }),
          release('v1.1.0', { published_at: '2027-01-10T00:00:00Z' }),
          release('v1.0.0', { published_at: '2027-01-01T00:00:00Z' }),
        ],
        ...Object.fromEntries(
          ['v1.2.0', 'v1.1.0', 'v1.0.0'].map((tag, i) => [
            `/repos/Heey-Global/.github/commits/${tag}`,
            { sha: shas[i] },
          ]),
        ),
      })
    ).status['package-version'];
  assert.equal(await status(['abc', 'x', 'x']), 'ok');
  assert.equal(await status(['x', 'abc', 'x']), 'ok');
  assert.equal(await status(['x', 'x', 'abc']), 'drift');
});

test('exceptions need a known check and a reason', async () => {
  const changes = { '/repos/org/a/rulesets': [] };
  const accepted = await check(changes, { exceptions: 'tag-protection: planned\nlabels: old\n' });
  assert.equal(accepted.status['tag-protection'], 'exception');
  assert.match(formatReport(accepted.results), /Reason: planned/);
  assert.match(accepted.results.find((r) => r.check === 'labels').detail, /no longer needed/);
  // Read by the pull request check, so the drift report must not call it invalid.
  const shared = await check(changes, { exceptions: 'lockfiles: uses Yarn' });
  assert.ok(!shared.results.some((r) => r.check === 'exceptions'));
  const invalid = await check(changes, { exceptions: 'tag-protection:\ntypo: reason' });
  assert.equal(invalid.status['tag-protection'], 'drift');
  assert.equal(invalid.results.filter((r) => r.check === 'exceptions').length, 2);
});

test('finds a component whose newest release is beyond the first page', async () => {
  const many = Array.from({ length: 120 }, (_, i) => release(`web-v1.${i}.0`));
  const { status } = await check({
    '/repos/org/a/releases': [...many, release('api-v1.10.0', { name: 'old title' })],
  });
  assert.equal(status.latest, 'ok');
  assert.equal(status['release-titles'], 'drift');
});

test('tag protection may be broader or split across rulesets', async () => {
  const ruleset = (type, include, exclude = []) => ({
    rules: [{ type }],
    conditions: { ref_name: { include, exclude } },
  });
  const status = async (update) =>
    (
      await check({
        '/repos/org/a/rulesets': [1, 2].map((id) => ({ id, target: 'tag', enforcement: 'active' })),
        '/repos/org/a/rulesets/1': ruleset('deletion', ['~ALL']),
        '/repos/org/a/rulesets/2': update,
      })
    ).status['tag-protection'];
  assert.equal(await status(ruleset('update', ['refs/tags/*'])), 'ok');
  assert.equal(await status(ruleset('update', ['refs/tags/api-v*'])), 'drift');
  assert.equal(await status(ruleset('update', ['~ALL'], ['refs/tags/web-*'])), 'drift');
  assert.equal(await status(ruleset('update', ['refs/tags/**/*'])), 'ok');
  assert.ok(!coversTag({ include: ['refs/tags/v1.2*'] }, 'v1x2'));
  assert.ok(!coversTag({ include: ['~ALL'], exclude: ['refs/tags/**/*'] }, 'v1.2.3'));
});

test('a JSON5 Renovate configuration is unknown, not missing', async () => {
  const { status } = await check({
    '/repos/org/a/contents/renovate.json': 404,
    '/repos/org/a/contents/renovate.json5': file({}),
  });
  assert.equal(status['renovate-preset'], 'unknown');
});

test('several components need a declared latest component', async () => {
  assert.equal((await check({}, { latestComponent: '' })).status.latest, 'drift');
  assert.equal((await check({}, { latestComponent: 'none' })).status.latest, 'not applicable');
});

test('single packages use plain tags, also across several configs', () => {
  const plain = { packages: { '.': { 'package-name': 'app', 'include-component-in-tag': false } } };
  assert.deepEqual(releasePleaseProblems([plain]), []);
  assert.equal(releasePleaseProblems([plain, { packages: { web: { component: 'web' } } }]).length, 1);
  assert.equal(releasePleaseProblems([{ packages: { '.': {} } }]).length, 1);
});

test('the Renovate preset uses labels that exist in labels.yml', () => {
  const preset = JSON.parse(read('default.json'));
  assert.deepEqual(preset.addLabels, ['dependencies']);
  assert.deepEqual(preset.vulnerabilityAlerts.addLabels, ['security']);
  assert.equal(preset.semanticCommits, 'enabled');
  const names = labels.map(({ name }) => name);
  for (const name of [...preset.addLabels, ...preset.vulnerabilityAlerts.addLabels, 'breaking-change', 'production']) {
    assert.ok(names.includes(name), name);
  }
});

test('the Renovate preset proposes security updates from both sources without a wait', () => {
  const preset = JSON.parse(read('default.json'));
  // Off by default in Renovate: dropping it would only mean fewer pull requests.
  assert.equal(preset.osvVulnerabilityAlerts, true);
  assert.equal(preset.vulnerabilityAlerts.minimumReleaseAge, '0 days');
  // Without it a repository's nightly merge window also delays green security updates.
  assert.deepEqual(preset.vulnerabilityAlerts.automergeSchedule, ['at any time']);
});

test('the Renovate preset types shipped lockfile updates as fix', () => {
  const { packageRules } = JSON.parse(read('default.json'));
  const fixes = packageRules.filter((rule) => rule.semanticCommitType === 'fix');
  // config:recommended types these as chore, and no release would contain them.
  const lockfile = fixes.find((rule) => rule.matchJsonata?.includes('isLockfileUpdate = true'));
  assert.ok(lockfile.matchDepTypes.includes('dependencies'));
  assert.ok(!lockfile.matchDepTypes.includes('devDependencies'));
  assert.ok(fixes.some((rule) => rule.matchUpdateTypes?.includes('lockFileMaintenance')));
});

test('the Renovate preset never merges our own images automatically', () => {
  const { packageRules } = JSON.parse(read('default.json'));
  const automerge = packageRules.findIndex((rule) => rule.automerge === true);
  const own = packageRules.findIndex((rule) => rule.automerge === false);
  // Later rules win, so the exemption must follow the general rule.
  assert.ok(automerge >= 0 && own > automerge);
  assert.ok(!packageRules[automerge].matchUpdateTypes.includes('major'));
  assert.equal(packageRules[automerge].platformAutomerge, false);
  // Without a lockfile Renovate compares the range itself.
  const unstable = new RegExp(packageRules[automerge].matchCurrentVersion.slice(2, -1));
  for (const version of ['0.8.1', 'v0.3.0', '^0.5.0', '>= 0.2.0', 'v0', '0-alpine']) assert.match(version, unstable);
  for (const version of ['1.0.2', '^10.0.1', '26-slim']) assert.doesNotMatch(version, unstable);
  const pattern = new RegExp(packageRules[own].matchPackageNames[0].slice(1, -1));
  assert.match('ghcr.io/heey-global/in-case', pattern);
  assert.doesNotMatch('node', pattern);
});

test('the Renovate preset waits three days for third-party releases only', () => {
  const preset = JSON.parse(read('default.json'));
  assert.equal(preset.minimumReleaseAge, '3 days');
  const exempt = preset.packageRules.filter((rule) => rule.minimumReleaseAge === null && !rule.matchUpdateTypes);
  const skipsWait = (datasource, name) =>
    exempt.some(
      (rule) =>
        (!rule.matchDatasources || rule.matchDatasources.includes(datasource)) &&
        // A rule without names would silently exempt every package.
        (rule.matchPackageNames ?? ['/^/']).some((pattern) => {
          const [, body, flags] = /^\/(.*)\/(i?)$/.exec(pattern);
          return new RegExp(body, flags).test(name);
        }),
    );
  for (const [datasource, name] of [
    ['docker', 'ghcr.io/heey-global/in-case'],
    ['docker', 'ghcr.io/h-teske/audio-converter'],
    ['github-tags', 'Heey-Global/.github'],
  ]) assert.ok(skipsWait(datasource, name), name);
  for (const [datasource, name] of [
    ['docker', 'node'],
    ['docker', 'heey-global/in-case'],
    ['docker', 'ghcr.io/heey-global-fake/in-case'],
    ['docker', 'docker.io/ghcr.io/heey-global/in-case'],
    ['npm', 'eslint'],
    ['packagist', 'heey-global/in-case'],
    ['github-tags', 'actions/checkout'],
    ['github-tags', 'heey-global-fake/.github'],
  ]) assert.ok(!skipsWait(datasource, name), `${datasource} ${name}`);
});

test('the Renovate preset leaves new versions of the shared package to a person', () => {
  const { packageRules } = JSON.parse(read('default.json'));
  const automerge = packageRules.findLastIndex((rule) => rule.automerge === true);
  const manual = packageRules.findIndex(
    (rule) => rule.automerge === false && rule.matchDatasources?.includes('github-tags'),
  );
  // Without a cooldown, an automatic merge would reach every project at once.
  assert.ok(automerge >= 0 && manual > automerge);
  const [, body, flags] = /^\/(.*)\/(i?)$/.exec(packageRules[manual].matchPackageNames[0]);
  assert.match('Heey-Global/.github', new RegExp(body, flags));
  assert.doesNotMatch('actions/checkout', new RegExp(body, flags));
});

test('release outputs keep their path and use the tag as the title', async () => {
  const of = (tag) => ({ id: 7, tag_name: tag, version: '1.2.3', sha: 'abc', body: 'notes' });
  const nested = Object.fromEntries(Object.entries(of('api-v1.2.3')).map(([key, value]) => [`apps/api--${key}`, value]));
  const releases = parseReleases({ paths_released: '[".","apps/api"]', ...of('v1.2.3'), ...nested });
  assert.deepEqual(releases.map(({ path, tag }) => [path, tag]), [['.', 'v1.2.3'], ['apps/api', 'api-v1.2.3']]);
  assert.deepEqual(parseReleases({ releases_created: 'false' }), []);
  // An incomplete result must fail instead of building an undefined version.
  assert.throws(() => parseReleases({ paths_released: '["."]' }), /no id/);

  const calls = [];
  const request = async (method, path, body) => {
    calls.push([method, body]);
    return { name: 'api: v1.2.3' };
  };
  await setTitles(request, 'org/a', releases.slice(1));
  // Only the name: other fields could publish a draft or move "Latest".
  assert.deepEqual(calls, [['GET', undefined], ['PATCH', { name: 'api-v1.2.3' }]]);
});

test('the release workflow never loses or repeats a release', () => {
  const [, steps] = read('.github/workflows/release-please.yml').split('    steps:\n');
  const [app, release, pullRequest] = ['Get a token of the release app', 'Create releases for', 'Open or update the'].map(
    (name) => steps.split('- name: ').find((step) => step.startsWith(name)),
  );
  assert.ok(steps.indexOf(app) < steps.indexOf(release) && steps.indexOf(release) < steps.indexOf(pullRequest));
  // A release created by the app would start tag workflows a second time.
  assert.match(release, /token: \$\{\{ github\.token \}\}/);
  assert.match(release, /skip-github-pull-request: true/);
  assert.match(pullRequest, /token: \$\{\{ steps\.app\.outputs\.token \}\}/);
  assert.match(pullRequest, /skip-github-release: true/);
  assert.match(pullRequest, /continue-on-error: .*released == 'true'/);
});

test('only changes to the package itself lead to a release', () => {
  const step = read('.github/workflows/release.yml').split('id: package\n        run: |\n')[1].split('\n\n')[0];
  const directory = mkdtempSync(join(tmpdir(), 'release-'));
  const git = (...args) =>
    execFileSync('git', ['-C', directory, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args]);
  const change = (...files) => {
    for (const file of files) {
      mkdirSync(dirname(join(directory, file)), { recursive: true });
      writeFileSync(join(directory, file), `${Math.random()}`);
    }
    git('add', '.');
    git('commit', '-qm', 'x');
    const output = join(directory, '.git/output');
    writeFileSync(output, '');
    execFileSync('bash', ['-c', step], { cwd: directory, env: { ...process.env, GITHUB_OUTPUT: output } });
    return readFileSync(output, 'utf8').trim();
  };
  try {
    git('init', '-q');
    git('commit', '-qm', 'x', '--allow-empty');
    git('tag', 'v1.2.0');
    assert.equal(change('default.json', 'labels.yml', 'scripts/standards.test.mjs', '.github/workflows/release.yml'), 'changed=false');
    assert.equal(change('scripts/drift.mjs'), 'changed=true');
    // The merged release pull request must still run, because its tag is missing.
    assert.equal(change('CHANGELOG.md'), 'changed=true');
    git('tag', 'v1.3.0');
    assert.equal(change('default.json'), 'changed=false');
    assert.equal(change('.github/workflows/standards.yml'), 'changed=true');
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('this package follows its own release standard', () => {
  const config = JSON.parse(read('release-please-config.json'));
  assert.deepEqual(releasePleaseProblems([config]), []);
  // Release Please would otherwise start again at 1.0.0.
  assert.match(JSON.parse(read('.release-please-manifest.json'))['.'], /^\d+\.\d+\.\d+$/);
  const grants = (text) => [...text.matchAll(/^ +(?:contents|issues|pull-requests): write$/gm)].map(([line]) => line.trim());
  const body = read('.github/workflows/release-please.yml').split('\non:\n')[1];
  assert.deepEqual(grants(read('.github/workflows/release.yml')), grants(body));
});

test('the documented release caller grants every permission', () => {
  const [header, body] = read('.github/workflows/release-please.yml').split('\non:\n');
  const grants = (text) => [...text.matchAll(/^#? +(contents|issues|pull-requests): write$/gm)].map(([, scope]) => scope);
  assert.deepEqual(grants(header).sort(), grants(body).sort());
  assert.equal(grants(body).length, 3);
});

test('only published releases of the shared package skip the digest cooldown', () => {
  const workflow = read('.github/workflows/digest-age-check.yml');
  const [body] = /^ {10}own_release_tag\(\) \{[\s\S]*?^ {10}\}$/m.exec(workflow);
  const [released, other] = ['a'.repeat(40), 'b'.repeat(40)];
  const run = ({ repo = 'Heey-Global/.github/.github/workflows/standards.yml', sha = released, ...release } = {}, api = 0) => {
    const releases = [{ tag_name: 'v1.1.0', draft: false, prerelease: false, immutable: true, ...release }];
    const refs = [{ ref: 'refs/tags/v1.1.0', object: { type: 'commit', sha: released } }, { ref: 'refs/tags/v9', object: { type: 'commit', sha: other } }];
    const script = `set -euo pipefail
gh() { [ "$API" = 0 ] || return 1; case "$2" in *releases*) printf '%s' "$RELEASES" ;; *) printf '%s' "$REFS" ;; esac; }
${body}
if tag=$(own_release_tag "$1" "$2"); then echo "$tag"; else echo cooldown; fi`;
    const env = { ...process.env, API: String(api), RELEASES: JSON.stringify(releases), REFS: JSON.stringify(refs) };
    return execFileSync('bash', ['-c', script, 'test', repo, sha], { env, encoding: 'utf8' }).trim();
  };
  assert.equal(run(), 'v1.1.0');
  // A fork's commit and a tag without a release look the same by name.
  assert.equal(run({ sha: 'c'.repeat(40) }), 'cooldown');
  assert.equal(run({ sha: other }), 'cooldown');
  for (const state of [{ draft: true }, { prerelease: true }, { immutable: false }]) assert.equal(run(state), 'cooldown');
  for (const repo of ['heey-global/verity', 'evil/.github', 'Heey-Global/.github-x/a']) assert.equal(run({ repo }), 'cooldown');
  assert.equal(run({}, 1), 'cooldown');
});

test('the documented caller grants every permission the package requests', () => {
  const [header, body] = read('.github/workflows/standards.yml').split('\non:\n');
  const jobs = body + read('.github/workflows/label-sync.yml').split('\non:\n')[1];
  const grants = (text) => [...text.matchAll(/^#? +([a-z-]+): (read|write)$/gm)];
  const granted = new Map(grants(header).map(([, scope, level]) => [scope, level]));
  // GitHub rejects the whole run when a called job requests more than granted.
  for (const [, scope, level] of grants(jobs)) {
    assert.ok(granted.get(scope) === 'write' || granted.get(scope) === level, `${scope}: ${level}`);
  }
  assert.equal(granted.size, 4);
});
