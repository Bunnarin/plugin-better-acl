/** The roles that each role inherits from directly. */
export type RoleParents = Map<string, string[]>;

/** Adds every role that the given roles inherit from, also indirectly. */
export function expandRoles(parents: RoleParents, roles: string[]): string[] {
  const found = new Set(roles);
  // Sets also visit the items that are added on the way.
  for (const role of found) {
    parents.get(role)?.forEach((parent) => found.add(parent));
  }
  return [...found];
}

/** Returns why the parents of a role are invalid, or null when they are valid. */
export function validateParents(parents: RoleParents, roleName: unknown, names: unknown): string | null {
  if (typeof roleName !== 'string' || !roleName) {
    return 'roleName is required';
  }
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !name)) {
    return 'parents must be a list of role names';
  }
  if (roleName === 'root' || names.includes('root')) {
    return 'root cannot take part in inheritance';
  }
  if (expandRoles(new Map(parents).set(roleName, names), names).includes(roleName)) {
    return `${roleName} would inherit from itself`;
  }
  return null;
}
