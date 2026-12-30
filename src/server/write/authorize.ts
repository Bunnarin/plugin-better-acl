import type { Collection, Transaction } from '@nocobase/database';
import type { AccessContext } from '../access-context';
import type { Permission } from '../access';
import { affectsFields, grantsField, recordFilter } from '../access';
import type { RuleAction } from '../constants';
import { AccessError } from '../errors';
import { excludeDenied } from '../deny-conditions';
import type { Filter, Rule } from '../rule-store';

export type RecordKey = string | number;

interface AuthorizeOptions {
  /** Fields the action touches. Empty when only the record itself matters. */
  fields?: string[];
  /** Attribute the keys refer to. Defaults to the primary key. */
  keyName?: string;
  /** Narrows the records that the keys refer to. */
  within?: Filter;
  transaction?: Transaction;
}

const deniedBy = (rule: Rule, fields: string[]) =>
  new AccessError(
    403,
    'DENIED_BY_RULE',
    rule.message || rule.title,
    {},
    {
      ruleId: rule.id,
      fields: rule.fields ? fields.filter((field) => rule.fields?.has(field)) : [],
    },
  );

async function countRecords(collection: Collection, filter: Filter, transaction?: Transaction): Promise<number> {
  return collection.repository.count({ filter, transaction });
}

/** Rejects what no record could make acceptable: fields without an allow rule, and deny rules without a condition. */
export function authorizeFields(collection: Collection, permission: Permission, fields: string[]) {
  const denial = permission.denies.find((rule) => !rule.condition && affectsFields(rule, fields));
  if (denial) {
    throw deniedBy(denial, fields);
  }
  if (!permission.allows.length) {
    throw new AccessError(403, 'NOT_ALLOWED', 'No permission for this action on "{{collection}}"', {
      collection: collection.name,
    });
  }
  const blocked = fields.filter((field) => !permission.allows.some((grant) => grantsField(grant, collection, field)));
  if (blocked.length) {
    throw new AccessError(
      403,
      'FIELDS_NOT_ALLOWED',
      'No permission to write "{{fields}}"',
      { fields: blocked.join(', ') },
      { fields: blocked },
    );
  }
}

/** Requires that every record exists and that the rules allow the action on it. Otherwise nothing is allowed. */
export async function authorizeRecords(
  context: AccessContext,
  collection: Collection,
  action: RuleAction | 'link',
  recordKeys: RecordKey[],
  options?: AuthorizeOptions,
) {
  const { resolver, roles } = context;
  const permission =
    action === 'link' ? resolver.linkPermission(roles, collection) : resolver.permission(roles, collection, action);
  await authorizePermission(context, collection, permission, recordKeys, options);
}

export async function authorizePermission(
  context: AccessContext,
  collection: Collection,
  permission: Permission,
  recordKeys: RecordKey[],
  { fields = [], keyName = collection.model.primaryKeyAttribute, within, transaction }: AuthorizeOptions = {},
) {
  authorizeFields(collection, permission, fields);
  const keys = [...new Set(recordKeys.map(String))];
  if (!keys.length) {
    return;
  }
  const targets: Filter = { ...within, [keyName]: { $in: keys } };
  const condition = await context.parse(collection, recordFilter(collection, permission, fields) || null);
  const allowed = await countRecords(collection, condition ? { $and: [condition, targets] } : targets, transaction);
  // Within several source records, one key can stand for several records.
  const expected = within ? await countRecords(collection, targets, transaction) : keys.length;
  if (allowed === expected) {
    return;
  }

  // Name the rule that blocked the request.
  for (const rule of permission.denies.filter((item) => affectsFields(item, fields))) {
    const passing = { $and: [targets, excludeDenied(collection, rule.id)] };
    if (
      (await countRecords(collection, passing, transaction)) < (await countRecords(collection, targets, transaction))
    ) {
      throw deniedBy(rule, fields);
    }
  }
  const rules = permission.allows.map((grant) => grant.rule).filter((rule): rule is Rule => Boolean(rule));
  const messages = [...new Set(rules.map((rule) => rule.message || rule.title))];
  if (messages.length) {
    throw new AccessError(
      403,
      'NOT_ALLOWED',
      messages.join('; '),
      {},
      {
        ruleId: rules.length === 1 ? rules[0].id : undefined,
        fields,
      },
    );
  }
  throw new AccessError(403, 'NOT_ALLOWED', 'Some records of "{{collection}}" do not exist or are not permitted', {
    collection: collection.name,
  });
}
