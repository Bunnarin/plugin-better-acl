import type { Model, Transaction } from '@nocobase/database';
import { Plugin } from '@nocobase/server';
import { AccessResolver } from './access';
import { NAMESPACE, RULE_COLLECTION, RULE_ROLE_COLLECTION } from './constants';
import { DENIED_BY_OPERATOR, denyConditions, registerDenyOperator } from './deny-conditions';
import type { AccessError } from './errors';
import { isForeignKeyField } from './foreign-keys';
import { createChartGuard, createReadGuard, createRolesCheck, limitUnpagedList } from './middlewares';
import { createDenyContext } from './request';
import { RuleStore, validateRule } from './rule-store';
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
      actions: [`${RULE_COLLECTION}:*`, `${RULE_COLLECTION}.roles:*`, 'roles:list'],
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
      // The built-in association check marks requests as allowed, so writes are checked before it.
      const first = ['prep', 'allow-manager'];
      acl.use(createDenyContext(this.store, getResolver), { tag: 'better-acl-context', before: first });
      acl.use(createWriteGuard(resolver), {
        tag: 'better-acl-write',
        after: 'better-acl-context',
        before: first,
      });
      acl.use(createReadGuard(resolver), { tag: 'better-acl-read', after: 'allow-manager', before: 'core' });
      acl.use(limitUnpagedList, { tag: 'better-acl-limit', after: 'core' });
    });

    this.app.resourceManager.use(createChartGuard(getResolver), { tag: 'better-acl-charts', after: 'acl' });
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
    const reload = (_model: unknown, options: HookOptions) => this.reloadRules(options?.transaction);
    for (const event of ['afterSave', 'afterDestroy']) {
      this.db.on(`${RULE_COLLECTION}.${event}`, reload);
    }
    for (const event of ['afterSave', 'afterDestroy', 'afterBulkCreate', 'afterBulkDestroy']) {
      this.db.on(`${RULE_ROLE_COLLECTION}.${event}`, reload);
    }
    this.db.on('roles.afterDestroy', async (role: Model, { transaction }: HookOptions = {}) => {
      // A new role with the same name must not inherit the rules.
      await this.db
        .getModel(RULE_ROLE_COLLECTION)
        .destroy({ where: { roleName: role.get('name') as string }, transaction, hooks: false });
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
