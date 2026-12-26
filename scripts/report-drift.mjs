// Usage: node scripts/report-drift.mjs <labels.yml>
// Writes the drift report to the run summary. Drift never fails the run.
import { appendFileSync, readFileSync } from 'node:fs';
import { createChecks, formatReport, runChecks } from './drift.mjs';
import { createRequest } from './github.mjs';
import { parseLabels } from './labels.mjs';

const { env } = process;
const checks = createChecks({
  request: createRequest(env.GH_TOKEN, { apiUrl: env.GITHUB_API_URL }),
  repository: env.GITHUB_REPOSITORY,
  labels: parseLabels(readFileSync(process.argv[2], 'utf8')),
  workflowSha: env.WORKFLOW_SHA,
  latestComponent: env.LATEST_COMPONENT,
  now: Date.now(),
});
const results = await runChecks(checks, env.EXCEPTIONS);
for (const { check, status, detail } of results) console.log(`${check}: ${status} ${detail}`);
if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, formatReport(results));
const drift = results.filter(({ status }) => status === 'drift').length;
if (drift > 0) console.log(`::warning::${drift} deviations from the shared standard. See the run summary.`);
