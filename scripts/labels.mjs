// Parse labels.yml, plan label changes and apply them through a small client.
// No dependencies on purpose: the sync runs with write access in every caller.

export const REQUIRED_LABELS = [
  'staging',
  'production',
  'dependencies',
  'security',
  'breaking-change',
];

/** Parse the restricted labels.yml format. Throws with every problem found. */
export function parseLabels(text) {
  const labels = [];
  const problems = [];
  let current;
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(#.*)?$/.test(line)) return;
    const name = /^- name: ([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(line);
    const color = /^ {2}color: "([^"]*)"$/.exec(line);
    if (name) {
      current = { name: name[1] };
      labels.push(current);
    } else if (color && current && current.color === undefined) {
      current.color = color[1];
    } else {
      problems.push(`line ${index + 1}: unexpected content`);
    }
  });

  const seen = new Set();
  for (const { name, color } of labels) {
    if (seen.has(name)) problems.push(`${name}: duplicate name`);
    seen.add(name);
    if (!/^[0-9A-Fa-f]{6}$/.test(color ?? '')) {
      problems.push(`${name}: color must be six hex digits without #`);
    }
  }
  for (const name of REQUIRED_LABELS) {
    if (!seen.has(name)) problems.push(`${name}: required label is missing`);
  }
  if (problems.length > 0) throw new Error(`Invalid labels.yml:\n- ${problems.join('\n- ')}`);
  return labels;
}

/** Compare the shared labels with the labels of one repository. */
export function planChanges(desired, existing) {
  const create = [];
  const recolor = [];
  const conflicts = [];
  for (const { name, color } of desired) {
    // GitHub label names are unique regardless of case, so `Security` blocks
    // creating `security`. Renaming it is a decision for the repository.
    const match = existing.find((label) => label.name.toLowerCase() === name);
    if (!match) create.push({ name, color });
    else if (match.name !== name) conflicts.push({ name, existing: match.name });
    else if (match.color.toLowerCase() !== color.toLowerCase()) {
      recolor.push({ name, from: match.color, to: color });
    }
  }
  return { create, recolor, conflicts };
}

/**
 * Sync one repository. `client` provides list, create and recolor.
 * `onPlan` receives the plan before the first write so that the previous
 * colors are on record even when a later request fails.
 */
export async function syncRepository(client, repository, desired, { apply, onPlan = () => {} }) {
  const plan = planChanges(desired, await client.list(repository));
  onPlan(plan);
  if (!apply || plan.create.length + plan.recolor.length === 0) return plan;

  for (const label of plan.create) await client.create(repository, label);
  for (const { name, to } of plan.recolor) await client.recolor(repository, name, to);

  const rest = planChanges(desired, await client.list(repository));
  if (rest.create.length + rest.recolor.length > 0) {
    throw new Error('labels still differ after the update');
  }
  return plan;
}
