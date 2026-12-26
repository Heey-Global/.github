// Sync a labels file to GITHUB_REPOSITORY with that repository's own token.
// Usage: GH_TOKEN=... node scripts/sync-labels.mjs <labels.yml> [--apply]
// Read-only unless --apply is passed.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseLabels, syncRepository } from './labels.mjs';

export function createClient(token, { fetchImpl = fetch, apiUrl = 'https://api.github.com' } = {}) {
  async function request(method, path, body) {
    const response = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${method} ${path} failed with HTTP ${response.status}`);
    return response.json();
  }
  return {
    async list(repo) {
      const labels = [];
      for (let page = 1; ; page += 1) {
        const batch = await request('GET', `/repos/${repo}/labels?per_page=100&page=${page}`);
        labels.push(...batch);
        if (batch.length < 100) return labels;
      }
    },
    create: (repo, { name, color }) => request('POST', `/repos/${repo}/labels`, { name, color }),
    recolor: (repo, name, color) =>
      request('PATCH', `/repos/${repo}/labels/${encodeURIComponent(name)}`, { color }),
  };
}

/** Returns the Markdown report and whether the repository needs attention. */
export async function run(client, repository, desired, { apply, log = console.log }) {
  const rows = [];
  let failed = false;
  const add = (label, before, after, result) => {
    rows.push(`| ${label} | ${before} | ${after} | ${result} |`);
    log(`${label}: ${before} -> ${after} (${result})`);
  };
  try {
    const plan = await syncRepository(client, repository, desired, {
      apply,
      onPlan: ({ create, recolor, conflicts }) => {
        const result = apply ? 'applying' : 'would change';
        for (const { name, color } of create) add(name, 'missing', `#${color}`, result);
        for (const { name, from, to } of recolor) add(name, `#${from}`, `#${to}`, result);
        for (const { name, existing } of conflicts) {
          add(name, `\`${existing}\``, '-', 'conflict: name differs in case');
        }
      },
    });
    const changes = plan.create.length + plan.recolor.length;
    failed = plan.conflicts.length > 0;
    if (changes === 0 && !failed) add('all', '-', '-', 'up to date');
    else if (apply && changes > 0) add('all changes', '-', '-', 'applied and verified');
  } catch (error) {
    // Keep the rows: they hold the previous colors of a partial update.
    failed = true;
    add('-', '-', '-', `error: ${error.message}`);
  }
  const report = [
    `### Label sync (${apply ? 'apply' : 'dry run'})`,
    '',
    '| Label | Before | After | Result |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
  return { report, failed };
}

async function main() {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_STEP_SUMMARY } = process.env;
  const [file, ...options] = process.argv.slice(2);
  if (!GH_TOKEN || !GITHUB_REPOSITORY || !file) {
    throw new Error('GH_TOKEN, GITHUB_REPOSITORY and a labels file are required.');
  }
  const { report, failed } = await run(
    createClient(GH_TOKEN, { apiUrl: GITHUB_API_URL }),
    GITHUB_REPOSITORY,
    parseLabels(readFileSync(file, 'utf8')),
    { apply: options.includes('--apply') },
  );
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, report);
  if (failed) {
    console.error('::error::Label sync found conflicts or errors. See the run summary.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
