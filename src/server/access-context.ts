import { checkFilterParams, createUserProvider, NoPermissionError, parseJsonTemplate } from '@nocobase/acl';
import type { Context } from '@nocobase/actions';
import type { Collection, Database } from '@nocobase/database';
import type { Association, Model, ModelStatic } from 'sequelize';
import { relationsStoredIn } from './foreign-keys';
import type { Filter } from './rule-store';
import type { AccessResolver, ReadAccess, ReadMode } from './access';
import { recordKeys } from './access';
import { forbidden, unknownPath } from './errors';
import { denyConditions, type EveryCondition } from './deny-conditions';
import { EVERY_OPERATOR, splitEvery } from './every-conditions';
import { testVariable } from './variable-conditions';

export interface ScopedRelation {
  path: string;
  filter: Filter;
}

export const isToMany = (association: Association) => !['BelongsTo', 'HasOne'].includes(association.associationType);

/** Permission lookups for one request. */
export class AccessContext {
  private scopes = new Map<string, Promise<Filter | null>>();

  constructor(
    readonly ctx: Context,
    readonly resolver: AccessResolver,
    readonly roles: string[],
    readonly db: Database,
  ) {}

  target(association: Association): Collection {
    return this.db.getCollectionByModelName(association.target.name);
  }

  access(collection: Collection, mode: ReadMode) {
    return this.resolver.access(this.roles, collection.name, mode);
  }

  relationAccess(
    association: Association,
    path: string,
  ): { collection: Collection; access: ReadAccess; mode: ReadMode } {
    const collection = this.target(association);
    const mode: ReadMode = isToMany(association) ? 'list' : 'record';
    const access = collection && this.access(collection, mode);
    if (!access) {
      throw forbidden(path);
    }
    return { collection, access, mode };
  }

  canReadField(collection: Collection, access: ReadAccess, name: string) {
    return !access.fields || access.fields.has(name) || recordKeys(collection).includes(name);
  }

  /** Resolves variables in a record scope, for example the current user. */
  scope(collection: Collection, access: ReadAccess, mode: ReadMode): Promise<Filter | null> {
    const key = `${collection.name}:${mode}`;
    if (!this.scopes.has(key)) {
      this.scopes.set(key, this.parse(collection, access.filter));
    }
    return this.scopes.get(key) as Promise<Filter | null>;
  }

  /** Resolves the variables in a rule condition. */
  async parse(collection: Collection, filter: Filter | null): Promise<Filter | null> {
    if (!filter) {
      return null;
    }
    const { state } = this.ctx;
    try {
      checkFilterParams(collection, filter);
    } catch (error) {
      if (error instanceof NoPermissionError) {
        throw forbidden(collection.name);
      }
      throw error;
    }
    const mainDb = this.ctx.app?.db ?? this.ctx.db;
    return parseJsonTemplate(structuredClone(filter), {
      collection,
      state,
      timezone: this.ctx.get?.('x-timezone') || undefined,
      userProvider: createUserProvider({ db: mainDb, currentUser: state?.currentUser }),
    });
  }

  /** Decides a condition on `$user.field`, `$nRole` or `$env.NAME`. */
  async matchesVariable(variable: string, value: unknown): Promise<boolean> {
    if (variable.startsWith('$user.')) {
      return this.matchesUser(variable.slice('$user.'.length), value);
    }
    const mainDb: Database = this.ctx.app?.db ?? this.ctx.db;
    const condition = await this.parse(mainDb.getCollection('users'), { value });
    if (variable === '$nRole') {
      return testVariable(this.roles, condition?.value);
    }
    const name = variable.slice('$env.'.length);
    const env = this.resolver.getEnv();
    if (env[name] === undefined) {
      throw new Error(`the variable "${name}" does not exist`);
    }
    return testVariable(env[name], condition?.value);
  }

  /** Prepares a condition that all related records must meet. */
  async everyCondition(collection: Collection, path: string[], tests: unknown): Promise<EveryCondition> {
    const relations = path.slice(0, -1);
    const field = path[path.length - 1];
    let related = collection;
    for (const name of relations) {
      const association = related.model.associations[name];
      const target = association && collection.db.getCollectionByModelName(association.target.name);
      if (!target || association.associationType === 'BelongsToArray') {
        throw new Error(`$every is not available for "${path.join('.')}"`);
      }
      related = target;
    }
    const hasKeys = [collection, related].every(({ model }) => model.primaryKeyAttributes.length === 1);
    if (!relations.length || !hasKeys || !related.model.rawAttributes[field]) {
      throw new Error(`$every is not available for "${path.join('.')}"`);
    }
    const filter = (await this.parse(related, { [field]: tests })) as Filter;
    return { collection, relationPath: relations.join('.'), related, filter };
  }

  /** Tests a field of the current user with a query, so every operator works as it does for records. */
  private async matchesUser(path: string, value: unknown): Promise<boolean> {
    const mainDb: Database = this.ctx.app?.db ?? this.ctx.db;
    const userId = this.ctx.state.currentUser?.id;
    const users = mainDb.getCollection('users');
    const { every, tests } = splitEvery(value);
    const names = path.split('.');
    if (every && userId) {
      const id = `user:${JSON.stringify([path, tests])}`;
      denyConditions.setEvery(id, await this.everyCondition(users, names, tests));
      return (
        (await users.repository.count({ filter: { $and: [{ id: userId }, { id: { [EVERY_OPERATOR]: id } }] } })) > 0
      );
    }
    const last = names.pop() as string;
    const model = names.reduce<ModelStatic<Model> | undefined>(
      (item, name) => item?.associations[name]?.target,
      users.model,
    );
    // An unknown field would be ignored in the query below.
    if (!userId || !(model?.rawAttributes[last] || model?.associations[last])) {
      throw new Error(`the current user has no field "${path}"`);
    }
    const condition = await this.parse(users, { [path]: tests });
    return (await users.repository.count({ filter: { $and: [{ id: userId }, condition as Filter] } })) > 0;
  }

  /**
   * Checks a path used to filter, sort or aggregate. Such a path reveals values without returning them, so it needs the
   * same permission as reading. Returns the relations on the path whose records are limited by a scope.
   */
  async checkPath(root: Collection, rootAccess: ReadAccess, segments: string[]): Promise<ScopedRelation[]> {
    const fullPath = segments.join('.');
    const scoped: ScopedRelation[] = [];
    const relationPath: string[] = [];
    let collection = root;
    let access = rootAccess;
    for (const segment of segments) {
      const association = collection.model.associations[segment];
      if (!association) {
        if (!collection.model.rawAttributes[segment]) {
          throw unknownPath(fullPath);
        }
        // Filtering by a stored relation key is the same as filtering by the relation.
        const readable =
          this.canReadField(collection, access, segment) ||
          relationsStoredIn(collection, segment).some((name) => access.fields?.has(name));
        if (!readable) {
          throw forbidden(fullPath);
        }
        return scoped;
      }
      if (!this.canReadField(collection, access, segment)) {
        throw forbidden(fullPath);
      }
      relationPath.push(segment);
      const relation = this.relationAccess(association, fullPath);
      collection = relation.collection;
      access = relation.access;
      const filter = await this.scope(collection, access, relation.mode);
      if (filter) {
        scoped.push({ path: relationPath.join('.'), filter });
      }
    }
    return scoped;
  }
}
