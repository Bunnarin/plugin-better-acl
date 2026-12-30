import type { Collection } from '@nocobase/database';
import { Op } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { EVERY_OPERATOR, mapEveryConditions } from './every-conditions';
import type { Filter, Rule } from './rule-store';

/**
 * Conditions with a variable on the left, such as `{ "{{$user.faculty.id}}": { "$eq": 1 } }`. They do not depend on the
 * record, so they are decided once per request. In queries this operator stands for the result.
 */
export const VARIABLE_CONDITION_OPERATOR = '$variableCondition';

export type Variables = Record<string, unknown>;

const VARIABLE_KEY = /^\{\{\s*(\$user\.[\w.]+|\$nRole|\$env\.\w+)\s*\}\}$/;
const ENV_VALUE = /^\{\{\s*\$env\.(\w+)\s*\}\}$/;

const isObject = (value: unknown): value is Filter => isPlainObject(value);

const hasVariableKey = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(hasVariableKey)
    : isObject(value) && Object.entries(value).some(([key, item]) => key.includes('{{') || hasVariableKey(item));

/** Replaces every condition on a variable. Throws when one is in a place where it has no clear meaning. */
export function mapVariableConditions(filter: Filter, replace: (variable: string, value: unknown) => Filter): Filter {
  if (!hasVariableKey(filter)) {
    return filter;
  }
  const parts = Object.entries(filter).map(([key, value]): Filter => {
    if ((key === '$and' || key === '$or') && Array.isArray(value)) {
      return { [key]: value.map((item) => (isObject(item) ? mapVariableConditions(item, replace) : item)) };
    }
    const variable = key.match(VARIABLE_KEY)?.[1];
    if (hasVariableKey(variable ? value : { [key]: value })) {
      throw new Error('only $user, $nRole and $env can be on the left, directly or inside $and and $or');
    }
    return variable ? replace(variable, value) : { [key]: value };
  });
  return parts.length === 1 ? parts[0] : { $and: parts };
}

const VARIABLE_TESTS: Record<string, (values: string[], operand: string[]) => boolean> = {
  $eq: (values, operand) => values.some((value) => operand.includes(value)),
  $includes: (values, operand) => values.some((value) => operand.some((text) => value.includes(text))),
  $notEmpty: (values) => values.some(Boolean),
};
VARIABLE_TESTS.$in = VARIABLE_TESTS.$eq;
const NEGATED_TESTS: Record<string, string> = {
  $ne: '$eq',
  $notIn: '$in',
  $notIncludes: '$includes',
  $empty: '$notEmpty',
};

const toTexts = (value: unknown) =>
  [value].flat().flatMap((item) => (item === null || item === undefined ? [] : [String(item)]));

/** Tests roles, or a variable from the settings. Several values match when one of them does. */
export function testVariable(values: unknown, condition: unknown): boolean {
  const tests = isObject(condition) ? condition : { $eq: condition };
  const texts = toTexts(values);
  return Object.entries(tests).every(([operator, operand]) => {
    const test = VARIABLE_TESTS[NEGATED_TESTS[operator] ?? operator];
    if (!test) {
      throw new Error(`operator "${operator}" is not available for this variable`);
    }
    return test(texts, toTexts(operand)) !== operator in NEGATED_TESTS;
  });
}

/** Core resolves the other variables, but not those from "Variables and secrets". */
export function resolveEnv<T>(value: T, env: Variables): T {
  if (typeof value === 'string') {
    const name = value.match(ENV_VALUE)?.[1];
    if (name && env[name] === undefined) {
      throw new Error(`the variable "${name}" does not exist`);
    }
    return (name ? env[name] : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveEnv(item, env)) as T;
  }
  return isObject(value)
    ? (Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveEnv(item, env)])) as T)
    : value;
}

export interface VariableCondition {
  id: string;
  variable: string;
  value: unknown;
}

export function variableConditions(rule: Rule, env: Variables): VariableCondition[] {
  const found: VariableCondition[] = [];
  if (rule.condition) {
    mapVariableConditions(resolveEnv(rule.condition, env), (variable, value) => {
      found.push({ id: `${rule.id}:${found.length}`, variable, value });
      return {};
    });
  }
  return found;
}

/** The condition of a rule in a form that can be used in queries on its collection. */
export function queryCondition(rule: Rule, collection: Collection, env: Variables): Filter | null {
  if (!rule.condition) {
    return null;
  }
  let index = 0;
  const condition = mapVariableConditions(resolveEnv(rule.condition, env), () =>
    variableResult(collection, `${rule.id}:${index++}`),
  );
  let every = 0;
  return mapEveryConditions(condition, () => ({
    [anyColumn(collection)]: { [EVERY_OPERATOR]: `${rule.id}:${every++}` },
  }));
}

export interface EveryRelatedCondition {
  id: string;
  path: string[];
  tests: unknown;
}

export function everyConditions(rule: Rule, env: Variables): EveryRelatedCondition[] {
  const found: EveryRelatedCondition[] = [];
  if (rule.condition) {
    // Conditions on variables decide about `$every` themselves.
    const condition = mapVariableConditions(resolveEnv(rule.condition, env), () => ({}));
    mapEveryConditions(condition, (path, tests) => {
      found.push({ id: `${rule.id}:${found.length}`, path, tests });
      return {};
    });
  }
  return found;
}

const anyColumn = ({ model }: Collection) => model.primaryKeyAttribute ?? Object.keys(model.rawAttributes)[0];

/** Any column will do, because the operator does not look at its value. An unknown id matches nothing. */
function variableResult(collection: Collection, id: string): Filter {
  return { [anyColumn(collection)]: { [VARIABLE_CONDITION_OPERATOR]: id } };
}

export const matchNothing = (collection: Collection) => variableResult(collection, 'none');

// The annotations let the build write type declarations. Sequelize does not export the types of its operators.
export const always: object = { [Op.or]: [{ [Op.is]: null }, { [Op.not]: null }] };
export const never: object = { [Op.and]: [{ [Op.is]: null }, { [Op.not]: null }] };
