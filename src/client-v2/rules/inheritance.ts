import type { RoleInheritance } from './types';

/** The role itself and every role that inherits from it. Choosing one of them as a parent would close a circle. */
export function descendantsOf(roleName: string, rows: RoleInheritance[]): Set<string> {
  const found = new Set([roleName]);
  // Sets also visit the items that are added on the way.
  for (const name of found) {
    rows.filter(({ parents }) => parents.includes(name)).forEach((row) => found.add(row.roleName));
  }
  return found;
}
