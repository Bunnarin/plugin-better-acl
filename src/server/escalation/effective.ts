import type { Collection } from '@nocobase/database';
import { allFields, grantsField, type Permission, toReadFields } from '../access';
import { RULE_ACTIONS, type RuleAction } from '../constants';
import type { PolicySnapshot } from './snapshot';

function fieldsOf(collection: Collection, action: RuleAction, permission: Permission) {
  if (action === 'destroy') {
    return null;
  }
  if (action !== 'create' && action !== 'update') {
    return toReadFields(collection, permission);
  }
  return allFields(collection).filter(
    (field) =>
      permission.allows.some((grant) => grantsField(grant, collection, field)) &&
      !permission.denies.some((rule) => !rule.condition && rule.fields?.has(field)),
  );
}

function describe(permission: Permission, fields: string[] | null) {
  const [first] = permission.allows;
  const isBlocked = !first || permission.denies.some((rule) => !rule.fields && !rule.condition);
  if (isBlocked && !permission.denies.length) {
    return null;
  }
  return {
    allowed: !isBlocked,
    /** Null means every field. */
    fields: isBlocked ? [] : fields,
    conditional:
      permission.allows.every(({ rule, condition }) => Boolean(rule ? rule.condition : condition)) ||
      permission.denies.some((rule) => Boolean(rule.condition)),
    sources: permission.allows.map(({ role, rule }) => ({
      role,
      rule: rule?.title ?? null,
      isDefault: Boolean(rule?.isDefault),
    })),
    denies: permission.denies.map((rule) => rule.title),
  };
}

/** What a role may do in the end, and which rules and roles that comes from. */
export function effectivePermissions(snapshot: PolicySnapshot, role: string) {
  const collections = [...snapshot.resolvers].flatMap(([dataSourceKey, resolver]) =>
    [...(resolver.db?.collections.values() ?? [])].flatMap((collection) => {
      const actions = RULE_ACTIONS.flatMap((action) => {
        const permission = resolver.permission([role], collection, action);
        const result = describe(permission, fieldsOf(collection, action, permission));
        return result ? [{ action, ...result }] : [];
      });
      return actions.length ? [{ dataSourceKey, name: collection.name, actions }] : [];
    }),
  );
  return {
    role,
    inherited: snapshot.store.expand([role]).filter((name) => name !== role),
    snippets: [...snapshot.snippets([role])].sort(),
    collections,
  };
}
