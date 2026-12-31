import { AsyncLocalStorage } from 'async_hooks';
import type { Context, Next } from '@nocobase/actions';
import type { Collection, Database, Model, Transaction } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { INHERITANCE_COLLECTION, RULE_COLLECTION, RULE_ROLE_COLLECTION } from '../constants';
import { AccessError } from '../errors';
import { getRoles, throwHttp } from '../request';
import { missingPermission } from './compare';
import { MENU_RELATIONS, menuTable, PolicySnapshot } from './snapshot';

/** Tables that say what a role may do. */
const DEFINITIONS = [
  'roles',
  'dataSourcesRoles',
  'dataSourcesRolesResources',
  'dataSourcesRolesResourcesActions',
  'dataSourcesRolesResourcesScopes',
  RULE_COLLECTION,
  RULE_ROLE_COLLECTION,
  INHERITANCE_COLLECTION,
];
/** Tables that say who has a role. */
export const ASSIGNMENTS = ['rolesUsers', 'departmentsRoles', 'departmentsUsers'];
/** Older names of built-in resources. */
const ALIASES = ['rolesResources', 'rolesResourcesActions', 'rolesResourcesScopes'];

const IGNORED_ACTIONS = ['get', 'list', 'query', 'check', 'export', 'setDefaultRole'];
const UNION_ROLE = '__union__';

type LoadSnapshot = (transaction?: Transaction) => Promise<PolicySnapshot>;

interface HookOptions {
  transaction?: Transaction;
  where?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  model?: { name: string };
}

interface GuardedRequest {
  /** Work that outlives the request, such as a workflow, keeps the storage but is not restricted. */
  active: boolean;
  actorRoles: string[];
  before: PolicySnapshot;
  load: LoadSnapshot;
  definitions: Set<string>;
  transactions: Set<Transaction>;
}

const requests = new AsyncLocalStorage<GuardedRequest>();

const definitionTables = (db: Database) =>
  new Set([...DEFINITIONS, ...MENU_RELATIONS.flatMap((relation) => menuTable(db, relation)?.collection.name ?? [])]);

/** Whether a request can reach the tables of roles, directly or through related records at any depth. */
export function touchesRoles(
  db: Database,
  resourceName: string,
  actionName: string,
  params: Record<string, unknown>,
): boolean {
  const tables = new Set([...definitionTables(db), ...ASSIGNMENTS, ...ALIASES]);
  const relationOf = (collection: Collection | undefined, name: string) => {
    const association = collection?.model.associations[name] as
      | (Collection['model']['associations'][string] & { through?: { model: { name: string } } })
      | undefined;
    const target = association && db.getCollectionByModelName(association.target.name);
    const isRole =
      tables.has(target?.name as string) || tables.has(association?.through?.model.name as string) || false;
    return association && { target, isRole };
  };
  const [sourceName, relationName] = resourceName.split('.');
  const source = db.getCollection(sourceName);
  const relation = relationName ? relationOf(source, relationName) : undefined;
  if (tables.has(sourceName) || tables.has(relationName) || relation?.isRole) {
    return true;
  }
  const collection = relationName ? relation?.target : source;
  if (!collection) {
    return false;
  }
  if (/^import/.test(actionName)) {
    return Object.keys(collection.model.associations).some((name) => relationOf(collection, name)?.isRole);
  }
  if (actionName === 'destroy' && collection.name === 'users') {
    return true;
  }
  const visit = (current: Collection | undefined, value: unknown): boolean => {
    if (Array.isArray(value)) {
      return value.some((item) => visit(current, item));
    }
    return (
      isPlainObject(value) &&
      Object.entries(value as object).some(([key, item]) => {
        const next = relationOf(current, key);
        return next?.isRole || visit(next ? next.target : current, item);
      })
    );
  };
  return visit(collection, params.values);
}

function refuse(role: string, reason: string): never {
  throw new AccessError(
    403,
    'ROLE_ESCALATION',
    'You cannot assign, remove or change the role "{{role}}", because you do not have all of its permissions: {{reason}}',
    { role, reason },
  );
}

/** Some core actions leave their transaction open when they fail, which would keep the rows locked. */
async function rollBack(transactions: Set<Transaction>) {
  for (const transaction of transactions) {
    if (!(transaction as Transaction & { finished?: string }).finished) {
      await transaction.rollback();
    }
  }
}

/** Runs instead of the core action, which saves without a transaction, so that a refused change could not be undone. */
async function updateDataSourceRole(ctx: Context) {
  const { filterByTk: roleName, associatedIndex: dataSourceKey, values = {} } = ctx.action.params;
  const key = { roleName, dataSourceKey };
  const roles = ctx.db.getRepository('dataSourcesRoles');
  const resources = ctx.db.getRepository('dataSourcesRolesResources');
  const record = await ctx.db.sequelize.transaction(async (transaction) => {
    let saved: Model = await roles.findOne({ filter: key, transaction });
    if (saved) {
      await saved.update({ ...values }, { transaction });
    } else {
      saved = await roles.create({ values: { ...values, ...key }, transaction });
    }
    if (values.resources) {
      await resources.destroy({ filter: key, transaction });
      for (const resource of values.resources) {
        await resources.create({ values: { ...resource, ...key }, transaction });
      }
    }
    return saved;
  });
  ctx.body = record.toJSON();
}

/** Nobody may hand out, take away or change permissions that they do not have themselves. */
export function createEscalationGuard(load: LoadSnapshot, restore: () => Promise<void>) {
  return async function betterAclEscalationGuard(ctx: Context, next: Next) {
    const { resourceName, actionName, params } = ctx.action;
    if (IGNORED_ACTIONS.includes(actionName) || !touchesRoles(ctx.db, resourceName, actionName, params)) {
      return next();
    }
    const request: GuardedRequest = {
      active: true,
      actorRoles: getRoles(ctx),
      before: await load(),
      load,
      definitions: definitionTables(ctx.db),
      transactions: new Set(),
    };
    const isRoot = request.actorRoles.includes('root');
    const replaced = !isRoot && resourceName === 'dataSources.roles' && actionName === 'update';
    try {
      await requests.run(request, () => (replaced ? updateDataSourceRole(ctx) : next()));
    } catch (error) {
      if (error instanceof AccessError && error.code === 'ROLE_ESCALATION') {
        await rollBack(request.transactions);
        await restore();
      }
      throwHttp(ctx, error);
    } finally {
      request.active = false;
    }
  };
}

const current = () => {
  const request = requests.getStore();
  return request?.active ? request : undefined;
};

function checkAssignment({ actorRoles, before }: GuardedRequest, role: string, isNew: boolean) {
  const isRoot = actorRoles.includes('root');
  if (role === 'root' && (isNew || !isRoot)) {
    refuse(role, 'root');
  }
  // Every new user gets the default role anyway.
  if (role === UNION_ROLE || (isNew && before.roles.get(role)?.isDefault)) {
    return;
  }
  const missing = missingPermission(before, actorRoles, before, role);
  if (missing) {
    refuse(role, missing);
  }
}

/**
 * For work on a role that the actor could also assign. The steps in between are not checked: a copy that does not have all
 * of its rules yet can look stronger than the original.
 */
export async function runForOwnRole<T>(role: string, callback: () => Promise<T>): Promise<T> {
  const request = current();
  if (!request) {
    throw new Error('The permissions of the user are not known');
  }
  checkAssignment(request, role, false);
  return requests.exit(callback);
}

/** Every role that changes must be within the permissions of the actor, both before and after the change. */
async function checkDefinitions({ actorRoles, before, load }: GuardedRequest, transaction: Transaction) {
  const after = await load(transaction);
  for (const role of new Set([...before.roles.keys(), ...after.roles.keys()])) {
    if (role === 'root') {
      continue;
    }
    const isSame =
      before.roles.has(role) &&
      after.roles.has(role) &&
      before.roles.get(role)?.isDefault === after.roles.get(role)?.isDefault &&
      !missingPermission(before, [role], after, role) &&
      !missingPermission(after, [role], before, role);
    if (isSame) {
      continue;
    }
    const missing =
      (before.roles.has(role) && missingPermission(before, actorRoles, before, role)) ||
      (after.roles.has(role) && missingPermission(before, actorRoles, after, role));
    if (missing) {
      refuse(role, missing);
    }
  }
}

/** Checks the changes themselves, so it does not matter which request causes them. */
export function watchRoles(db: Database) {
  /** The roles that a row of an assignment table hands out. */
  const rolesOf = async (table: string, get: (name: string) => unknown, transaction?: Transaction) => {
    if (table !== 'departmentsUsers') {
      return [get('roleName') as string];
    }
    const rows: Model[] = await db
      .getRepository('departmentsRoles')
      .find({ filter: { departmentId: get('departmentId') as string }, transaction });
    return rows.map((row) => row.get('roleName') as string);
  };
  const check = async (instances: Model[], isNew: boolean, transaction?: Transaction, previous = false) => {
    const request = current();
    for (const instance of request ? instances : []) {
      const get = (name: string) => (previous ? instance.previous(name) : instance.get(name));
      for (const role of await rolesOf(instance.constructor.name, get, transaction)) {
        checkAssignment(request, role, isNew);
      }
    }
  };
  const matching = ({ model, where, transaction }: HookOptions): Promise<Model[]> =>
    db.getCollection(model?.name as string).model.findAll({ where, transaction });

  for (const table of ASSIGNMENTS) {
    const keys = [table === 'departmentsUsers' ? 'departmentId' : 'roleName'];
    db.on(`${table}.beforeCreate`, (row: Model, options: HookOptions) => check([row], true, options.transaction));
    db.on(`${table}.beforeBulkCreate`, (rows: Model[], options: HookOptions) => check(rows, true, options.transaction));
    db.on(`${table}.beforeDestroy`, (row: Model, options: HookOptions) => check([row], false, options.transaction));
    db.on(`${table}.beforeBulkDestroy`, async (options: HookOptions) => {
      if (current()) {
        await check(await matching(options), false, options.transaction);
      }
    });
    db.on(`${table}.beforeUpdate`, async (row: Model, options: HookOptions) => {
      if (keys.some((key) => row.changed(key))) {
        await check([row], false, options.transaction, true);
        await check([row], true, options.transaction);
      }
    });
    db.on(`${table}.beforeBulkUpdate`, async (options: HookOptions) => {
      const request = current();
      if (request && !request.actorRoles.includes('root') && keys.some((key) => key in (options.attributes ?? {}))) {
        refuse(String(options.attributes?.[keys[0]]), table);
      }
    });
  }

  // Deleting a user takes their roles away.
  db.on('users.beforeDestroy', async (user: Model, { transaction }: HookOptions) => {
    if (!current()) {
      return;
    }
    const filter = { userId: user.get('id') as string };
    for (const table of ['rolesUsers', 'departmentsUsers'].filter((name) => db.hasCollection(name))) {
      await check(await db.getRepository(table).find({ filter, transaction }), false, transaction);
    }
  });

  const restricted = (table: string | undefined) => {
    const request = current();
    return request?.definitions.has(table as string) && !request.actorRoles.includes('root') ? request : undefined;
  };
  const before = (table: string | undefined, transaction?: Transaction) => {
    const request = restricted(table);
    if (request && !transaction) {
      // The result can only be judged after the change, when it could not be undone.
      refuse(String(table), 'transaction');
    }
    if (request && transaction) {
      request.transactions.add(transaction);
    }
  };
  const after = async (table: string | undefined, transaction?: Transaction) => {
    const request = restricted(table);
    if (request) {
      await checkDefinitions(request, transaction as Transaction);
    }
  };
  for (const [prefix, handle] of Object.entries({ before, after })) {
    for (const event of ['Create', 'Update', 'Destroy']) {
      db.on(`${prefix}${event}`, (row: Model, options: HookOptions) =>
        handle(row.constructor.name, options?.transaction),
      );
    }
    db.on(`${prefix}BulkCreate`, (rows: Model[], options: HookOptions) =>
      handle(rows[0]?.constructor.name, options?.transaction),
    );
    for (const event of ['BulkUpdate', 'BulkDestroy']) {
      db.on(`${prefix}${event}`, (options: HookOptions) => handle(options.model?.name, options.transaction));
    }
  }
}
