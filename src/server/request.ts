import type { Context, Next } from '@nocobase/actions';
import type { Collection } from '@nocobase/database';
import { AccessContext } from './access-context';
import { type AccessResolver, recordKeys } from './access';
import { NAMESPACE } from './constants';
import { denyConditions } from './deny-conditions';
import { AccessError, forbidden } from './errors';
import type { RuleStore } from './rule-store';
import { queryCondition, variableConditions } from './variable-conditions';

export type GetResolver = (dataSourceKey: string) => AccessResolver | undefined;

export function getRoles(ctx: Context): string[] {
  return ctx.state.currentRoles?.length ? ctx.state.currentRoles : [ctx.state.currentRole || 'anonymous'];
}

export function throwHttp(ctx: Context, error: unknown): never {
  if (error instanceof AccessError) {
    const message = ctx.t?.(error.message, { ns: NAMESPACE, ...error.args }) ?? error.message;
    ctx.throw(error.status, { code: error.code, message, accessDetails: error.details });
  }
  throw error;
}

/** The built-in allow list, for example actions open to every signed-in user. */
export const isRequestAllowed = (ctx: Context, resolver: AccessResolver): Promise<boolean> =>
  resolver.dataSource.acl.allowManager.isAllowed(ctx.action.resourceName, ctx.action.actionName, ctx);

/** Every relation path mentioned anywhere in a filter, including inside `$and` and `$or`. */
export function filterPaths(filter: unknown, prefix: string[] = []): string[][] {
  if (!filter || typeof filter !== 'object' || filter instanceof Date) {
    return [prefix];
  }
  return Object.entries(filter).flatMap(([key, value]) =>
    filterPaths(value, [...prefix, ...key.split('.').filter((item) => !item.startsWith('$') && !/^\d+$/.test(item))]),
  );
}

export function checkRecordKey(collection: Collection, filterByTk: unknown) {
  // An object key is used as a condition as is, so it must only contain key fields.
  for (const item of [filterByTk].flat()) {
    if (item && typeof item === 'object') {
      const invalid = Object.keys(item).find((key) => !recordKeys(collection).includes(key));
      if (invalid) {
        throw forbidden(invalid);
      }
    }
  }
}

/** Resolves the conditions of deny rules and on variables once per request, for the operators used in queries. */
export function createDenyContext(store: RuleStore, getResolver: GetResolver) {
  return async function betterAclDenyContext(ctx: Context, next: Next) {
    if (!denyConditions.isActive()) {
      return denyConditions.run(() => betterAclDenyContext(ctx, next));
    }
    const roles = getRoles(ctx);
    if (!roles.includes('root') && !denyConditions.get()) {
      const conditions = new Map();
      const matches = new Map<string, boolean>();
      for (const rule of store.rulesOfRoles(roles)) {
        const resolver = getResolver(rule.dataSourceKey);
        const collection = resolver?.db?.getCollection(rule.collectionName);
        if (rule.enabled && rule.condition && resolver?.db && collection) {
          try {
            const context = new AccessContext(ctx, resolver, roles, resolver.db);
            for (const { id, variable, value } of variableConditions(rule, store.getEnv())) {
              matches.set(id, await context.matchesVariable(variable, value));
            }
            if (rule.effect === 'deny') {
              const filter = await context.parse(collection, queryCondition(rule, collection, store.getEnv()));
              conditions.set(rule.id, { collection, filter });
            }
          } catch (error) {
            // An allow rule then matches nothing, and queries that need a deny rule return nothing.
            ctx.log?.error?.(
              `better-acl: the condition of rule ${rule.id} cannot be resolved: ${(error as Error).message}`,
            );
          }
        }
      }
      denyConditions.set(conditions, matches);
    }
    await next();
  };
}
