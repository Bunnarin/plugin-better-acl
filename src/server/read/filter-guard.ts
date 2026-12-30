import type { Collection } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { DENIED_BY_OPERATOR } from '../deny-conditions';
import { EVERY_OPERATOR, VIOLATES_OPERATOR } from '../every-conditions';
import { VARIABLE_CONDITION_OPERATOR } from '../variable-conditions';
import type { Filter } from '../rule-store';
import type { ReadAccess } from '../access';
import { forbidden, unknownPath } from '../errors';
import type { AccessContext, ScopedRelation } from '../access-context';

// These operators compare with another column or bind value, which would sidestep the field checks.
const DENIED_OPERATORS = new Set([
  '$col',
  '$placeholder',
  '$values',
  DENIED_BY_OPERATOR,
  VARIABLE_CONDITION_OPERATOR,
  EVERY_OPERATOR,
  VIOLATES_OPERATOR,
]);

const isObject = (value: unknown): value is Filter => isPlainObject(value);

function keyPaths(prefix: string[], value: unknown): string[][] {
  const entries = Array.isArray(value) ? [...value.entries()] : isObject(value) ? Object.entries(value) : [];
  if (!entries.length) {
    return [prefix];
  }
  return entries.flatMap(([key, item]) => keyPaths([...prefix, ...String(key).split('.')], item));
}

/** Rewrites `{ name: 'x' }` to `{ 'person.name': 'x' }`. */
export function prefixFilter(filter: Filter, prefix: string): Filter {
  return Object.fromEntries(
    Object.entries(filter).map(([key, value]) => {
      if (key === '$and' || key === '$or') {
        const items = Array.isArray(value) ? value : Object.values(value as Filter);
        return [key, items.map((item) => prefixFilter(item as Filter, prefix))];
      }
      return [`${prefix}.${key}`, value];
    }),
  );
}

/**
 * Rejects filters on unreadable fields. Conditions on a scoped relation are narrowed to the records in scope, so a filter
 * cannot be used to test the values of hidden related records.
 */
export async function guardFilter(
  context: AccessContext,
  collection: Collection,
  access: ReadAccess,
  filter: unknown,
): Promise<Filter | undefined> {
  if (filter === undefined || filter === null) {
    return undefined;
  }
  if (!isObject(filter)) {
    throw unknownPath('filter');
  }
  const parts: Filter[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') {
      const items = Array.isArray(value) ? value : isObject(value) ? Object.values(value) : [];
      const guarded = await Promise.all(items.map((item) => guardFilter(context, collection, access, item)));
      parts.push({ [key]: guarded.filter(Boolean) });
      continue;
    }
    if (key === '$not') {
      const inner = await guardFilter(context, collection, access, value);
      // Narrowing inside a negation would widen the result.
      if (JSON.stringify(inner) !== JSON.stringify(value)) {
        throw forbidden(key);
      }
      parts.push({ [key]: value });
      continue;
    }
    const scoped = new Map<string, ScopedRelation>();
    for (const path of keyPaths(key.split('.'), value)) {
      const invalid = path.find(
        (item) => item.startsWith('$') && (!context.db.operators.has(item) || DENIED_OPERATORS.has(item)),
      );
      if (invalid) {
        throw unknownPath(invalid);
      }
      const end = path.findIndex((item) => item.startsWith('$'));
      const segments = (end === -1 ? path : path.slice(0, end)).filter((item) => !/^\d+$/.test(item));
      if (!segments.length) {
        throw unknownPath(path.join('.'));
      }
      for (const relation of await context.checkPath(collection, access, segments)) {
        scoped.set(relation.path, relation);
      }
    }
    if (scoped.size) {
      const scopes = [...scoped.values()].map((relation) => prefixFilter(relation.filter, relation.path));
      parts.push({ $and: [{ [key]: value }, ...scopes] });
    } else {
      parts.push({ [key]: value });
    }
  }
  if (new Set(parts.flatMap(Object.keys)).size === parts.length) {
    return Object.assign({}, ...parts);
  }
  return { $and: parts };
}
