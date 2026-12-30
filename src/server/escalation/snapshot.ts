import type { ACL, AvailableStrategyOptions } from '@nocobase/acl';
import { ACLResource, ACLRole } from '@nocobase/acl';
import type { DataSource } from '@nocobase/data-source-manager';
import type { BelongsToManyRepository, Database, Model, Transaction } from '@nocobase/database';
import { AccessResolver } from '../access';
import { RuleStore } from '../rule-store';
import type { Variables } from '../variable-conditions';

export const MENU_RELATIONS = ['desktopRoutes', 'mobileRoutes', 'menuUiSchemas'];

export interface RoleInfo {
  allowConfigure: boolean;
  isDefault: boolean;
  /** Keys of the visible menu items. */
  menus: Set<string>;
}

type Through = { model: Model['constructor'] & { name: string } };

/** The table that connects roles to one kind of menu item, or undefined when its plugin is not active. */
export function menuTable(db: Database, relation: string) {
  const association = db.getCollection('roles')?.model.associations[relation] as
    | (BelongsToManyRepository['association'] & { through: Through; foreignKey: string; otherKey: string })
    | undefined;
  const collection = association && db.getCollection(association.through.model.name);
  return collection && { collection, roleKey: association.foreignKey, menuKey: association.otherKey };
}

function mergeStrategies(rows: Model[]): AvailableStrategyOptions {
  const strategies = rows.map((row) => (row.get('strategy') || {}) as AvailableStrategyOptions);
  const actions = strategies.flatMap((strategy) => strategy.actions || []);
  return { ...strategies[0], actions: actions.includes('*') ? '*' : [...new Set(actions)] };
}

/**
 * All role permissions as they are in the database, optionally within a transaction. The permissions in memory cannot be
 * used to judge a change: core updates them before the change is final.
 */
export class PolicySnapshot {
  readonly roles = new Map<string, RoleInfo>();
  readonly resolvers = new Map<string, AccessResolver>();

  private constructor(readonly store: RuleStore) {}

  static async load(
    db: Database,
    dataSources: Iterable<DataSource>,
    getEnv: () => Variables,
    transaction?: Transaction,
  ): Promise<PolicySnapshot> {
    let failure: string | undefined;
    const store = new RuleStore(
      db,
      (message) => {
        failure = message;
      },
      getEnv,
    );
    const snapshot = new PolicySnapshot(store);
    await store.reload(transaction);
    if (store.failed) {
      throw new Error(failure);
    }
    const all = (name: string, appends: string[] = []): Promise<Model[]> =>
      db.getRepository(name).find({ appends, transaction });
    const roles = await all('roles');
    const strategies = await all('dataSourcesRoles');
    const resources = await all('dataSourcesRolesResources');
    const actions = await all('dataSourcesRolesResourcesActions', ['scope']);

    for (const role of roles) {
      snapshot.roles.set(role.get('name') as string, {
        allowConfigure: Boolean(role.get('allowConfigure')),
        isDefault: Boolean(role.get('default')),
        menus: new Set(),
      });
    }
    for (const relation of MENU_RELATIONS) {
      const table = menuTable(db, relation);
      for (const row of table ? await all(table.collection.name) : []) {
        snapshot.roles.get(row.get(table.roleKey) as string)?.menus.add(`${relation}:${row.get(table.menuKey)}`);
      }
    }

    for (const dataSource of dataSources) {
      const { acl, name: key } = dataSource;
      const aclRoles = new Map<string, ACLRole>();
      for (const role of roles) {
        const name = role.get('name') as string;
        const row = strategies.find((item) => item.get('roleName') === name && item.get('dataSourceKey') === key);
        if (!row && key !== 'main') {
          continue;
        }
        const aclRole = new ACLRole(acl, name);
        // Core copies the general permissions from the role to the main data source the next time the role is saved.
        aclRole.setStrategy(mergeStrategies([...(row ? [row] : []), ...(key === 'main' ? [role] : [])]));
        aclRole.snippets = new Set(key === 'main' ? (role.get('snippets') as string[]) : []);
        // Plugin permissions are compared by name. Matching them against every collection would take seconds.
        aclRole.snippetAllowed = () => null;
        aclRoles.set(name, aclRole);
      }
      // Written the same way as by the built-in models.
      for (const row of resources.filter((item) => item.get('dataSourceKey') === key)) {
        const role = aclRoles.get(row.get('roleName') as string);
        if (!role || row.get('usingActionsConfig') === false) {
          continue;
        }
        const name = row.get('name') as string;
        role.resources.set(name, new ACLResource({ role, name }));
        for (const action of actions.filter((item) => item.get('rolesResourceId') === row.get('id'))) {
          const scope = action.get('scope') as Model | null;
          role.grantAction(`${name}:${action.get('name')}`, {
            fields: action.get('fields') as string[],
            ...(scope && { own: scope.get('key') === 'own', filter: scope.get('scope') }),
          });
        }
      }
      const shadow = Object.create(acl, {
        roles: { value: aclRoles },
        // Without the rules, which the resolver adds itself.
        can: { value: (Object.getPrototypeOf(acl) as ACL).can, writable: true },
      }) as ACL;
      snapshot.resolvers.set(
        key,
        new AccessResolver(Object.create(dataSource, { acl: { value: shadow } }) as DataSource, store),
      );
    }
    return snapshot;
  }

  /** Names of the plugin permissions of the roles, including inherited ones. */
  snippets(roles: string[]): Set<string> {
    const acl = this.resolvers.get('main')?.dataSource.acl;
    return new Set(this.store.expand(roles).flatMap((role) => acl?.getRole(role)?.effectiveSnippets().allowed ?? []));
  }

  menus(roles: string[]): Set<string> {
    return new Set(this.store.expand(roles).flatMap((role) => [...(this.roles.get(role)?.menus ?? [])]));
  }

  /** Puts the built-in permissions in memory back to what is saved. */
  restore(dataSources: Iterable<DataSource>) {
    for (const { name, acl } of dataSources) {
      for (const [roleName, saved] of this.resolvers.get(name)?.dataSource.acl.roles ?? []) {
        const role = acl.getRole(roleName) ?? acl.define({ role: roleName });
        role.setStrategy(saved.strategy);
        role.resources = saved.resources;
        role.snippets = saved.snippets;
      }
    }
  }
}
