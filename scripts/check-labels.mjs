import { readFileSync } from 'node:fs';
import { parseLabels } from './labels.mjs';

try {
  const labels = parseLabels(readFileSync(new URL('../labels.yml', import.meta.url), 'utf8'));
  console.log(`labels.yml is valid (${labels.length} labels).`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
