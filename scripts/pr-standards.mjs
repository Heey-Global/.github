// Pull request checks. Usage: node scripts/pr-standards.mjs <title|breaking-change>
// Titles and descriptions are untrusted: they are read from the event file and
// never pass through a shell.
import { readFileSync } from 'node:fs';
import { createRequest } from './github.mjs';

const TITLE =
  /^(feat|fix|perf|revert|build|chore|ci|docs|style|refactor|test)(\([^()\s]+\))?(!)?: \S.*$/;

export const isValidTitle = (title) => !/[\r\n]/.test(title) && TITLE.test(title);

export function isBreaking({ title, body, user }) {
  if (TITLE.exec(title)?.[3]) return true;
  // Update bots quote upstream release notes, whose breaking changes are not
  // breaking changes of this repository.
  if (['renovate[bot]', 'dependabot[bot]'].includes(user?.login)) return false;
  return /^BREAKING[ -]CHANGE: \S/m.test(body ?? '');
}

/** Adds the label when needed and returns a message. Never removes it. */
export async function labelBreaking(request, repository, pullRequest) {
  if (!isBreaking(pullRequest)) return 'No breaking change declared.';
  if (pullRequest.labels.some(({ name }) => name === 'breaking-change')) return 'Already labelled.';
  try {
    await request('POST', `/repos/${repository}/issues/${pullRequest.number}/labels`, {
      labels: ['breaking-change'],
    });
    return 'Added breaking-change.';
  } catch (error) {
    // Forks and Dependabot get a read-only token. Any other 403 is a failure.
    const readOnly =
      pullRequest.head.repo?.full_name !== repository ||
      pullRequest.user.login === 'dependabot[bot]';
    if (error.status !== 403 || !readOnly) throw error;
    return '::notice::This pull request is a breaking change. Add the label breaking-change by hand; the token is read-only.';
  }
}

async function main() {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_EVENT_PATH } = process.env;
  const { pull_request: pullRequest } = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
  const command = process.argv[2];
  if (command === 'title') {
    if (isValidTitle(pullRequest.title)) return console.log('The title is valid.');
    throw new Error(
      'Use a Conventional Commit title, such as "fix(server): reject stale tokens". Add ! before the colon for breaking changes.',
    );
  }
  if (command === 'breaking-change') {
    const request = createRequest(GH_TOKEN, { apiUrl: GITHUB_API_URL });
    return console.log(await labelBreaking(request, GITHUB_REPOSITORY, pullRequest));
  }
  throw new Error(`Unknown command: ${command}`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
