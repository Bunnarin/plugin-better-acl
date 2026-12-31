import type { Context, Next } from '@nocobase/actions';
import type { Collection, Database, Model } from '@nocobase/database';
import type { DataSource } from '@nocobase/data-source-manager';
import { INHERITANCE_COLLECTION } from './constants';
import { badRequest } from './errors';
import { ASSIGNMENTS, runForOwnRole } from './escalation/guard';
import { throwHttp } from './request';

type Values = Record<string, unknown>;

/** Set by the server for every record, or not to be shared. A copy never becomes the role of new users. */
const NOT_COPIED = ['id', 'default', 'sort', 'createdAt', 'updatedAt', 'createdById', 'updatedById'];

function copyOf(record: Model, except: string[] = []): Values {
  const { rawAttributes } = record.constructor as Collection['model'];
  // Keys of link tables have a name here, because they are only unique together.
  const names = Object.keys(rawAttributes).filter(
    (name) => !NOT_COPIED.includes(name) && !except.includes(name) && rawAttributes[name].unique !== true,
  );
  return Object.fromEntries(names.map((name) => [name, record.get(name)]));
}

/** The tables in which NocoBase and its plugins link roles to menus, buttons, rules and so on, with the role column. */
export function roleLinks(db: Database): Map<Collection, string> {
  const links = new Map<Collection, string>();
  const isOwnData = (collection?: Collection) => !collection || Boolean(collection.options.loadedFromCollectionManager);
  for (const source of db.collections.values()) {
    for (const association of Object.values(source.model.associations)) {
      if (association.associationType !== 'BelongsToMany') {
        continue;
      }
      const { through, foreignKey, otherKey } = association as typeof association & {
        through: { model: { name: string } };
        foreignKey: string;
        otherKey: string;
      };
      const target = db.getCollectionByModelName(association.target.name);
      const table = db.getCollection(through.model.name);
      const fromRole = source.name === 'roles';
      const other = fromRole ? target : source;
      // Users do not get the copy, and records in the user's own collections are data rather than permissions.
      if (table && (fromRole || target?.name === 'roles') && !ASSIGNMENTS.includes(table.name) && !isOwnData(other)) {
        links.set(table, fromRole ? foreignKey : otherKey);
      }
    }
  }
  return links;
}

/** Copies a role with everything it may do, but without its users. */
async function duplicateRole(ctx: Context, sourceName: string, title: string): Promise<Model> {
  const db = ctx.db as Database;
  return db.sequelize.transaction(async (transaction) => {
    const find = (name: string, filter: Values, appends: string[] = []): Promise<Model[]> =>
      db.getRepository(name).find({ filter, appends, transaction });
    const [source] = await find('roles', { name: sourceName });
    const strategies = await find('dataSourcesRoles', { roleName: sourceName });
    const main = strategies.find((row) => row.get('dataSourceKey') === 'main');
    const values = copyOf(source, ['name', 'title']);
    const role: Model = await db.getRepository('roles').create({
      // Core creates the permissions of the main data source from it.
      values: { ...values, title, strategy: main?.get('strategy') ?? values.strategy },
      context: ctx,
      transaction,
    });
    const roleName = role.get('name') as string;

    for (const row of strategies.filter((item) => item !== main)) {
      await db.getRepository('dataSourcesRoles').create({ values: { ...copyOf(row), roleName }, transaction });
    }
    for (const row of await find('dataSourcesRolesResources', { roleName: sourceName }, ['actions'])) {
      const actions = ((row.get('actions') ?? []) as Model[]).map((action) => copyOf(action, ['rolesResourceId']));
      await db.getRepository('dataSourcesRolesResources').create({
        values: { ...copyOf(row), roleName, actions },
        transaction,
      });
    }
    for (const row of await find(INHERITANCE_COLLECTION, { roleName: sourceName })) {
      await db.getRepository(INHERITANCE_COLLECTION).create({
        values: { roleName, parents: row.get('parents') },
        transaction,
      });
    }
    for (const [{ model }, roleKey] of roleLinks(db)) {
      // Some plugins give every new role something, which the original may not have.
      await model.destroy({ where: { [roleKey]: roleName }, transaction, hooks: false });
      const rows = await model.findAll({ where: { [roleKey]: sourceName }, transaction });
      if (rows.length) {
        // Hooks fill in a separate id. Without one, they would only add submenus again.
        const hooks = 'id' in model.rawAttributes;
        await model.bulkCreate(
          rows.map((row) => ({ ...copyOf(row as Model), [roleKey]: roleName })),
          { transaction, hooks },
        );
      }
    }
    // Plugins and other data sources change some of the values while the role is created.
    await role.update(values, { transaction, hooks: false });
    return role;
  });
}

export function createDuplicateAction(getDataSources: () => DataSource[]) {
  return async function duplicate(ctx: Context, next: Next) {
    const sourceName = String(ctx.action.params.filterByTk);
    const title = String((ctx.action.params.values as Values | undefined)?.title ?? '').trim();
    try {
      const roles = ctx.db.getRepository('roles');
      if (sourceName === 'root' || !(await roles.count({ filter: { name: sourceName } }))) {
        ctx.throw(404);
      }
      if (!title) {
        throw badRequest('Enter a name for the new role');
      }
      if (await roles.count({ filter: { title } })) {
        throw badRequest('A role with this name already exists');
      }
      const known = new Set(getDataSources().flatMap(({ acl }) => [...acl.roles.keys()]));
      try {
        ctx.body = await runForOwnRole(sourceName, () => duplicateRole(ctx, sourceName, title));
      } catch (error) {
        const saved: Model[] = await roles.find({ fields: ['name'] });
        for (const { acl } of getDataSources()) {
          // Core adds a role to the permissions in memory before it is saved for good.
          [...acl.roles.keys()]
            .filter((name) => !known.has(name) && !saved.some((role) => role.get('name') === name))
            .forEach((name) => acl.removeRole(name));
        }
        throw error;
      }
    } catch (error) {
      throwHttp(ctx, error);
    }
    await next();
  };
}
