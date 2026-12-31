// eslint-disable-next-line import-x/no-nodejs-modules -- Pure path computation follows ADR-0016.
import path from 'node:path';

import { normalizePathForIdentity } from './pathPolicy.ts';

/** Index a batch once. Lookups visit only the branch and its ancestors, never sibling trees. */
export class PathBranches {
  private readonly descendants = new Map<string, string[]>();
  private readonly exact = new Map<string, string[]>();

  public add(location: string, value: string): void {
    const key = normalizePathForIdentity(location);
    append(this.exact, key, value);
    for (const ancestor of ancestors(key)) {
      append(this.descendants, ancestor, value);
    }
  }

  public overlapping(location: string): string[] {
    const key = normalizePathForIdentity(location);
    return [
      ...this.exact.get(key) ?? [],
      ...this.descendants.get(key) ?? [],
      ...[...ancestors(key)].flatMap((ancestor) => this.exact.get(ancestor) ?? [])
    ];
  }
}

function* ancestors(key: string): Generator<string, void> {
  let current = key;
  while (path.dirname(current) !== current) {
    current = path.dirname(current);
    yield current;
  }
}

function append(index: Map<string, string[]>, key: string, value: string): void {
  const values = index.get(key) ?? [];
  values.push(value);
  index.set(key, values);
}
