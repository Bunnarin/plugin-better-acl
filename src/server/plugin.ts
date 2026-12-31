import type { Model, Transaction } from '@nocobase/database';
import { Plugin } from '@nocobase/server';
import { AccessResolver } from './access';
import { INHERITANCE_COLLECTION, NAMESPACE, RULE_COLLECTION, RULE_ROLE_COLLECTION } from './constants';
import { DENIED_BY_OPERATOR, denyConditions, registerDenyOperator } from './deny-conditions';
import { createDuplicateAction } from './duplicate-role';
import { checkPolicy } from './checks';
import type { AccessError } from './errors';
import { isForeignKeyField } from './foreign-keys';
import { type RoleParents, validateParents } from './inheritance';
import { effectivePermissions } from './escalation/effective';
import { createEscalationGuard, watchRoles } from './escalation/guard';
import { PolicySnapshot } from './escalation/snapshot';
import { createChartGuard, createReadGuard, createRolesCheck } from './middlewares';
import { createDenyContext, createRoleInheritance } from './request';
import { RuleStore, validateRule } from './rule-store';
import { createUploadGuard } from './uploads';
import { createWriteGuard } from './write/write-guard';

interface HookOptions {
  transaction?: Transaction;
}

interface HttpAccessError {
  status: number;
  code: string;
  message: string;
  accessDetails: AccessError['details'];
}

interface ErrorHandlerPlugin {
  errorHandler: {
    register(
      guard: (error: Partial<HttpAccessError>) => boolean,
      render: (error: HttpAccessError, ctx: { status: number; body: unknown }) => void,
    ): void;
  };
}

export class PluginBetterAclServer extends Plugin {
  store: RuleStore;
  private resolvers = new Map<string, AccessResolver>();

  async handleSyncMessage(message: { type?: string }) {
    if (message.type === 'reloadRules') {
      await this.store.reload();
    }
  }

  async beforeLoad() {
    this.store = new RuleStore(
      this.db,
      (message, error) => this.app.logger.error(message, { error }),
      () => this.app.environment.getVariables(),
    );

    this.app.acl.registerSnippet({
      name: 'pm.better-acl.rules',
      // The settings page also needs the role names.
      actions: [
        `${RULE_COLLECTION}:*`,
        `${RULE_COLLECTION}.roles:*`,
        `${INHERITANCE_COLLECTION}:*`,
        'betterAclEffective:get',
        'betterAclEffective:check',
        'roles:list',
      ],
    });

    const getResolver = (dataSourceKey: string) => this.resolvers.get(dataSourceKey);
    this.app.dataSourceManager.afterAddDataSource((dataSource) => {
      if (dataSource.options.acl === false || dataSource.options.useACL === false) {
        return;
      }
      const resolver = new AccessResolver(dataSource, this.store);
      resolver.install();
      this.resolvers.set(dataSource.name, resolver);
      if (resolver.db && !resolver.db.operators.has(DENIED_BY_OPERATOR)) {
        registerDenyOperator(resolver.db);
      }
      const { acl } = dataSource;
      dataSource.resourceManager.use(createRoleInheritance(this.store), {
        tag: 'better-acl-inheritance',
        after: 'setCurrentRole',
        before: 'acl',
      });
      // The built-in association check marks requests as allowed, so writes are checked before it.
      const first = ['prep', 'allow-manager'];
      acl.use(createDenyContext(this.store, getResolver), { tag: 'better-acl-context', before: first });
      acl.use(createWriteGuard(resolver), {
        tag: 'better-acl-write',
        after: 'better-acl-context',
        before: first,
      });
      acl.use(createReadGuard(resolver), { tag: 'better-acl-read', after: 'allow-manager', before: 'core' });
    });

    const load = (transaction?: Transaction) => this.loadPolicy(transaction);
    const restore = async () => (await this.loadPolicy()).restore(this.dataSources);
    this.app.resourceManager.use(createEscalationGuard(load, restore), { tag: 'better-acl-escalation', after: 'acl' });
    watchRoles(this.db);
    // Whoever may manage roles may use every action of this resource.
    this.app.resourceManager.registerActionHandler(
      'roles:duplicate',
      createDuplicateAction(() => this.dataSources),
    );
    this.app.resourceManager.define({
      name: 'betterAclEffective',
      actions: {
        get: async (ctx, next) => {
          const role = String(ctx.action.params.filterByTk);
          const snapshot = await this.loadPolicy();
          if (!snapshot.roles.has(role)) {
            ctx.throw(404);
          }
          ctx.body = effectivePermissions(snapshot, role);
          await next();
        },
        check: async (ctx, next) => {
          ctx.body = checkPolicy(await this.loadPolicy());
          await next();
        },
      },
    });

    this.app.resourceManager.use(createChartGuard(getResolver), { tag: 'better-acl-charts', after: 'acl' });
    this.app.resourceManager.use(
      createUploadGuard(this.app, () => [...this.resolvers.values()]),
      { tag: 'better-acl-uploads', after: 'acl' },
    );
    this.app.use((_ctx, next) => denyConditions.run(next), { tag: 'better-acl-storage', before: 'dataSource' });
    this.app.use(createRolesCheck(this.app, this.store, getResolver), {
      tag: 'better-acl-roles-check',
      after: 'dataWrapping',
      before: 'dataSource',
    });

    this.db.on(`${RULE_COLLECTION}.beforeSave`, (model: Model) => {
      const reason = validateRule(model.toJSON());
      if (reason) {
        throw new Error(String(this.t('Invalid rule: {{reason}}', { ns: NAMESPACE, reason })));
      }
    });
    this.db.on(`${INHERITANCE_COLLECTION}.beforeSave`, (model: Model, options: HookOptions) =>
      this.checkInheritance(model, options?.transaction),
    );
    const reload = (_model: unknown, options: HookOptions) => this.reloadRules(options?.transaction);
    for (const event of ['afterSave', 'afterDestroy']) {
      this.db.on(`${RULE_COLLECTION}.${event}`, reload);
      this.db.on(`${INHERITANCE_COLLECTION}.${event}`, reload);
    }
    for (const event of ['afterSave', 'afterDestroy', 'afterBulkCreate', 'afterBulkDestroy']) {
      this.db.on(`${RULE_ROLE_COLLECTION}.${event}`, reload);
    }
    this.db.on('roles.afterDestroy', async (role: Model, { transaction }: HookOptions = {}) => {
      // A new role with the same name must not inherit the rules.
      await this.db
        .getModel(RULE_ROLE_COLLECTION)
        .destroy({ where: { roleName: role.get('name') as string }, transaction, hooks: false });
      await this.removeFromInheritance(role.get('name') as string, transaction);
      await this.reloadRules(transaction);
    });

    this.db.on('fields.afterCreate', async (model: Model, options: HookOptions) => {
      const collection = this.db.getCollection(model.get('collectionName') as string);
      const name = model.get('name') as string;
      if (model.get('isForeignKey') || (collection && isForeignKeyField(collection, name))) {
        return;
      }
      await this.updateRuleFields(model, options, { allowNewFields: true }, (fields) => [...fields, name]);
    });
    // Otherwise a new field with the same name would inherit the old permission.
    this.db.on('fields.afterDestroy', (model: Model, options: HookOptions) =>
      this.updateRuleFields(model, options, {}, (fields) => fields.filter((field) => field !== model.get('name'))),
    );

    const errorHandler = this.app.pm.get('error-handler') as unknown as ErrorHandlerPlugin | undefined;
    errorHandler?.errorHandler.register(
      (error) => Boolean(error.accessDetails),
      ({ status, code, message, accessDetails }, ctx) => {
        ctx.status = status;
        ctx.body = { errors: [{ code, message, ...accessDetails }] };
      },
    );

    this.app.on('afterStart', () => this.store.reload());
  }

  private get dataSources() {
    return [...this.resolvers.values()].map((resolver) => resolver.dataSource);
  }

  private loadPolicy(transaction?: Transaction) {
    return PolicySnapshot.load(this.db, this.dataSources, () => this.app.environment.getVariables(), transaction);
  }

  private async checkInheritance(model: Model, transaction?: Transaction) {
    const roleName = model.get('roleName') as string;
    const parents = model.get('parents') as string[];
    const others: RoleParents = new Map();
    for (const row of await this.db.getRepository(INHERITANCE_COLLECTION).find({ transaction })) {
      others.set(row.get('roleName') as string, row.get('parents') as string[]);
    }
    let reason = validateParents(others, roleName, parents);
    if (!reason) {
      const names = [...new Set([roleName, ...parents])];
      const roles: Model[] = await this.db.getRepository('roles').find({ filter: { name: names }, transaction });
      const missing = names.find((name) => !roles.some((role) => role.get('name') === name));
      reason = missing ? `role ${missing} does not exist` : null;
    }
    if (reason) {
      throw new Error(String(this.t('Invalid inheritance: {{reason}}', { ns: NAMESPACE, reason })));
    }
  }

  private async removeFromInheritance(roleName: string, transaction?: Transaction) {
    for (const row of (await this.db.getRepository(INHERITANCE_COLLECTION).find({ transaction })) as Model[]) {
      const parents = row.get('parents') as string[];
      if (row.get('roleName') === roleName) {
        await row.destroy({ transaction });
      } else if (parents.includes(roleName)) {
        await row.update({ parents: parents.filter((name) => name !== roleName) }, { transaction });
      }
    }
  }

  private async updateRuleFields(
    field: Model,
    { transaction }: HookOptions = {},
    filter: Record<string, unknown>,
    update: (fields: string[]) => string[],
  ) {
    const rules = await this.db.getRepository(RULE_COLLECTION).find({
      // Deny rules keep the name, so that a field that is created again is still protected.
      filter: {
        ...filter,
        effect: 'allow',
        dataSourceKey: 'main',
        collectionName: field.get('collectionName') as string,
      },
      transaction,
    });
    for (const rule of rules) {
      const current = (rule.get('fields') as string[]) || [];
      const next = [...new Set(update(current))];
      if (next.length !== current.length) {
        await rule.update({ fields: next }, { transaction });
      }
    }
  }

  private async reloadRules(transaction?: Transaction) {
    const run = async () => {
      await this.store.reload();
      await this.sendSyncMessage({ type: 'reloadRules' });
    };
    if (transaction) {
      transaction.afterCommit(run);
    } else {
      await run();
    }
  }
}

export default PluginBetterAclServer;
