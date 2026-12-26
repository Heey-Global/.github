// Sync labels.yml to every repository selected in the GitHub App installation.
// Read-only unless --apply is passed. Requires GH_TOKEN (installation token).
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
    // The path names the repository, which must not reach the public log.
    if (!response.ok) throw new Error(`${method} failed with HTTP ${response.status}`);
    return response.json();
  }
  async function pages(path, pick) {
    const items = [];
    for (let page = 1; ; page += 1) {
      const batch = pick(await request('GET', `${path}?per_page=100&page=${page}`));
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  }
  return {
    repositories: () => pages('/installation/repositories', (body) => body.repositories),
    list: (repo) => pages(`/repos/${repo}/labels`, (body) => body),
    create: (repo, { name, color }) => request('POST', `/repos/${repo}/labels`, { name, color }),
    recolor: (repo, name, color) =>
      request('PATCH', `/repos/${repo}/labels/${encodeURIComponent(name)}`, { color }),
  };
}

/** Returns the Markdown report and whether any repository needs attention. */
export async function run(client, desired, { apply, log = console.log }) {
  const repositories = await client.repositories();
  if (repositories.length === 0) throw new Error('The GitHub App has no selected repositories.');

  const rows = [];
  let failed = false;
  for (const repository of repositories) {
    // This repository is public, and so are its logs and run summaries.
    const title =
      repository.visibility === 'public'
        ? repository.full_name
        : `non-public repository (id ${repository.id})`;
    const add = (label, before, after, result) => {
      rows.push(`| ${title} | ${label} | ${before} | ${after} | ${result} |`);
      log(`${title}: ${label} ${before} -> ${after} (${result})`);
    };
    if (repository.archived || repository.fork) {
      add('-', '-', '-', repository.archived ? 'skipped: archived' : 'skipped: fork');
      continue;
    }
    try {
      const plan = await syncRepository(client, repository.full_name, desired, {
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
      if (plan.conflicts.length > 0) failed = true;
      if (changes + plan.conflicts.length === 0) add('all', '-', '-', 'up to date');
      else if (apply && changes > 0) add('all changes', '-', '-', 'applied and verified');
    } catch (error) {
      // Continue so one repository cannot hold back the others.
      failed = true;
      add('-', '-', '-', `error: ${error.message}`);
    }
  }
  const report = [
    `### Label sync (${apply ? 'apply' : 'dry run'})`,
    '',
    '| Repository | Label | Before | After | Result |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
  return { report, failed };
}

async function main() {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('GH_TOKEN is required.');
  const desired = parseLabels(readFileSync(new URL('../labels.yml', import.meta.url), 'utf8'));
  const { report, failed } = await run(
    createClient(token, { apiUrl: process.env.GITHUB_API_URL }),
    desired,
    { apply: process.argv.includes('--apply') },
  );
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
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
