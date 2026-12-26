import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseLabels, planChanges, REQUIRED_LABELS } from './labels.mjs';
import { createClient, run } from './sync-labels.mjs';

const source = readFileSync(new URL('../labels.yml', import.meta.url), 'utf8');
const desired = parseLabels(source);
const quiet = () => {};

/** In-memory GitHub API, so requests pass through the real client. */
function fakeGitHub(repositories, { deny = [], ignoreWrites = false } = {}) {
  const writes = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    const page = Number(searchParams.get('page') ?? 1);
    const slice = (items) => items.slice((page - 1) * 100, page * 100);
    if (pathname === '/installation/repositories') {
      return json(200, { repositories: slice(repositories.map(({ labels, ...repo }) => repo)) });
    }
    const [, owner, name, label] = /^\/repos\/([^/]+)\/([^/]+)\/labels(?:\/(.+))?$/.exec(pathname);
    const repo = repositories.find((entry) => entry.full_name === `${owner}/${name}`);
    if (method === 'GET') return json(200, slice(repo.labels));
    if (deny.includes(repo.full_name)) return json(403, {});
    const data = JSON.parse(body);
    writes.push({ method, repo: repo.full_name, label, data });
    if (ignoreWrites) return json(200, {});
    if (method === 'POST') repo.labels.push(data);
    else repo.labels.find((entry) => entry.name === decodeURIComponent(label)).color = data.color;
    return json(200, {});
  };
  return { client: createClient('token', { fetchImpl }), writes };
}
const repo = (name, labels, extra = {}) => ({
  id: 7,
  full_name: `org/${name}`,
  visibility: 'public',
  archived: false,
  fork: false,
  labels,
  ...extra,
});

test('rejects incomplete, duplicate and malformed definitions', () => {
  for (const name of REQUIRED_LABELS) {
    const without = source.replace(new RegExp(`- name: ${name}\\n.*\\n`), '');
    assert.throws(() => parseLabels(without), new RegExp(`${name}: required label is missing`));
  }
  assert.throws(() => parseLabels(`${source}- name: staging\n  color: "000000"\n`), /duplicate/);
  assert.throws(() => parseLabels(source.replace('2AB0FF', '2AB0F')), /six hex digits/);
  assert.throws(() => parseLabels(source.replace('"2AB0FF"', '2AB0FF')), /unexpected content/);
  assert.throws(() => parseLabels(`${source}- name: extra\n`), /extra: color/);
});

test('plans only the differences and ignores hex case', () => {
  const plan = planChanges(desired, [
    { name: 'staging', color: '2ab0ff' },
    { name: 'production', color: 'ff35da' },
    { name: 'dependencies', color: '0366d6' },
    { name: 'bug', color: 'd73a4a' },
  ]);
  assert.deepEqual(plan.create.map(({ name }) => name), ['security', 'breaking-change']);
  assert.deepEqual(plan.recolor, [{ name: 'dependencies', from: '0366d6', to: '2EE6A6' }]);
  assert.deepEqual(plan.conflicts, []);
});

test('a dry run writes nothing', async () => {
  const { client, writes } = fakeGitHub([repo('a', [])]);
  const { report, failed } = await run(client, desired, { apply: false, log: quiet });
  assert.equal(failed, false);
  assert.deepEqual(writes, []);
  assert.match(report, /would change/);
});

test('apply sends only color changes, keeps other labels and is idempotent', async () => {
  // 120 other labels push `dependencies` onto the second result page.
  const others = Array.from({ length: 120 }, (_, i) => ({ name: `x${i}`, color: 'ffffff' }));
  const target = repo('a', [
    ...structuredClone(others),
    { name: 'dependencies', color: '0366d6', description: 'kept' },
  ]);
  const { client, writes } = fakeGitHub([target]);
  const first = await run(client, desired, { apply: true, log: quiet });
  assert.equal(first.failed, false);
  assert.match(first.report, /#0366d6/);
  assert.deepEqual(writes.filter(({ method }) => method === 'PATCH').map(({ data }) => data), [
    { color: '2EE6A6' },
  ]);
  assert.equal(writes.length, 5);
  assert.deepEqual(target.labels.slice(0, 120), others);
  assert.equal(target.labels[120].description, 'kept');

  const second = await run(client, desired, { apply: true, log: quiet });
  assert.equal(writes.length, 5);
  assert.match(second.report, /up to date/);
});

test('reports a name conflict without renaming', async () => {
  const { client, writes } = fakeGitHub([repo('a', [{ name: 'Security', color: 'b60205' }])]);
  const { report, failed } = await run(client, desired, { apply: true, log: quiet });
  assert.equal(failed, true);
  assert.match(report, /`Security`.*conflict/);
  assert.ok(writes.every(({ data }) => data.name !== 'security'));
});

test('missing write access fails the run but not the other repositories', async () => {
  const { client, writes } = fakeGitHub([repo('a', []), repo('b', [])], { deny: ['org/a'] });
  const { report, failed } = await run(client, desired, { apply: true, log: quiet });
  assert.equal(failed, true);
  assert.match(report, /org\/a .*HTTP 403/);
  assert.equal(writes.filter((write) => write.repo === 'org/b').length, 5);
});

test('fails when a write is accepted but has no effect', async () => {
  const { client } = fakeGitHub([repo('a', [])], { ignoreWrites: true });
  const { report, failed } = await run(client, desired, { apply: true, log: quiet });
  assert.equal(failed, true);
  assert.match(report, /still differ/);
});

test('skips archived repositories and forks and rejects an empty selection', async () => {
  const { client, writes } = fakeGitHub([
    repo('a', [], { archived: true }),
    repo('b', [], { fork: true }),
  ]);
  const { report, failed } = await run(client, desired, { apply: true, log: quiet });
  assert.equal(failed, false);
  assert.deepEqual(writes, []);
  assert.match(report, /archived[\s\S]*fork/);
  await assert.rejects(run(fakeGitHub([]).client, desired, { apply: true }), /no selected/);
});

test('never names a non-public repository in the report or log', async () => {
  const lines = [];
  const { client } = fakeGitHub([repo('hidden', [], { visibility: 'private' })], {
    deny: ['org/hidden'],
  });
  const { report } = await run(client, desired, { apply: true, log: (line) => lines.push(line) });
  assert.doesNotMatch(report + lines.join('\n'), /hidden/);
  assert.match(report, /id 7/);
});
