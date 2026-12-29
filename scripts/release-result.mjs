// Titles the releases Release Please just created with their exact tag and
// passes them on as one JSON list, because a reusable workflow cannot forward
// outputs whose names depend on the package paths.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequest } from './github.mjs';

/** Releases from the outputs of release-please-action, one per released path. */
export function parseReleases(outputs) {
  return JSON.parse(outputs.paths_released || '[]').map((path) => {
    const read = (key) => {
      const value = outputs[path === '.' ? key : `${path}--${key}`];
      if (!value) throw new Error(`Release Please reported no ${key} for ${path}`);
      return value;
    };
    return { path, id: Number(read('id')), tag: read('tag_name'), version: read('version'), sha: read('sha') };
  });
}

/** In a monorepo Release Please writes `api: v1.2.3` and has no setting for it. */
export async function setTitles(request, repository, releases) {
  for (const { id, tag } of releases) {
    const { name } = await request('GET', `/repos/${repository}/releases/${id}`);
    if (name !== tag) await request('PATCH', `/repos/${repository}/releases/${id}`, { name: tag });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELEASE_OUTPUTS, GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, GH_TOKEN } = process.env;
  const releases = parseReleases(JSON.parse(RELEASE_OUTPUTS));
  // First, so that a failed title does not hide a release from later jobs.
  appendFileSync(GITHUB_OUTPUT, `released=${releases.length > 0}\nreleases=${JSON.stringify(releases)}\n`);
  appendFileSync(GITHUB_STEP_SUMMARY, `${releases.map(({ tag }) => `- Released \`${tag}\``).join('\n') || 'No release created.'}\n`);
  try {
    await setTitles(createRequest(GH_TOKEN), GITHUB_REPOSITORY, releases);
  } catch (error) {
    // The drift report lists wrong titles; they must not stop a build.
    console.log(`::warning::Release title not set: ${error.message}`);
  }
}
