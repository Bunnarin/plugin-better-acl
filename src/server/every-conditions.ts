import { isPlainObject } from '@nocobase/utils';
import type { Filter } from './rule-store';

/** Stands for the result of a condition with `$every` in queries. The value is the id of the condition. */
export const EVERY_OPERATOR = '$everyRelated';
/** Finds the related records that do not meet such a condition. */
export const VIOLATES_OPERATOR = '$violatesEvery';

const isObject = (value: unknown): value is Filter => isPlainObject(value);

const hasEvery = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(hasEvery)
    : isObject(value) && Object.entries(value).some(([key, item]) => key === '$every' || hasEvery(item));

/** Separates the `$every` option from the operators next to it. */
export function splitEvery(tests: unknown): { every: boolean; tests: unknown } {
  if (!isObject(tests) || !('$every' in tests)) {
    return { every: false, tests };
  }
  const { $every: every, ...rest } = tests;
  if (typeof every !== 'boolean' || !Object.keys(rest).length) {
    throw new Error('$every must be true or false, next to another operator');
  }
  return { every, tests: rest };
}

/**
 * Replaces every condition with `$every`, such as `{ roles: { level: { $lt: 5, $every: true } } }`. Without it, a
 * condition on related records holds as soon as one of them matches.
 */
export function mapEveryConditions(filter: Filter, replace: (path: string[], tests: unknown) => Filter): Filter {
  if (!hasEvery(filter)) {
    return filter;
  }
  const parts: Filter[] = [];

  /** Returns what is left of the value, or undefined when nothing is. */
  const extract = (path: string[], value: unknown): unknown => {
    if (!hasEvery(value)) {
      return value;
    }
    if (!isObject(value)) {
      throw new Error('$every must be on a field of related records');
    }
    if ('$every' in value) {
      const { every, tests } = splitEvery(value);
      if (path.length < 2) {
        throw new Error('$every must be on a field of related records');
      }
      if (!every) {
        return tests;
      }
      parts.push(replace(path, tests));
      return undefined;
    }
    const rest = Object.entries(value).flatMap(([key, item]) => {
      if (key.startsWith('$') && hasEvery(item)) {
        throw new Error(`$every cannot be inside ${key} below a field`);
      }
      const left = extract([...path, ...key.split('.')], item);
      return left === undefined ? [] : [[key, left]];
    });
    return rest.length ? Object.fromEntries(rest) : undefined;
  };

  for (const [key, value] of Object.entries(filter)) {
    if ((key === '$and' || key === '$or') && Array.isArray(value)) {
      parts.push({ [key]: value.map((item) => (isObject(item) ? mapEveryConditions(item, replace) : item)) });
      continue;
    }
    if (key.startsWith('$') && hasEvery(value)) {
      throw new Error(`$every cannot be inside ${key}`);
    }
    const left = extract(key.split('.'), value);
    if (left !== undefined) {
      parts.push({ [key]: left });
    }
  }
  return parts.length === 1 ? parts[0] : { $and: parts };
}
