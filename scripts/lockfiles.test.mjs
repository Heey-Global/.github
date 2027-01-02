import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkLockfile, checkRepository, formatResults, FORMATS, parseSources } from './lockfiles.mjs';
import { parsePnpmLock } from './pnpm-lock.mjs';

// Inside a Git hook these would point the temporary repositories at this one.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];

const integrity = `sha512-${'a'.repeat(86)}==`;
const registry = 'https://registry.npmjs.org';
const good = { version: '1.0.0', resolved: `${registry}/foo/-/foo-1.0.0.tgz`, integrity };

const npm = (entry, path = 'node_modules/foo') =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', dependencies: { foo: 'npm:bar@^1.0.0' } },
      'node_modules/a': { ...good, resolved: `${registry}/a/-/a-1.0.0.tgz`, bundleDependencies: ['foo'] },
      [path]: entry,
    },
  });
const npmProblems = (entry, path, allowed) => checkLockfile('package-lock.json', npm(entry, path), allowed);

test('accepts the package sources npm writes', () => {
  const entries = [
    [good],
    [{ ...good, resolved: `${registry}/@scope/foo/-/foo-1.0.0.tgz` }, 'node_modules/a/node_modules/@scope/foo'],
    [{ ...good, resolved: `${registry}/@scope%2ffoo/-/foo-1.0.0.tgz` }, 'node_modules/@scope/foo'],
    [{ ...good, name: 'bar', resolved: `${registry}/bar/-/bar-1.0.0.tgz` }],
    [{ ...good, integrity: `sha1-abc= ${integrity}` }],
    [{ link: true, resolved: 'packages/foo' }],
    [{ name: 'foo', version: '1.0.0' }, 'packages/foo'],
    [{ version: '1.0.0', inBundle: true }, 'node_modules/a/node_modules/foo'],
    [{ version: '1.0.0', resolved: 'file:vendor/foo.tgz' }],
    [{ name: 'other', version: '1.0.0', resolved: 'file:vendor/foo.tgz' }],
  ];
  for (const [entry, path] of entries) assert.deepEqual(npmProblems(entry, path), [], JSON.stringify(entry));
});

test('reports manipulated npm packages', () => {
  const entries = [
    [{ ...good, resolved: 'https://evil.example/foo/-/foo-1.0.0.tgz' }, /foreign source/],
    [{ ...good, resolved: 'https://registry.npmjs.org.evil.example/foo/-/foo-1.0.0.tgz' }, /foreign source/],
    [{ ...good, resolved: 'https://registry.npmjs.org@evil.example/foo/-/foo-1.0.0.tgz' }, /foreign source/],
    [{ ...good, resolved: 'http://registry.npmjs.org/foo/-/foo-1.0.0.tgz' }, /foreign source/],
    [{ ...good, resolved: `git+ssh://git@github.com/evil/foo.git#${'a'.repeat(40)}` }, /foreign source/],
    [{ ...good, resolved: `${registry}/evil/-/foo-1.0.0.tgz` }, /does not belong to foo/],
    [{ ...good, resolved: `${registry}/bar/-/foo-1.0.0.tgz` }, /does not belong to foo/],
    [{ ...good, resolved: `${registry}/foo/-/../../evil/-/evil-1.0.0.tgz` }, /does not belong to foo/],
    [{ ...good, resolved: `${registry}/foo/-/..%2f..%2fevil/-/evil-1.0.0.tgz` }, /does not belong to foo/],
    [{ ...good, version: '2.0.0' }, /does not belong to foo@2.0.0/],
    [{ ...good, name: 'evil', resolved: `${registry}/evil/-/evil-1.0.0.tgz` }, /asks for evil under this name/],
    [{ version: '1.0.0', inBundle: true }, /no sha512/],
    [{ ...good, integrity: undefined }, /no sha512/],
    [{ ...good, integrity: 'sha1-abc=' }, /no sha512/],
    // npm ignores a malformed checksum and would install the package unverified.
    [{ ...good, integrity: 'sha512-' }, /no sha512/],
    [{ version: '1.0.0' }, /no sha512/],
    [{ version: 'https://evil.example/foo.tgz', integrity }, /unknown source/],
    [{ link: true, resolved: 'https://evil.example/foo.tgz' }, /foreign source/],
    [{ ...good, inBundle: true, resolved: 'https://evil.example/foo.tgz' }, /foreign source/],
  ];
  for (const [entry, expected] of entries) {
    const problems = npmProblems(entry);
    assert.equal(problems.length, 1, JSON.stringify(entry));
    assert.match(problems[0], expected);
  }
  assert.match(npmProblems({ resolved: 'https://evil.example/foo.tgz' }, 'packages/foo')[0], /foreign source/);
});

test('checks the nested tree of old npm lockfiles', () => {
  const check = (entry, lock = { lockfileVersion: 1 }) =>
    checkLockfile('npm-shrinkwrap.json', JSON.stringify({ ...lock, dependencies: { a: { ...good, resolved: `${registry}/a/-/a-1.0.0.tgz`, requires: { foo: 'npm:bar@^1.0.0' }, dependencies: { foo: entry } } } }));
  assert.deepEqual(check(good), []);
  assert.deepEqual(check({ version: 'file:packages/foo' }), []);
  assert.deepEqual(check({ version: '1.0.0', bundled: true }), []);
  assert.deepEqual(check({ ...good, version: 'npm:bar@1.0.0', resolved: `${registry}/bar/-/bar-1.0.0.tgz` }), []);
  assert.match(check({ ...good, version: 'npm:evil@1.0.0', resolved: `${registry}/evil/-/evil-1.0.0.tgz` })[0], /asks for evil/);
  const evil = { ...good, resolved: 'https://evil.example/foo.tgz' };
  assert.match(check(evil)[0], /^a > foo: foreign source/);
  assert.match(check({ version: 'https://evil.example/foo.tgz', integrity })[0], /foreign source/);
  assert.match(check({ ...evil, version: 'file:packages/foo' }).join(), /differ/);
  // npm downloads from the version, so a clean resolved field must not hide it.
  assert.match(check({ ...good, version: 'git+https://evil.example/foo.git' })[0], /differ/);
  // Old npm releases read this tree even when `packages` is clean.
  assert.match(check(evil, { lockfileVersion: 2, packages: {} })[0], /foreign source/);
});

const pnpm = (key, resolution, version = '9.0') =>
  `lockfileVersion: '${version}'\n\npackages:\n\n  ${key}:\n    resolution: ${resolution}\n    engines: {node: '>=8'}\n`;
const pnpmProblems = (...args) => checkLockfile('pnpm-lock.yaml', pnpm(...args));

test('accepts the package sources pnpm writes', () => {
  const entries = [
    ['foo@1.0.0', `{integrity: ${integrity}}`],
    ["'@scope/foo@1.0.0-rc.1'", `{integrity: ${integrity}}`],
    ['/foo@1.0.0(bar@2.0.0)', `{integrity: ${integrity}}`, '6.0'],
    ['foo@1.0.0', `{integrity: ${integrity}, tarball: ${registry}/foo/-/foo-1.0.0.tgz}`],
    ['foo@file:packages/foo', '{directory: packages/foo, type: directory}'],
    ['foo@file:foo.tgz', `{integrity: ${integrity}, tarball: file:foo.tgz}`],
  ];
  for (const entry of entries) assert.deepEqual(pnpmProblems(...entry), [], entry.join(' '));
});

test('reports manipulated pnpm packages', () => {
  const entries = [
    ['foo@1.0.0', `{integrity: ${integrity}, tarball: https://evil.example/foo.tgz}`, /foreign source/],
    ['foo@1.0.0', `{integrity: ${integrity}, tarball: ${registry}/evil/-/evil-1.0.0.tgz}`, /does not belong to foo/],
    ['foo@1.0.0', `{x, tarball: https://evil.example/foo.tgz, integrity: ${integrity}}`, /cannot be checked/],
    ['foo@1.0.0', `{tarball: ${registry}/foo/-/foo-1.0.0.tgz}`, /no sha512/],
    ['foo@1.0.0', '{integrity: sha1-abc=}', /no sha512/],
    ['foo@https://evil.example/foo.tgz', `{integrity: ${integrity}}`, /unknown source/],
    ['foo@1.0.0', `{commit: ${'a'.repeat(40)}, repo: https://github.com/evil/foo.git, type: git}`, /foreign source/],
    ['foo@1.0.0', `{type: directory, tarball: https://evil.example/foo.tgz, integrity: ${integrity}}`, /unknown source type/],
    ['foo@1.0.0', '{type: binary, url: https://evil.example/foo}', /unknown source type binary/],
  ];
  for (const [key, resolution, expected] of entries) {
    const problems = pnpmProblems(key, resolution);
    assert.equal(problems.length, 1, resolution);
    assert.match(problems[0], expected);
  }
});

test('checks every document of a pnpm lockfile', () => {
  const clean = pnpm('foo@1.0.0', `{integrity: ${integrity}}`);
  const evil = pnpm('foo@1.0.0', `{integrity: ${integrity}, tarball: https://evil.example/foo.tgz}`);
  for (const text of [`---\n${clean}---\n${evil}`, `---\n${evil}---\n${clean}`]) {
    assert.match(checkLockfile('pnpm-lock.yaml', text).join(), /foreign source/);
  }
  assert.deepEqual(checkLockfile('pnpm-lock.yaml', `---\n${clean}\n---\n${clean}`), []);
});

test('a direct pnpm dependency cannot install another package unnoticed', () => {
  const check = (specifier, version, extra = '') =>
    checkLockfile(
      'pnpm-lock.yaml',
      `lockfileVersion: '9.0'\n${extra}\nimporters:\n\n  apps/web:\n    dependencies:\n      foo:\n        specifier: ${specifier}\n        version: ${version}\n`,
    );
  assert.match(check('^1.0.0', 'evil@1.0.0')[0], /^apps\/web > foo: installs evil/);
  assert.match(check('npm:evil-not@1', "'@evil/x@1.0.0(a@1.0.0)'")[0], /installs @evil\/x/);
  assert.match(check("'catalog:'", 'evil@1.0.0')[0], /installs evil/);
  const catalog = "\ncatalogs:\n  default:\n    foo:\n      specifier: npm:bar@^1.0.0\n      version: 1.0.0\n";
  assert.deepEqual(check("'catalog:'", 'bar@1.0.0', catalog), []);
  for (const [specifier, version] of [
    ['^1.0.0', '1.0.0(bar@2.0.0)'], ['^1.0.0', '1.0.0(bar@2.0.0(baz@3.0.0))'], ['npm:bar@^1.0.0', 'bar@1.0.0'], ['npm:@s/bar', "'@s/bar@1.0.0'"], ['workspace:*', 'link:../foo'],
  ]) {
    assert.deepEqual(check(specifier, version), [], specifier);
  }
});

test('pnpm Git repositories can be allowed in every notation', () => {
  const allowed = parseSources('git+ssh://git@github.com/org/');
  for (const repo of ['git@github.com:org/foo.git', 'ssh://git@github.com/org/foo.git', 'git+ssh://git@github.com/org/foo.git']) {
    const text = pnpm('foo@1.0.0', `{commit: ${'a'.repeat(40)}, repo: ${repo}, type: git}`);
    assert.deepEqual(checkLockfile('pnpm-lock.yaml', text, allowed), [], repo);
    assert.match(checkLockfile('pnpm-lock.yaml', text.replace('org/', 'evil/'), allowed)[0], /foreign source/);
  }
});

test('reads keys that pnpm splits over two lines', () => {
  const [lock] = parsePnpmLock('a:\n  ? b(c@1.0.0)\n  :\n    d: e\n  ? f\n  : {}\n');
  assert.equal(lock.get('a').get('b(c@1.0.0)').get('d'), 'e');
  assert.equal(lock.get('a').get('f').size, 0);
  const [compact] = parsePnpmLock('a:\n  ? b\n  : c: d\n    e:\n      f: g\n  h: i\n');
  assert.deepEqual([...compact.get('a').keys()], ['b', 'h']);
  assert.equal(compact.get('a').get('b').get('e').get('f'), 'g');
});

test('other Unicode spaces stay part of a pnpm key or value', () => {
  for (const space of ['\u00a0', '\u2003', '\u3000']) {
    const [lock] = parsePnpmLock(`a: {b${space}: c, d: e${space}}\nf${space}: g${space}\n`);
    assert.deepEqual([...lock.get('a')], [[`b${space}`, 'c'], ['d', `e${space}`]]);
    assert.equal(lock.get(`f${space}`), `g${space}`);
  }
});

test('pnpm sources cannot hide outside the packages section', () => {
  const clean = pnpm('foo@1.0.0', `{integrity: ${integrity}}`);
  const check = (text) => checkLockfile('pnpm-lock.yaml', text).join();
  assert.equal(check(`${clean}\nsnapshots:\n\n  foo@1.0.0: {}\n`), '');
  const evil = `resolution: {integrity: ${integrity}, tarball: https://evil.example/x.tgz}`;
  assert.match(check(`${clean}\nsnapshots:\n\n  evil@1.0.0:\n    ${evil}\n`), /unexpected source in snapshots/);
  assert.match(check(`${clean}    name: evil\n`), /different name evil/);
  // Block text is skipped, so a line break that only pnpm sees would hide a package.
  for (const lineBreak of ['\r', '\x85', '\u2028']) {
    assert.match(check(`${clean}    deprecated: |-\n      text${lineBreak}  evil@1.0.0:${lineBreak}    ${evil}\n`), /control characters/);
  }
  assert.equal(check(clean.replaceAll('\n', '\r\n')), '');
});

test('reads the structures pnpm writes', () => {
  const [lock] = parsePnpmLock(
    [
      'importers:', '  .:', '    dependencies:', "      '@s/a':", '        specifier: ^1.0.0', "        version: 1.0.0(b@2.0.0)", '',
      'packages:', '  a@1.0.0:', '    cpu: [x64, arm64]', '    deprecated: |-', '      resolution: {tarball: text}', '', '      more', '    os:', '      - linux',
      '    bundled:', '    - b', '    variants:', '      - resolution:', '          type: binary', '        targets:', '          - os: linux', 'empty: {}', '',
    ].join('\n'),
  );
  assert.equal(lock.get('importers').get('.').get('dependencies').get('@s/a').get('version'), '1.0.0(b@2.0.0)');
  const entry = lock.get('packages').get('a@1.0.0');
  assert.deepEqual([...entry.keys()], ['cpu', 'deprecated', 'os', 'bundled', 'variants']);
  assert.deepEqual([entry.get('cpu'), entry.get('os'), entry.get('bundled')], [['x64', 'arm64'], ['linux'], ['b']]);
  assert.equal(entry.get('variants')[0].get('targets')[0].get('os'), 'linux');
  assert.equal(lock.get('empty').size, 0);
});

test('rejects YAML that pnpm would read differently or does not write', () => {
  const lines = [
    'a: &x 1', 'a: *x', 'a: !!str b', '<<: {a: b}', '? a', '? a\nb: c', '? {a: b}\n: c', '? a\n  : b', 'a: b # comment', '# comment', 'a: b\n  c', 'a: 1\na: 2', "a: 'x", 'a: {b: c',
    'a: {b: 1, b: 2}', 'a: {b}', 'a: {b, c: d}', 'a: {b[, c: d}', '--- a: b', '... a: b', 'a: "\\x41"', 'a:\n  b: 1\n c: 2', '\ta: b', 'a: >2\n  b', 'version: |-\n  b', '%YAML 1.2', '{"a": 1}', 'a: b: c', '- a', 'a:\n  - b\n  c: d',
  ];
  for (const text of lines) assert.throws(() => parsePnpmLock(text), /^Error: line \d+/, text);
});

test('a lockfile that cannot be checked is a problem', () => {
  for (const [path, text] of [
    ['yarn.lock', ''], ['bun.lock', ''], ['bun.lockb', ''],
    ['package-lock.json', '<<<<<<< HEAD'], ['package-lock.json', '{}'], ['package-lock.json', '{"lockfileVersion":4,"packages":{}}'],
    ['package-lock.json', '{"lockfileVersion":3}'],
    ['pnpm-lock.yaml', ''], ['pnpm-lock.yaml', "lockfileVersion: '5.4'\n"], ['pnpm-lock.yaml', '---\n{\n\t"lockfileVersion": "13.0",\n}\n'],
  ]) {
    assert.match(checkLockfile(path, text)[0], /^cannot be checked: /, `${path} ${text}`);
  }
});

test('additional sources allow one path only and still need a checksum', () => {
  const allowed = parseSources('https://codeload.github.com/org/repo/\n\n git+ssh://git@github.com/org/ \n');
  const problems = (resolved, rest) => npmProblems({ ...good, resolved, ...rest }, undefined, allowed);
  assert.deepEqual(problems('https://codeload.github.com/org/repo/tar.gz/abc'), []);
  assert.match(problems('https://codeload.github.com/org/repo/tar.gz/abc', { integrity: undefined })[0], /no sha512/);
  assert.match(problems('https://codeload.github.com/org/repo-evil/tar.gz/abc')[0], /foreign source/);
  assert.match(problems('https://codeload.github.com/org/repo/../../evil/repo/tar.gz/abc')[0], /foreign source/);
  assert.match(problems('https://codeload.github.com/org/repo/..%2f..%2fevil/abc')[0], /foreign source/);
  assert.deepEqual(problems(`git+ssh://git@github.com/org/foo.git#${'a'.repeat(40)}`, { integrity: undefined }), []);
  const commit = 'a'.repeat(40);
  assert.deepEqual(problems(`https://codeload.github.com/org/repo/tar.gz/${commit}`, { integrity: undefined }), []);
  // An alias from `overrides` is not recorded in the lockfile.
  const override = { ...good, name: 'baz', resolved: `${registry}/baz/-/baz-1.0.0.tgz` };
  assert.match(npmProblems(override)[0], /asks for baz/);
  const baz = parseSources(`${registry}/baz/`);
  assert.deepEqual(npmProblems(override, undefined, baz), []);
  assert.deepEqual(npmProblems({ version: '1.0.0', name: 'baz', integrity }, undefined, baz), []);
  // Allowing the alias must not turn off the name and version comparison.
  assert.match(npmProblems({ ...override, name: undefined }, undefined, baz)[0], /does not belong to foo/);
  assert.match(npmProblems({ ...override, version: '9.9.9' }, undefined, baz)[0], /does not belong to baz@9.9.9/);
  // A branch can have a commit-like name; its content changes.
  assert.match(problems(`https://codeload.github.com/org/repo/tar.gz/refs/heads/${commit}`, { integrity: undefined })[0], /no sha512/);
  assert.match(problems('git+ssh://git@github.com/org/foo.git#main')[0], /no fixed commit/);
  for (const line of ['https://example.com/', 'https://example.com/org', 'http://example.com/org/', 'example.com/org/']) {
    assert.throws(() => parseSources(line), /lockfile-sources/, line);
  }
});

test('finds committed lockfiles in every folder and does not follow links', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lockfiles-'));
  const git = (...args) => execFileSync('git', ['-C', directory, ...args]);
  try {
    git('init', '-q');
    mkdirSync(join(directory, 'apps/wéb app'), { recursive: true });
    writeFileSync(join(directory, 'apps/wéb app/package-lock.json'), npm({ ...good, resolved: 'https://evil.example/x.tgz' }));
    writeFileSync(join(directory, 'package-lock.json'), npm(good));
    writeFileSync(join(directory, 'my-package-lock.json'), 'not a lockfile');
    symlinkSync('/etc/hostname', join(directory, 'pnpm-lock.yaml'));
    git('add', '.');
    // Only the index counts, as the workflow checks out lockfiles only.
    rmSync(join(directory, 'apps'), { recursive: true });
    const results = Object.fromEntries(checkRepository(directory).map(({ path, problems }) => [path, problems]));
    assert.deepEqual(Object.keys(results).sort(), ['apps/wéb app/package-lock.json', 'package-lock.json', 'pnpm-lock.yaml']);
    assert.match(results['apps/wéb app/package-lock.json'][0], /foreign source/);
    assert.deepEqual(results['package-lock.json'], []);
    assert.match(results['pnpm-lock.yaml'][0], /not a regular file/);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('only a reasoned exception turns errors into warnings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lockfiles-'));
  const run = (env) => {
    const script = new URL('lockfiles.mjs', import.meta.url).pathname;
    const { status, stdout } = spawnSync(process.execPath, [script, directory], { env: { ...process.env, ...env }, encoding: 'utf8' });
    return [status, stdout.split(' ')[0]];
  };
  try {
    execFileSync('git', ['init', '-q', directory]);
    writeFileSync(join(directory, 'yarn.lock'), '');
    execFileSync('git', ['-C', directory, 'add', '.']);
    assert.deepEqual(run({}), [1, '::error']);
    assert.deepEqual(run({ EXCEPTIONS: 'lockfiles:' }), [1, '::error']);
    assert.deepEqual(run({ EXCEPTIONS: 'latest: x\nlockfiles: uses Yarn' }), [0, '::warning']);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('untrusted text stays inside its annotation', () => {
  const lines = formatResults([
    { path: 'a,b:\n::error::x/yarn.lock', problems: ['x\r\n::add-mask::y %0A'] },
    { path: 'c\n::error::x ##[stop-commands]y', problems: [] },
    { path: 'd', problems: Array(25).fill('p') },
  ]);
  assert.equal(lines[0], '::error file=a%2Cb%3A%0A%3A%3Aerror%3A%3Ax/yarn.lock::x%0D%0A::add-mask::y %250A');
  assert.ok(lines.every((line) => !/[\r\n]|##\[/.test(line)));
  assert.equal(lines.at(-1), '::error file=d::5 more problems');
  assert.deepEqual(formatResults([]), ['No lockfiles found.']);
});

test('the workflow checks out every lockfile the check looks for', () => {
  const workflow = readFileSync(new URL('../.github/workflows/standards.yml', import.meta.url), 'utf8');
  // Otherwise the check would fail on a file it cannot read, in every project that has one.
  const [, patterns] = /path: project\n +sparse-checkout: \|\n((?: {12}\S+\n)+)/.exec(workflow);
  assert.deepEqual(patterns.trim().split(/\s+/).sort(), Object.keys(FORMATS).sort());
});
