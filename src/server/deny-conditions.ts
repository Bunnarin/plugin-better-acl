import { AsyncLocalStorage } from 'async_hooks';
import type { Collection, Database } from '@nocobase/database';
import { FilterParser, Op } from '@nocobase/database';
import { EVERY_OPERATOR, VIOLATES_OPERATOR } from './every-conditions';
import type { Filter } from './rule-store';
import { always, never, VARIABLE_CONDITION_OPERATOR } from './variable-conditions';

/**
 * Excludes the records that a deny rule matches. The value is the rule id, not a filter, because core does not resolve
 * variables inside operators.
 */
export const DENIED_BY_OPERATOR = '$deniedByRule';

interface DenyCondition {
  collection: Collection;
  filter: Filter;
}

type DenyConditions = Map<string, DenyCondition>;

/** Holds for a record when all records at the end of the relation path match the filter. */
export interface EveryCondition {
  collection: Collection;
  relationPath: string;
  related: Collection;
  filter: Filter;
}

const current = new AsyncLocalStorage<{
  conditions?: DenyConditions;
  variableConditions?: Map<string, boolean>;
  every?: Map<string, EveryCondition>;
  ownRoles?: string[];
}>();

/**
 * Conditions of the user's deny rules, resolved once per request. The storage starts at the outermost middleware, because
 * the actions allowed on listed records are worked out after the ACL middleware has finished.
 */
export const denyConditions = {
  run: <T>(callback: () => Promise<T>) => current.run({}, callback),
  isActive: () => Boolean(current.getStore()),
  get: () => current.getStore()?.conditions,
  /** The roles of the request, without the roles that they inherit from. */
  getOwnRoles: () => current.getStore()?.ownRoles,
  setOwnRoles(roles: string[]) {
    const store = current.getStore();
    if (store) {
      store.ownRoles = roles;
    }
  },
  getEvery: (id: string) => current.getStore()?.every?.get(id),
  setEvery(id: string, condition: EveryCondition) {
    const store = current.getStore();
    if (store) {
      store.every = (store.every ?? new Map()).set(id, condition);
    }
  },
  matchesVariable: (id: string) => current.getStore()?.variableConditions?.get(id) ?? false,
  set(conditions: DenyConditions, variableConditions: Map<string, boolean>) {
    const store = current.getStore();
    if (store) {
      store.conditions = conditions;
      store.variableConditions = variableConditions;
    }
  },
};

export const excludeDenied = (collection: Collection, ruleId: string): Filter => ({
  [collection.model.primaryKeyAttribute]: { [DENIED_BY_OPERATOR]: ruleId },
});

interface IncludeOptions {
  association: string;
  attributes?: string[];
  include?: IncludeOptions[];
  through?: object;
}

function selectNothing(model: Collection['model'], includes: IncludeOptions[] = []) {
  for (const include of includes) {
    const association = model.associations[include.association];
    include.attributes = [];
    if (association.associationType === 'BelongsToMany') {
      include.through = { attributes: [] };
    }
    selectNothing(association.target as Collection['model'], include.include);
  }
}

/** SQL that selects the keys of the records matching a filter. */
function selectKeys(collection: Collection, filter: Filter): string {
  const model = collection.model;
  const { where, include } = new FilterParser(filter, { collection }).toSequelizeParams();
  const options = {
    where,
    include,
    attributes: [model.primaryKeyAttribute],
    includeIgnoreAttributes: false,
    subQuery: false,
    hooks: false,
    hasJoin: include.length > 0,
  };
  selectNothing(model, include);
  // The same steps that findAll takes before it generates its query. Sequelize has no public way to build a subquery.
  const internals = model as unknown as {
    _conformIncludes(options: object, model: object): void;
    _validateIncludedElements(options: object): void;
    getTableName(): string;
  };
  if (include.length) {
    internals._conformIncludes(options, model);
    internals._validateIncludedElements(options);
  }
  const { Utils } = model.sequelize.constructor as unknown as {
    Utils: { mapFinderOptions(options: object, model: object): object };
  };
  const { queryGenerator } = model.sequelize.getQueryInterface() as unknown as {
    queryGenerator: { selectQuery(table: string, options: object, model: object): string };
  };
  return queryGenerator
    .selectQuery(internals.getTableName(), Utils.mapFinderOptions(options, model), model)
    .replace(/;\s*$/, '');
}

export function registerDenyOperator(db: Database) {
  const literal = (sql: string) => db.sequelize.literal(`(${sql})`);
  db.registerOperators({
    [EVERY_OPERATOR]: (id: string) => {
      const every = denyConditions.getEvery(id);
      if (!every) {
        return never;
      }
      const path = `${every.relationPath}.${every.related.model.primaryKeyAttribute}`;
      return { [Op.notIn]: literal(selectKeys(every.collection, { [path]: { [VIOLATES_OPERATOR]: id } })) };
    },
    [VIOLATES_OPERATOR]: (id: string) => {
      const every = denyConditions.getEvery(id);
      if (!every) {
        return always;
      }
      // A record without related records has none that violate the condition.
      return {
        [Op.and]: [{ [Op.not]: null }, { [Op.notIn]: literal(selectKeys(every.related, every.filter)) }],
      };
    },
    [VARIABLE_CONDITION_OPERATOR]: (id: string) => (denyConditions.matchesVariable(id) ? always : never),
    [DENIED_BY_OPERATOR]: (ruleId: string) => {
      const condition = denyConditions.get()?.get(ruleId);
      if (!condition) {
        // Unknown rules must not be treated as "nothing is denied".
        return { [Op.in]: [] };
      }
      // NOT IN stays correct for empty values and for relations with several records, unlike a negated condition.
      return { [Op.notIn]: literal(selectKeys(condition.collection, condition.filter)) };
    },
  } as never);
}
