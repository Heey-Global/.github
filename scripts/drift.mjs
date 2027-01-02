// Read-only drift checks against the shared release standard.
// A check returns nothing when it passes, or throws Drift, Unknown or Skip.
import { matchesGlob } from 'node:path/posix';
import { planChanges } from './labels.mjs';

class Drift extends Error {}
class Unknown extends Error {}
class Skip extends Error {}

const SEMVER_TAG = /^(?:([a-z0-9]+(?:-[a-z0-9]+)*)-)?v(\d+)\.(\d+)\.(\d+)$/;
// GitHub records a merge in the Verity app under the app's bot account. Only
// people can merge there: Verity refuses merge requests from agent sandboxes
// (Heey-Global/verity, packages/server/src/brokered-forge-rest.ts).
const MERGES_FOR_PEOPLE = ['verity-fcgzv6b1[bot]'];
const RENOVATE_FILES = ['renovate.json', '.github/renovate.json', '.renovaterc.json', '.renovaterc'];

/** `v1.2.3` belongs to component `root`, `api-v1.2.3` to `api`. */
export function parseTag(tag) {
  const match = SEMVER_TAG.exec(tag);
  return match && { component: match[1] ?? 'root', version: match.slice(2).map(Number) };
}
const newer = (a, b) => a.map((part, i) => part - b[i]).find((d) => d !== 0) > 0;

/** Newest release per component, optionally without prereleases. */
export function newestReleases(releases, { stable = false } = {}) {
  const newest = new Map();
  for (const release of releases) {
    const parsed = parseTag(release.tag_name);
    if (!parsed || release.draft || (stable && release.prerelease)) continue;
    const known = newest.get(parsed.component);
    if (!known || newer(parsed.version, known.version)) {
      newest.set(parsed.component, { ...release, version: parsed.version });
    }
  }
  return newest;
}

/** Problems with the naming keys across all Release Please configs. */
export function releasePleaseProblems(configs) {
  const packages = configs.flatMap((config) =>
    Object.entries(config.packages ?? {}).map(([path, own]) => ({ ...config, ...own, path })),
  );
  const monorepo = packages.length > 1;
  return packages.flatMap((entry) => {
    const name = entry.component ?? entry['package-name'];
    const id = name ?? entry.path;
    const prefixed = entry['include-component-in-tag'] !== false;
    const problems = [];
    if (prefixed !== monorepo) {
      problems.push(`${id}: tag ${monorepo ? 'needs a' : 'must not have a'} component prefix`);
    }
    if (entry['include-v-in-tag'] === false) problems.push(`${id}: tag needs the v`);
    if ((entry['tag-separator'] ?? '-') !== '-') problems.push(`${id}: tag separator must be -`);
    if (monorepo && name && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
      problems.push(`${id}: component must be lowercase with hyphens`);
    }
    return problems;
  });
}

/** Whether a ruleset's ref conditions (fnmatch patterns) cover a tag. */
export function coversTag({ include = [], exclude = [] }, tag) {
  const matches = (pattern) => pattern === '~ALL' || matchesGlob(`refs/tags/${tag}`, pattern);
  return include.some(matches) && !exclude.some(matches);
}

const MERGE_SETTINGS = `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed squashMergeCommitTitle
  }
}`;

/** `context` provides request, repository, labels, workflowSha, latestComponent, now. */
export function createChecks(context) {
  const { request, repository } = context;
  const cache = new Map();
  // Checks share responses, and a denied request is unknown, never passed.
  const get = (path, root = `/repos/${repository}`) => {
    const url = `${root}${path}`;
    if (!cache.has(url)) cache.set(url, request('GET', url));
    return cache.get(url);
  };
  const getOptional = (path) =>
    get(path).catch((error) => {
      if (error.status === 404) return undefined;
      throw error;
    });
  const json = async (path) => {
    const file = await getOptional(`/contents/${path}`);
    if (!file) return undefined;
    try {
      return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    } catch {
      throw new Unknown(`${path} is not plain JSON`);
    }
  };
  const getAll = async (path) => {
    const items = [];
    for (let page = 1; ; page += 1) {
      const batch = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  };
  // All pages: a rarely released component is easily older than 100 releases.
  const releases = () => getAll('/releases');
  const branchRules = async () => {
    const { default_branch: branch } = await get('');
    return get(`/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
  };

  return {
    'renovate-preset': async () => {
      for (const path of RENOVATE_FILES) {
        const config = await json(path);
        if (!config) continue;
        const presets = (config.extends ?? []).map((preset) => preset.toLowerCase());
        if (presets.includes('local>heey-global/.github')) return;
        throw new Drift(`${path} does not extend local>Heey-Global/.github`);
      }
      for (const path of ['renovate.json5', '.github/renovate.json5', '.renovaterc.json5']) {
        if (await getOptional(`/contents/${path}`)) throw new Unknown(`${path} is not plain JSON`);
      }
      if ((await json('package.json'))?.renovate) throw new Unknown('configured in package.json');
      throw new Drift('no Renovate configuration found');
    },
    'package-version': async () => {
      const source = '/repos/Heey-Global/.github';
      const releases = (await get('/releases?per_page=100', source)).filter(
        ({ tag_name: tag, draft, prerelease }) =>
          !draft && !prerelease && parseTag(tag)?.component === 'root',
      );
      if (releases.length === 0) throw new Unknown('the standards package has no release');
      // Renovate waits three days and then needs a merge, so a project may stay
      // on the newest release that is older than a week.
      const isRecent = ({ published_at: date }) => context.now - Date.parse(date) < 7 * 86_400_000;
      const settled = newestReleases(releases.filter((release) => !isRecent(release))).get('root');
      const accepted = [...releases.filter(isRecent), ...(settled ? [settled] : [])];
      for (const { tag_name: tag } of accepted) {
        const { sha } = await get(`/commits/${tag}`, source);
        if (sha === context.workflowSha) return;
      }
      throw new Drift(`not on ${newestReleases(releases).get('root').tag_name}`);
    },
    labels: async () => {
      const { create, recolor, conflicts } = planChanges(context.labels, await getAll('/labels'));
      const names = [...create, ...recolor, ...conflicts].map(({ name }) => name);
      if (names.length > 0) throw new Drift(`differs: ${names.join(', ')}`);
    },
    'bot-labels': async () => {
      const pulls = await get('/pulls?state=all&sort=created&direction=desc&per_page=100');
      const pull = pulls.find(({ user }) =>
        ['renovate[bot]', 'dependabot[bot]'].includes(user?.login),
      );
      if (!pull) throw new Skip('no recent update pull request');
      if (!pull.labels.some(({ name }) => name === 'dependencies')) {
        throw new Drift(`#${pull.number}, the newest update, lacks dependencies`);
      }
    },
    'release-please': async () => {
      const files = (await get('/contents/')).filter(({ name }) =>
        /^release-please-config.*\.json$/.test(name),
      );
      if (files.length === 0) throw new Skip('Release Please is not used');
      const configs = await Promise.all(files.map(({ name }) => json(name)));
      const problems = releasePleaseProblems(configs);
      if (problems.length > 0) throw new Drift(problems.join('; '));
    },
    'release-tags': async () => {
      // Recent ones only: older tags are kept as they are.
      const recent = (await releases())
        .filter(({ draft, prerelease }) => !draft && !prerelease)
        .slice(0, 20);
      if (recent.length === 0) throw new Skip('no stable releases');
      const wrong = recent.map(({ tag_name: tag }) => tag).filter((tag) => !parseTag(tag));
      if (wrong.length > 0) throw new Drift(`not in the form v1.2.3 or api-v1.2.3: ${wrong.join(', ')}`);
    },
    'release-titles': async () => {
      const newest = [...newestReleases(await releases()).values()];
      if (newest.length === 0) throw new Skip('no releases');
      const wrong = newest.filter(({ name, tag_name: tag }) => name !== tag);
      if (wrong.length > 0) {
        throw new Drift(wrong.map(({ name, tag_name: tag }) => `${tag} is titled "${name}"`).join('; '));
      }
    },
    'immutable-releases': async () => {
      const newest = [...newestReleases(await releases()).values()];
      if (newest.length === 0) throw new Skip('no releases');
      if (newest.some(({ immutable }) => immutable === undefined)) throw new Unknown('not reported');
      const open = newest.filter(({ immutable }) => !immutable).map(({ tag_name: tag }) => tag);
      if (open.length > 0) throw new Drift(`not immutable: ${open.join(', ')}`);
    },
    latest: async () => {
      const stable = newestReleases(await releases(), { stable: true });
      if (stable.size === 0) throw new Skip('no stable releases');
      const component =
        context.latestComponent || (stable.size === 1 ? [...stable.keys()][0] : undefined);
      if (!component) throw new Drift('several components, but latest-component is not set');
      // GitHub always marks one stable release, so `none` cannot be verified.
      if (component === 'none') throw new Skip('no component is meant to be "Latest"');
      const latest = await getOptional('/releases/latest');
      const expected = stable.get(component)?.tag_name;
      if (!expected) throw new Drift(`no stable release of ${component}`);
      if (latest?.tag_name !== expected) {
        throw new Drift(`"Latest" is ${latest?.tag_name ?? 'unset'}, expected ${expected}`);
      }
    },
    'squash-merge': async () => {
      // REST shows these settings only to tokens with write access.
      const [owner, name] = repository.split('/');
      const { data } = await request('POST', '/graphql', { query: MERGE_SETTINGS, variables: { owner, name } });
      const repo = data?.repository;
      if (typeof repo?.squashMergeAllowed !== 'boolean') throw new Unknown('not visible to this token');
      const problems = [];
      if (!repo.squashMergeAllowed || repo.mergeCommitAllowed || repo.rebaseMergeAllowed) {
        problems.push('allow squash merging only');
      }
      // Otherwise a single-commit pull request bypasses the checked title.
      if (repo.squashMergeCommitTitle !== 'PR_TITLE') {
        problems.push('use the pull request title for squash commits');
      }
      if (problems.length > 0) throw new Drift(problems.join('; '));
    },
    'tag-protection': async () => {
      const newest = [...newestReleases(await releases()).values()];
      if (newest.length === 0) throw new Skip('no releases');
      const active = (await get('/rulesets?includes_parents=true&per_page=100')).filter(
        ({ target, enforcement }) => target === 'tag' && enforcement === 'active',
      );
      const rulesets = await Promise.all(
        active.map(({ id }) => get(`/rulesets/${id}?includes_parents=true`)),
      );
      // Rulesets add up, so each rule may come from a different one.
      const isProtected = (tag) =>
        ['deletion', 'update'].every((rule) =>
          rulesets.some(
            ({ rules, conditions }) =>
              rules.some(({ type }) => type === rule) && coversTag(conditions?.ref_name ?? {}, tag),
          ),
        );
      const open = newest.map(({ tag_name: tag }) => tag).filter((tag) => !isProtected(tag));
      if (open.length > 0) throw new Drift(`can be moved or deleted: ${open.join(', ')}`);
    },
    'digest-age': async () => {
      const required = (await branchRules())
        .flatMap(({ type, parameters }) => (type === 'workflows' ? parameters.workflows : []))
        .some(({ path }) => path === '.github/workflows/digest-age-check.yml');
      if (!required) throw new Drift('the digest-age workflow is not required');
    },
    'production-approval': async () => {
      // A person's merge is the approval, so a bot must not have merged any.
      // One week also covers a few missed daily runs.
      const since = new Date(context.now - 7 * 86_400_000).toISOString();
      const issues = await getAll(`/issues?state=closed&labels=production&since=${since}`);
      const merged = issues.filter(({ pull_request: pull }) => pull?.merged_at >= since);
      if (merged.length === 0) throw new Skip('no pull request labeled production merged in the last week');
      const pulls = await Promise.all(merged.map(({ number }) => get(`/pulls/${number}`)));
      const byBot = pulls.filter(
        ({ merged_by: merger }) =>
          merger && merger.type !== 'User' && !MERGES_FOR_PEOPLE.includes(merger.login),
      );
      if (byBot.length > 0) {
        throw new Drift(`not merged by a person: ${byBot.map(({ number }) => `#${number}`).join(', ')}`);
      }
      if (pulls.some(({ merged_by: merger }) => !merger)) throw new Unknown('merged by an unknown account');
    },
  };
}

/** Lines of `check: reason`. Invalid lines are reported instead of ignored. */
export function parseExceptions(text, known) {
  const exceptions = new Map();
  const problems = [];
  for (const line of text.split('\n').map((entry) => entry.trim()).filter(Boolean)) {
    const [, check, reason] = /^([a-z-]+):\s*(\S.*)$/.exec(line) ?? [];
    if (known.includes(check)) exceptions.set(check, reason);
    else problems.push(line);
  }
  return { exceptions, problems };
}

export async function runChecks(checks, exceptionText = '') {
  const { exceptions, problems } = parseExceptions(exceptionText, [
    ...Object.keys(checks),
    'lockfiles', // Used by lockfiles.mjs on pull requests.
  ]);
  const results = await Promise.all(
    Object.entries(checks).map(async ([check, execute]) => {
      try {
        await execute();
        return { check, status: 'ok', detail: exceptions.has(check) ? 'exception no longer needed' : '' };
      } catch (error) {
        if (error instanceof Skip) return { check, status: 'not applicable', detail: error.message };
        if (!(error instanceof Drift)) return { check, status: 'unknown', detail: error.message };
        return exceptions.has(check)
          ? { check, status: 'exception', detail: `${error.message}. Reason: ${exceptions.get(check)}` }
          : { check, status: 'drift', detail: error.message };
      }
    }),
  );
  for (const line of problems) {
    results.push({ check: 'exceptions', status: 'drift', detail: `invalid entry: ${line}` });
  }
  return results;
}

export function formatReport(results) {
  const icons = { ok: '✅', drift: '⚠️', unknown: '❔', exception: '📝', 'not applicable': '➖' };
  const cell = (text) => text.replaceAll('|', '\\|').replaceAll('<', '&lt;').replace(/\s+/g, ' ');
  return [
    '### Drift from the shared standard',
    '',
    '| Check | Result | Details |',
    '| --- | --- | --- |',
    ...results.map(({ check, status, detail }) => `| ${check} | ${icons[status]} ${status} | ${cell(detail)} |`),
    '',
  ].join('\n');
}
