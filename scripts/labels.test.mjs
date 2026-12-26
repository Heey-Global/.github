import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseLabels, planChanges, REQUIRED_LABELS } from './labels.mjs';
import { createClient, run } from './sync-labels.mjs';

const source = readFileSync(new URL('../labels.yml', import.meta.url), 'utf8');
const desired = parseLabels(source);

/** In-memory GitHub API, so requests pass through the real client. */
function fakeGitHub(labels, { denyWrites = false, ignoreWrites = false } = {}) {
  const writes = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    const [, label] = /^\/repos\/org\/a\/labels(?:\/(.+))?$/.exec(pathname);
    if (method === 'GET') {
      const page = Number(searchParams.get('page'));
      return json(200, labels.slice((page - 1) * 100, page * 100));
    }
    if (denyWrites) return json(403, {});
    const data = JSON.parse(body);
    writes.push({ method, data });
    if (ignoreWrites) return json(200, {});
    if (method === 'POST') labels.push(data);
    else labels.find((entry) => entry.name === decodeURIComponent(label)).color = data.color;
    return json(200, {});
  };
  const client = createClient('token', { fetchImpl });
  return { writes, sync: (apply) => run(client, 'org/a', desired, { apply, log: () => {} }) };
}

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
  const { sync, writes } = fakeGitHub([]);
  const { report, failed } = await sync(false);
  assert.equal(failed, false);
  assert.deepEqual(writes, []);
  assert.match(report, /would change/);
});

test('apply sends only color changes, keeps other labels and is idempotent', async () => {
  // 120 other labels push `dependencies` onto the second result page.
  const others = Array.from({ length: 120 }, (_, i) => ({ name: `x${i}`, color: 'ffffff' }));
  const labels = [
    ...structuredClone(others),
    { name: 'dependencies', color: '0366d6', description: 'kept' },
  ];
  const { sync, writes } = fakeGitHub(labels);
  const first = await sync(true);
  assert.equal(first.failed, false);
  assert.match(first.report, /#0366d6/);
  assert.deepEqual(writes.filter(({ method }) => method === 'PATCH').map(({ data }) => data), [
    { color: '2EE6A6' },
  ]);
  assert.equal(writes.length, 5);
  assert.deepEqual(labels.slice(0, 120), others);
  assert.equal(labels[120].description, 'kept');

  const second = await sync(true);
  assert.equal(writes.length, 5);
  assert.match(second.report, /up to date/);
});

test('reports a name conflict without renaming', async () => {
  const { sync, writes } = fakeGitHub([{ name: 'Security', color: 'b60205' }]);
  const { report, failed } = await sync(true);
  assert.equal(failed, true);
  assert.match(report, /`Security`.*conflict/);
  assert.equal(writes.length, 4);
  assert.ok(writes.every(({ data }) => data.name !== 'security'));
});

test('missing write access fails and keeps the previous colors on record', async () => {
  const { sync } = fakeGitHub([{ name: 'dependencies', color: '0366d6' }], { denyWrites: true });
  const { report, failed } = await sync(true);
  assert.equal(failed, true);
  assert.match(report, /HTTP 403/);
  assert.match(report, /#0366d6/);
});

test('fails when a write is accepted but has no effect', async () => {
  const { sync } = fakeGitHub([], { ignoreWrites: true });
  const { report, failed } = await sync(true);
  assert.equal(failed, true);
  assert.match(report, /still differ/);
});
