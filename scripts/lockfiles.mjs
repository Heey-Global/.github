// Checks where the packages in a repository's lockfiles come from.
// Usage: node scripts/lockfiles.mjs <repository directory>
// The content is untrusted. It is read from git objects, so a symbolic link
// cannot point at other files, and nothing of it is executed or installed.
import { execFileSync } from 'node:child_process';
import { parsePnpmLock } from './pnpm-lock.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const MAX_ANNOTATIONS = 20;

const hasChecksum = (integrity) =>
  typeof integrity === 'string' && integrity.split(/\s+/).some((hash) => SHA512.test(hash));

const isLocal = (source) => /^(file|link):/.test(source);

/** Additional allowed sources: one URL prefix per line, each naming more than a host. */
export function parseSources(text = '') {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    // Without the final slash, github.com/org/repo would also allow org/repo-evil.
    if (!/^(https|git\+https|git\+ssh):\/\/[^/\s]+\/\S*\/$/.test(line)) {
      throw new Error(`lockfile-sources: "${line}" must be a URL with a path that ends with /`);
    }
    return line;
  });
}

/** Returns why a package source is not accepted, or undefined. */
function sourceProblem({ source, name, integrity }, allowed) {
  let url;
  try {
    url = new URL(source);
  } catch {
    return `unknown source ${source}`;
  }
  const isGit = url.protocol.startsWith('git+');
  // href is normalized, so `..` cannot leave an allowed prefix.
  if (allowed.some((prefix) => url.href.startsWith(prefix)) && !/%2f|%5c/i.test(url.pathname)) {
    if (isGit) return /^#[0-9a-f]{40}$/.test(url.hash) ? undefined : `no fixed commit for ${source}`;
    return hasChecksum(integrity) ? undefined : 'no sha512 checksum';
  }
  if (url.origin !== REGISTRY || url.username || url.password) return `foreign source ${source}`;
  const path = url.pathname.replace(/%2f/gi, '/');
  const file = path.startsWith(`/${name}/-/`) ? path.slice(name.length + 4) : '';
  if (!/^[^/%\\]+\.tgz$/.test(file) || url.search) return `${source} does not belong to ${name}`;
  return hasChecksum(integrity) ? undefined : 'no sha512 checksum';
}

const nameFromPath = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);

function npmEntryProblem(path, entry, allowed) {
  const { resolved, version, integrity } = entry;
  if (resolved !== undefined && typeof resolved !== 'string') return 'unknown source';
  if (entry.link) {
    return /^[a-z][a-z0-9+.-]*:/i.test(resolved ?? '') && !isLocal(resolved) ? `foreign source ${resolved}` : undefined;
  }
  if (!path.includes('node_modules/')) {
    return resolved === undefined || isLocal(resolved) ? undefined : `foreign source ${resolved}`;
  }
  if (resolved === undefined) {
    // npm then asks the registry for name@version, and a URL is a valid version there.
    if (!VERSION.test(version ?? '')) return `unknown source ${version}`;
    // Bundled packages are part of their parent's archive and its checksum.
    return entry.inBundle || hasChecksum(integrity) ? undefined : 'no sha512 checksum';
  }
  if (isLocal(resolved)) return undefined;
  return sourceProblem({ source: resolved, name: entry.name ?? nameFromPath(path), integrity }, allowed);
}

function* npmDependencies(dependencies, parent = '') {
  for (const [name, entry] of Object.entries(dependencies)) {
    const path = `${parent}${name}`;
    yield [path, name, entry];
    if (entry.dependencies) yield* npmDependencies(entry.dependencies, `${path} > `);
  }
}

function checkNpm(text, allowed) {
  const lock = JSON.parse(text);
  if (![1, 2, 3].includes(lock.lockfileVersion)) throw new Error(`lockfileVersion ${lock.lockfileVersion} is not supported`);
  if (lock.lockfileVersion > 1 && !lock.packages) throw new Error('packages is missing');
  const problems = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const problem = path === '' ? undefined : npmEntryProblem(path, entry, allowed);
    if (problem) problems.push(`${path}: ${problem}`);
  }
  // Version 1 has only this tree. Version 2 repeats it for old npm releases.
  for (const [path, name, { version, resolved, integrity, bundled }] of npmDependencies(lock.dependencies ?? {})) {
    const source = resolved ?? version ?? '';
    if (isLocal(version ?? '') && (resolved === undefined || isLocal(resolved))) continue;
    const alias = /^npm:(@?[^@]+)@(.+)$/.exec(version);
    const entry = { name: alias?.[1] ?? name, version: alias?.[2] ?? version, integrity, inBundle: bundled };
    if (resolved !== undefined || !VERSION.test(entry.version)) entry.resolved = source;
    const problem = npmEntryProblem(`node_modules/${name}`, entry, allowed);
    if (problem) problems.push(`${path}: ${problem}`);
  }
  return problems;
}

function pnpmEntryProblem(key, entry, allowed) {
  const resolution = entry instanceof Map ? entry.get('resolution') : undefined;
  if (!(resolution instanceof Map)) return 'no resolution';
  const [type, tarball, integrity] = ['type', 'tarball', 'integrity'].map((field) => resolution.get(field));
  // Version 6 starts registry packages with a slash and appends peers in parentheses.
  const [, name, version] = /^\/?(@[^@/]+\/[^@/]+|[^@/]+)@([^(]+)/.exec(key) ?? [];
  if (type === 'directory') return undefined;
  if (type === 'git') {
    return sourceProblem({ source: `git+${resolution.get('repo')}#${resolution.get('commit')}` }, allowed);
  }
  if (type !== undefined) return `unknown source type ${type}`;
  if (tarball !== undefined) {
    return isLocal(tarball) ? undefined : sourceProblem({ source: tarball, name, integrity }, allowed);
  }
  if (!VERSION.test(version ?? '')) return 'unknown source';
  return hasChecksum(integrity) ? undefined : 'no sha512 checksum';
}

function checkPnpm(text, allowed) {
  const documents = parsePnpmLock(text);
  if (documents.length === 0) throw new Error('the file is empty');
  return documents.flatMap((document) => {
    const version = document.get('lockfileVersion');
    if (!['6.0', '6.1', '9.0'].includes(version)) throw new Error(`lockfileVersion ${version} is not supported`);
    const packages = document.get('packages') ?? new Map();
    if (!(packages instanceof Map)) throw new Error('packages is not a mapping');
    return [...packages].flatMap(([key, entry]) => {
      const problem = pnpmEntryProblem(key, entry, allowed);
      return problem ? [`${key}: ${problem}`] : [];
    });
  });
}

const unsupported = (tool) => () => {
  throw new Error(`${tool} lockfiles are not supported by this check yet`);
};

export const FORMATS = {
  'package-lock.json': checkNpm,
  'npm-shrinkwrap.json': checkNpm,
  'pnpm-lock.yaml': checkPnpm,
  'yarn.lock': unsupported('Yarn'),
  'bun.lock': unsupported('Bun'),
  'bun.lockb': unsupported('Bun'),
};

/** Returns the problems of one lockfile. A file that cannot be read is a problem too. */
export function checkLockfile(path, text, allowed = []) {
  try {
    return FORMATS[path.split('/').pop()](text, allowed);
  } catch (error) {
    return [`cannot be checked: ${error.message}`];
  }
}

/** Finds all committed lockfiles and returns `{ path, problems }` for each. */
export function checkRepository(directory, allowed = []) {
  const git = (...args) =>
    execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return git('ls-files', '--stage', '-z').split('\0').filter(Boolean).flatMap((line) => {
    const [, mode, object, path] = /^(\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
    if (!Object.hasOwn(FORMATS, path.split('/').pop())) return [];
    if (!mode.startsWith('100')) return [{ path, problems: ['cannot be checked: not a regular file'] }];
    return [{ path, problems: checkLockfile(path, git('cat-file', 'blob', object), allowed) }];
  });
}

/** Formats results as workflow commands; untrusted text cannot start a new one. */
export function formatResults(results) {
  const escape = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const property = (text) => escape(text).replaceAll(':', '%3A').replaceAll(',', '%2C');
  if (results.length === 0) return ['No lockfiles found.'];
  return results.flatMap(({ path, problems }) => {
    if (problems.length === 0) return [`Checked ${JSON.stringify(path)}`];
    const shown = problems.slice(0, MAX_ANNOTATIONS);
    if (problems.length > shown.length) shown.push(`${problems.length - shown.length} more problems`);
    return shown.map((problem) => `::error file=${property(path)}::${escape(problem.slice(0, 500))}`);
  });
}

if (import.meta.main) {
  try {
    const results = checkRepository(process.argv[2], parseSources(process.env.LOCKFILE_SOURCES));
    for (const line of formatResults(results)) console.log(line);
    if (results.some(({ problems }) => problems.length > 0)) process.exitCode = 1;
  } catch (error) {
    console.error(`::error::${error.message.replace(/\s+/g, ' ')}`);
    process.exitCode = 1;
  }
}
