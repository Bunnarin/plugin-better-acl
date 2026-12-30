import type { Context, Next } from '@nocobase/actions';
import type { Collection, Model, RelationField } from '@nocobase/database';
import type { Application } from '@nocobase/server';
import { AccessContext } from './access-context';
import type { AccessResolver, ReadAccess, ReadMode } from './access';
import { EXPORT_ACTIONS } from './access';
import { AccessError, forbidden, unknownPath } from './errors';
import { guardFilter } from './read/filter-guard';
import { pruneRelations } from './read/prune';
import { type AggregateQuery, guardAggregateQuery, selectionPath } from './read/query-guard';
import { planRead, relationTargets, toList } from './read/read-plan';
import { checkRecordKey, filterPaths, type GetResolver, getRoles, throwHttp } from './request';
import type { RuleStore } from './rule-store';

function parseColumns(params: Record<string, unknown>): string[][] {
  const raw = (params.values as Record<string, unknown>)?.columns ?? params.columns;
  const columns = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(columns) ? columns.map((column) => [column?.dataIndex].flat().filter(Boolean).map(String)) : [];
}

const sortPath = (item: string) => item.replace(/^-/, '').split('.');

/** Reading `students/1/friends` also reveals the student, so the source record and the relation must be readable. */
async function checkSourceRecord(context: AccessContext, resourceName: string, sourceId: unknown) {
  const [sourceName, relationName] = resourceName.split('.');
  if (!relationName || !context.resolver.isManaged(context.roles, sourceName)) {
    return;
  }
  const source = context.db.getCollection(sourceName);
  const access = context.access(source, 'record');
  if (!access || !context.canReadField(source, access, relationName)) {
    throw forbidden(resourceName);
  }
  const scope = await context.scope(source, access, 'record');
  // `_` asks for candidates of the relation rather than for the related records of one source.
  if (scope && sourceId !== '_') {
    const sourceKey = (source.getField(relationName) as RelationField)?.sourceKey || source.model.primaryKeyAttribute;
    const visible = await source.repository.findOne({
      filter: { $and: [scope, { [sourceKey]: sourceId as string }] },
      context: context.ctx,
    });
    if (!visible) {
      throw forbidden(resourceName);
    }
  }
}

function limitPageSize(params: Record<string, unknown>, access: ReadAccess) {
  const max = access.maxPageSize;
  if (!max || String(params.paginate) === 'false') {
    return;
  }
  if (params.pageSize === undefined) {
    // 20 is the smallest default page size of the list actions.
    params.pageSize = Math.min(max, 20);
    return;
  }
  const pageSize = Number(params.pageSize);
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new AccessError(400, 'INVALID_PAGE_SIZE', 'Page size must be a positive integer');
  }
  if (pageSize > max) {
    throw new AccessError(400, 'PAGE_SIZE_EXCEEDED', 'At most {{max}} records can be listed at once', { max });
  }
}

/** Runs before the core ACL step, which then adds the record scope of the requested collection. */
export function createReadGuard(resolver: AccessResolver) {
  return async function betterAclReadGuard(ctx: Context, next: Next) {
    const { actionName, resourceName, sourceId } = ctx.action;
    const isExport = EXPORT_ACTIONS.includes(resolver.dataSource.acl.resolveActionAlias(actionName));
    const roles = getRoles(ctx);
    const { db } = resolver;
    if (
      !(['get', 'list', 'query'].includes(actionName) || isExport) ||
      ctx.permission?.skip ||
      roles.includes('root') ||
      !db
    ) {
      return next();
    }
    // Actions defined by plugins share these names but do not read a collection.
    let collection = db.getCollection(ctx.permission?.resourceName || resourceName);
    if (!collection) {
      return next();
    }

    const context = new AccessContext(ctx, resolver, roles, db);
    let plan: Awaited<ReturnType<typeof planRead>> | undefined;
    try {
      const params = ctx.action.params;
      const aggregate = (actionName === 'query' ? params.values || {} : {}) as AggregateQuery;
      const columns = isExport ? parseColumns(params) : [];
      const paths = [
        ...[...(toList(params.fields) || []), ...(toList(params.appends) || [])].map((item) =>
          item.split('(')[0].split('.'),
        ),
        ...(toList(params.sort) || []).map(sortPath),
        ...filterPaths(params.filter),
        ...filterPaths(aggregate.filter),
        ...[...(aggregate.measures || []), ...(aggregate.dimensions || []), ...(aggregate.orders || [])].map(
          selectionPath,
        ),
        ...columns,
      ];
      const involved = [
        resourceName.split('.')[0],
        collection.name,
        ...(params.targetCollection ? [String(params.targetCollection)] : []),
        ...paths.flatMap((path) => relationTargets(context, collection as Collection, path)),
      ];
      // Without a rule the request keeps the built-in behaviour.
      if (!involved.some((name) => resolver.isManaged(roles, name))) {
        return await next();
      }

      if (params.targetCollection && params.targetCollection !== collection.name) {
        collection = db.getCollection(String(params.targetCollection));
        if (!collection) {
          throw unknownPath(String(params.targetCollection));
        }
      }
      const mode: ReadMode = actionName === 'get' ? 'get' : 'list';
      const access = isExport
        ? resolver.exportAccess(roles, collection.name, actionName)
        : context.access(collection, mode);
      if (!access) {
        throw forbidden(collection.name);
      }
      await checkSourceRecord(context, resourceName, sourceId);

      if (actionName === 'query') {
        params.values = { ...params.values, filter: await guardAggregateQuery(context, collection, aggregate) };
      } else {
        checkRecordKey(collection, params.filterByTk);
        if (params.filter) {
          params.filter = await guardFilter(context, collection, access, params.filter);
        }
        for (const item of toList(params.sort) || []) {
          const scoped = await context.checkPath(collection, access, sortPath(item));
          // The order of the rows would reveal values of hidden related records.
          if (scoped.length) {
            throw forbidden(item);
          }
        }
      }
      if (isExport) {
        for (const column of columns) {
          // Exports load rows themselves, so hidden related records could not be removed from the file.
          if ((await context.checkPath(collection, access, column)).length) {
            throw forbidden(column.join('.'));
          }
        }
      } else if (actionName !== 'query') {
        plan = await planRead(context, collection, access, params);
        if (plan.fields) {
          params.fields = plan.fields;
        } else {
          delete params.fields;
        }
        params.appends = plan.appends;
        delete params.except;
        if (access.filter && params.tree) {
          // Trees are completed with ancestors and descendants regardless of the record scope.
          params.tree = false;
        }
      }
      if (actionName === 'list') {
        limitPageSize(params, access);
        ctx.state.betterAclMaxRecords = String(params.paginate) === 'false' ? access.maxPageSize : null;
      }
    } catch (error) {
      throwHttp(ctx, error);
    }

    await next();

    if (plan?.relations.length && ctx.body) {
      const records = [ctx.body.rows ?? ctx.body].flat() as Model[];
      await pruneRelations(
        context,
        records.filter((record) => record?.dataValues),
        plan.relations,
      );
    }
  };
}

/** Runs after the core ACL step, so the count covers exactly the records that would be returned. */
export async function limitUnpagedList(ctx: Context, next: Next) {
  const max = ctx.state.betterAclMaxRecords as number | null | undefined;
  if (max && ctx.action.actionName === 'list') {
    const { filter } = ctx.action.params;
    const total = await ctx.getCurrentRepository().count({ filter, context: ctx });
    if (total > max) {
      throwHttp(
        ctx,
        new AccessError(400, 'PAGE_SIZE_EXCEEDED', 'At most {{max}} records can be listed at once', { max }),
      );
    }
  }
  await next();
}

/** Chart plugins query other collections through their own resource, which the read guard does not see. */
export function createChartGuard(getResolver: GetResolver) {
  return async function betterAclChartGuard(ctx: Context, next: Next) {
    const { resourceName, actionName, params } = ctx.action;
    const values = params.values as (AggregateQuery & { collection?: string; dataSource?: string }) | undefined;
    if (resourceName !== 'charts' || actionName !== 'queryData' || !values?.collection) {
      return next();
    }
    const roles = getRoles(ctx);
    const resolver = getResolver(values.dataSource || 'main');
    const collection = resolver?.db?.getCollection(values.collection);
    if (roles.includes('root') || !resolver?.db || !collection) {
      return next();
    }
    const context = new AccessContext(ctx, resolver, roles, resolver.db);
    const paths = [
      ...[...(values.measures || []), ...(values.dimensions || []), ...(values.orders || [])].map(selectionPath),
      ...filterPaths(values.filter),
    ];
    const involved = [collection.name, ...paths.flatMap((path) => relationTargets(context, collection, path))];
    if (involved.some((name) => resolver.isManaged(roles, name))) {
      try {
        const filter = await guardAggregateQuery(context, collection, values);
        ctx.action.params.values = { ...values, filter };
      } catch (error) {
        throwHttp(ctx, error);
      }
    }
    await next();
  };
}

/** Reports the rules to the client, so it hides what the server would reject. */
export function createRolesCheck(app: Application, store: RuleStore, getResolver: GetResolver) {
  return async function betterAclRolesCheck(ctx: Context, next: Next) {
    await next();
    if (ctx.action?.resourceName !== 'roles' || ctx.action.actionName !== 'check' || !ctx.body || ctx.status !== 200) {
      return;
    }
    const roles = getRoles(ctx);
    if (roles.includes('root')) {
      return;
    }
    for (const dataSource of app.dataSourceManager.dataSources.values()) {
      const resolver = getResolver(dataSource.name);
      const role = dataSource.name === 'main' ? ctx.body : ctx.bodyMeta?.dataSources?.[dataSource.name];
      if (!resolver || !role) {
        continue;
      }
      const collections = store.managedCollections(dataSource.name, roles);
      const managed = new Set(collections.filter((name) => resolver.isManaged(roles, name)));
      if (roles.some((name) => store.parentsOf(name).length)) {
        // The built-in answer merges inherited roles as if the user had them, without the order of precedence.
        ((role.resources || []) as string[]).forEach((name) => managed.add(name));
      }
      if (!managed.size) {
        continue;
      }
      role.actions = { ...role.actions };
      role.resources = [...new Set([...(role.resources || []), ...managed])];
      for (const resource of managed) {
        for (const action of [...dataSource.acl.getAvailableActions().keys(), 'get', 'list']) {
          const result = dataSource.acl.can({ roles: [...roles], resource, action, rawResourceName: resource });
          if (result) {
            // Conditions stay on the server. They can reveal how records are protected.
            const { filter, ...params } = result.params || {};
            role.actions[`${resource}:${action}`] = params;
          } else {
            delete role.actions[`${resource}:${action}`];
          }
        }
      }
    }
  };
}
