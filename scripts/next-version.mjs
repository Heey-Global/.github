// Reads existing tags from stdin and prints the next one.
// Usage: git tag --list 'v*' | node scripts/next-version.mjs <patch|minor|major>
import { readFileSync } from 'node:fs';

export function nextVersion(tags, bump) {
  const index = ['major', 'minor', 'patch'].indexOf(bump);
  if (index < 0) throw new Error(`Unknown version part: ${bump}`);
  const versions = tags
    .map((tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number))
    .filter(Boolean)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  if (versions.length === 0) return 'v1.0.0';
  const next = versions.at(-1).map((part, i) => (i < index ? part : i === index ? part + 1 : 0));
  return `v${next.join('.')}`;
}

if (import.meta.main) {
  console.log(nextVersion(readFileSync(0, 'utf8').split('\n'), process.argv[2]));
}
