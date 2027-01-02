// Checks where the packages in a repository's lockfiles come from.
// Usage: node scripts/lockfiles.mjs <repository directory>
// The content is untrusted. It is read from git objects, so a symbolic link
// cannot point at other files, and nothing of it is executed or installed.
import { execFileSync } from 'node:child_process';
import { parseExceptions } from './drift.mjs';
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

// href is normalized, so `..` cannot leave an allowed prefix.
const isAllowed = (source, allowed) =>
  URL.canParse(source) &&
  allowed.some((prefix) => new URL(source).href.startsWith(prefix)) &&
  !/%2f|%5c/i.test(new URL(source).pathname);

/** Returns why a package source is not accepted, or undefined. */
function sourceProblem({ source, name, version, integrity }, allowed) {
  let url;
  try {
    url = new URL(source);
  } catch {
    return `unknown source ${source}`;
  }
  if (url.origin !== REGISTRY && isAllowed(source, allowed)) {
    if (url.protocol.startsWith('git+')) {
      return /^#[0-9a-f]{40}$/.test(url.hash) ? undefined : `no fixed commit for ${source}`;
    }
    // pnpm writes no checksum for GitHub archives; the commit fixes their content.
    if (url.host === 'codeload.github.com' && /^\/[^/]+\/[^/]+\/tar\.gz\/[0-9a-f]{40}$/.test(url.pathname)) return undefined;
    return hasChecksum(integrity) ? undefined : 'no sha512 checksum';
  }
  if (url.origin !== REGISTRY || url.username || url.password) return `foreign source ${source}`;
  const path = url.pathname.replace(/%2f/gi, '/');
  const file = path.startsWith(`/${name}/-/`) ? path.slice(name.length + 4) : '';
  // Comparing the version too keeps an older, vulnerable release from hiding behind a new number.
  if (file !== `${name?.split('/').pop()}-${version}.tgz` || url.search) {
    return `${source} does not belong to ${name}@${version}`;
  }
  return hasChecksum(integrity) ? undefined : 'no sha512 checksum';
}

const nameFromPath = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);

function npmEntryProblem(path, entry, allowed) {
  const { resolved, version, integrity } = entry;
  const key = nameFromPath(path);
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
  return sourceProblem({ source: resolved, name: entry.name ?? key, version, integrity }, allowed);
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** Aliases that some package in the lockfile asks for, as `name npm:target`. */
function declaredAliases(entries, fields = DEPENDENCY_FIELDS) {
  return new Set(
    entries.flatMap((entry) =>
      fields.flatMap((field) =>
        Object.entries(entry[field] ?? {}).flatMap(([name, spec]) => {
          const target = /^npm:(@?[^@]+)/.exec(spec)?.[1];
          return target ? [`${name} npm:${target}`] : [];
        }),
      ),
    ),
  );
}

/** Whether a package above this one in node_modules declares bundled packages. */
function hasBundlingParent(path, packages) {
  for (let end = path.lastIndexOf('/node_modules/'); end > 0; end = path.lastIndexOf('/node_modules/', end - 1)) {
    const bundled = packages[path.slice(0, end)]?.bundleDependencies;
    if (bundled === true || bundled?.length > 0) return path.slice(0, end).includes('node_modules/');
  }
  return false;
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
  const packages = lock.packages ?? {};
  const tree = [...npmDependencies(lock.dependencies ?? {})];
  const aliases = declaredAliases(Object.values(packages)).union(
    declaredAliases(tree.map(([, , entry]) => entry), ['requires']),
  );
  // Otherwise an entry could rename any package to a foreign one. Aliases from
  // `overrides`, and direct ones in version 1, are not in the lockfile and need
  // an entry in lockfile-sources. An edit that also adds a matching request to
  // another entry is not detected.
  const aliasProblem = (name, target, source) =>
    target === undefined || target === name || aliases.has(`${name} npm:${target}`) || isLocal(source ?? '') ||
    isAllowed(source, allowed) || allowed.includes(`${REGISTRY}/${target}/`)
      ? undefined
      : `no package in the lockfile asks for ${target} under this name; if package.json does, add ${REGISTRY}/${target}/ to lockfile-sources`;
  for (const [path, entry] of Object.entries(packages)) {
    if (path === '') continue;
    const name = nameFromPath(path);
    const isInstalled = path.includes('node_modules/') && !entry.link;
    const problem =
      (isInstalled ? aliasProblem(name, entry.name, entry.resolved) : undefined) ??
      npmEntryProblem(path, { ...entry, inBundle: entry.inBundle && hasBundlingParent(path, packages) }, allowed);
    if (problem) problems.push(`${path}: ${problem}`);
  }
  // Version 1 has only this tree. Version 2 repeats it for old npm releases.
  for (const [path, name, { version, resolved, integrity, bundled }] of tree) {
    if (isLocal(version ?? '') && (resolved === undefined || isLocal(resolved))) continue;
    const alias = /^npm:(@?[^@]+)@(.+)$/.exec(version);
    const entry = { name: alias?.[1] ?? name, version: alias?.[2] ?? version, integrity };
    // Only a nested package can be part of another one's archive.
    entry.inBundle = bundled && path !== name;
    entry.resolved = resolved;
    let problem;
    if (!VERSION.test(entry.version ?? '')) {
      // For git and URL packages, npm downloads from the version field.
      problem = resolved === undefined || resolved === version
        ? sourceProblem({ source: version, name, version, integrity }, allowed)
        : `version ${version} and resolved ${resolved} differ`;
    } else {
      problem = aliasProblem(name, alias?.[1], resolved) ?? npmEntryProblem(`node_modules/${name}`, entry, allowed);
    }
    if (problem) problems.push(`${path}: ${problem}`);
  }
  return problems;
}

// Version 6 starts registry packages with a slash and appends peers in parentheses.
const PNPM_KEY = /^\/?(@[^@/(]+\/[^@/(]+|[^@/(]+)@([^(]+)/;

function pnpmEntryProblem(key, entry, allowed) {
  const resolution = entry instanceof Map ? entry.get('resolution') : undefined;
  if (!(resolution instanceof Map)) return 'no resolution';
  const [type, tarball, integrity] = ['type', 'tarball', 'integrity'].map((field) => resolution.get(field));
  const [, name, version] = PNPM_KEY.exec(key) ?? [];
  for (const [field, expected] of [['name', name], ['version', version]]) {
    if (VERSION.test(version ?? '') && ![undefined, expected].includes(entry.get(field))) return `different ${field} ${entry.get(field)}`;
  }
  if (type === 'directory' && tarball === undefined) return undefined;
  if (type === 'git') {
    const repo = String(resolution.get('repo')).replace(/^([^/@]+@[^/:]+):(?!\/)/, 'ssh://$1/').replace(/^(?!git\+)/, 'git+');
    return sourceProblem({ source: `${repo}#${resolution.get('commit')}` }, allowed);
  }
  if (type !== undefined) return `unknown source type ${type}`;
  if (tarball !== undefined) {
    return isLocal(tarball) ? undefined : sourceProblem({ source: tarball, name, version, integrity }, allowed);
  }
  if (!VERSION.test(version ?? '')) return 'unknown source';
  return hasChecksum(integrity) ? undefined : 'no sha512 checksum';
}

/**
 * Direct dependencies that install another package than their name says, without
 * an alias in the specifier. Aliases between packages cannot be checked: pnpm
 * records only their result.
 */
function pnpmAliasProblems(document) {
  const at = (map, ...keys) => keys.reduce((value, key) => (value instanceof Map ? value.get(key) : undefined), map);
  const entries = (map) => (map instanceof Map ? [...map] : []);
  const projects = [['.', document], ...entries(document.get('importers'))];
  return projects.flatMap(([project, importer]) =>
    ['dependencies', 'devDependencies', 'optionalDependencies', 'configDependencies', 'packageManagerDependencies'].flatMap((field) =>
      entries(at(importer, field)).flatMap(([name, dependency]) => {
        const [, target, version] = PNPM_KEY.exec(at(dependency, 'version') ?? dependency) ?? [];
        if (target === undefined || target === name || !VERSION.test(version)) return [];
        let specifier = at(dependency, 'specifier') ?? '';
        const catalog = /^catalog:(.*)$/.exec(specifier);
        if (catalog) specifier = at(document, 'catalogs', catalog[1] || 'default', name, 'specifier') ?? '';
        const isDeclared = `${specifier}@`.startsWith(`npm:${target}@`);
        return isDeclared ? [] : [`${project} > ${name}: installs ${target}, but asks for ${specifier || 'no alias'}`];
      }),
    ),
  );
}

function checkPnpm(text, allowed) {
  const documents = parsePnpmLock(text);
  if (documents.length === 0) throw new Error('the file is empty');
  return documents.flatMap((document) => {
    const version = document.get('lockfileVersion');
    if (!['6.0', '6.1', '9.0'].includes(version)) throw new Error(`lockfileVersion ${version} is not supported`);
    const packages = document.get('packages') ?? new Map();
    if (!(packages instanceof Map)) throw new Error('packages is not a mapping');
    const problems = [...packages].flatMap(([key, entry]) => {
      const problem = pnpmEntryProblem(key, entry, allowed);
      return problem ? [`${key}: ${problem}`] : [];
    });
    // pnpm merges both sections, so a source placed here would be used as well.
    for (const [key, entry] of document.get('snapshots') ?? []) {
      if (entry instanceof Map && ['resolution', 'name', 'version'].some((field) => entry.has(field))) {
        problems.push(`${key}: unexpected source in snapshots`);
      }
    }
    return [...problems, ...pnpmAliasProblems(document)];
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
export function formatResults(results, level = 'error') {
  const escape = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  const property = (text) => escape(text).replaceAll(':', '%3A').replaceAll(',', '%2C');
  if (results.length === 0) return ['No lockfiles found.'];
  const lines = results.flatMap(({ path, problems }) => {
    if (problems.length === 0) return [`Checked ${JSON.stringify(path)}`];
    const shown = problems.slice(0, MAX_ANNOTATIONS);
    if (problems.length > shown.length) shown.push(`${problems.length - shown.length} more problems`);
    return shown.map((problem) => `::${level} file=${property(path)}::${escape(problem.slice(0, 500))}`);
  });
  // The runner also accepts `##[command]` in the middle of a line.
  return lines.map((line) => line.replaceAll('##[', '# #['));
}

if (import.meta.main) {
  try {
    const results = checkRepository(process.argv[2], parseSources(process.env.LOCKFILE_SOURCES));
    const reason = parseExceptions(process.env.EXCEPTIONS ?? '', ['lockfiles']).exceptions.get('lockfiles');
    for (const line of formatResults(results, reason ? 'warning' : 'error')) console.log(line);
    if (!reason && results.some(({ problems }) => problems.length > 0)) process.exitCode = 1;
  } catch (error) {
    console.error(`::error::${error.message.replace(/\s+/g, ' ')}`);
    process.exitCode = 1;
  }
}
