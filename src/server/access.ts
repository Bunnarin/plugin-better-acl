import type { ACL, CanResult } from '@nocobase/acl';
import type { DataSource, SequelizeCollectionManager } from '@nocobase/data-source-manager';
import type { Collection, Database } from '@nocobase/database';
import { assign } from '@nocobase/utils';
import type { Association } from 'sequelize';
import type { RuleAction } from './constants';
import { excludeDenied } from './deny-conditions';
import { isForeignKeyField } from './foreign-keys';
import type { Filter, Rule, RuleStore } from './rule-store';
import { matchNothing, queryCondition } from './variable-conditions';

/** `record` covers reads that are allowed when either get or list is allowed. */
export type ReadMode = 'get' | 'list' | 'record';

export interface ReadAccess {
  /** Null means every field. */
  fields: Set<string> | null;
  /** Null means every record. */
  filter: Filter | null;
  /** Null means no limit. */
  maxPageSize: number | null;
}

/** One reason to allow an action: an allow rule, or the built-in permission of a role without rules. */
export interface Grant {
  role: string;
  rule?: Rule;
  condition: Filter | null;
  fields: Set<string> | null;
  maxPageSize: number | null;
  /** Also covers foreign keys. */
  anyField?: boolean;
}

export interface Permission {
  allows: Grant[];
  denies: Rule[];
}

type CanOptions = Parameters<ACL['can']>[0];
type ActionParams = {
  fields?: string[];
  appends?: string[];
  whitelist?: string[];
  filter?: Filter;
  [key: string]: unknown;
};

type BelongsToMany = Association & { through: { model: { name: string } } };

const READ_ACTIONS: Record<string, ReadMode> = { get: 'get', list: 'list', query: 'list' };
const WRITE_ACTIONS: Record<string, RuleAction> = {
  create: 'create',
  importXlsx: 'create',
  update: 'update',
  destroy: 'destroy',
};
export const EXPORT_ACTIONS = ['export', 'customExport'];

export function recordKeys(collection: Collection): string[] {
  const keys = [collection.model.primaryKeyAttribute, collection.filterTargetKey].flat();
  return [...new Set(keys.filter((key): key is string => Boolean(key) && key in collection.model.rawAttributes))];
}

export const allFields = (collection: Collection) => [
  ...Object.keys(collection.model.rawAttributes),
  ...Object.keys(collection.model.associations),
];

const isEmptyFilter = (filter: unknown) => !filter || !Object.keys(filter).length;

function allOf(filters: (Filter | null | undefined)[]): Filter | null {
  const parts = filters.filter((filter): filter is Filter => !isEmptyFilter(filter));
  return parts.length > 1 ? { $and: parts } : parts[0] ?? null;
}

function anyOf(filters: (Filter | null)[]): Filter | null {
  return filters.some((filter) => !filter) ? null : filters.length === 1 ? filters[0] : { $or: filters as Filter[] };
}

function largestLimit(limits: (number | null)[]) {
  return limits.some((limit) => !limit) ? null : Math.max(...(limits as number[]));
}

/** Within a role the strictest page size counts; a user with several roles gets the most generous one. */
function pageSizeLimit(allows: Grant[]) {
  const byRole = new Map<string, number | null>();
  for (const { role, maxPageSize } of allows) {
    const previous = byRole.get(role);
    byRole.set(role, previous && maxPageSize ? Math.min(previous, maxPageSize) : previous || maxPageSize);
  }
  return largestLimit([...byRole.values()]);
}

function mergeAccess(items: ReadAccess[]): ReadAccess {
  return {
    fields: items.some((item) => !item.fields)
      ? null
      : new Set(items.flatMap((item) => [...(item.fields as Set<string>)])),
    filter: anyOf(items.map((item) => item.filter)),
    maxPageSize: largestLimit(items.map((item) => item.maxPageSize)),
  };
}

/** Whether a grant lets a field be written. Foreign keys must be named, so that relations go through their own rules. */
export function grantsField(grant: Grant, collection: Collection, field: string) {
  if (grant.fields) {
    return grant.fields.has(field);
  }
  return Boolean(grant.anyField) || !isForeignKeyField(collection, field);
}

export const affectsFields = (rule: Rule, fields: string[]) =>
  !rule.fields || fields.some((field) => rule.fields?.has(field));

/**
 * The records on which an action may touch all the given fields: null for every record, false for none. Every field needs
 * an allow rule that matches the record, and no deny rule may match it.
 */
export function recordFilter(
  collection: Collection,
  { allows, denies }: Permission,
  fields: string[] = [],
): Filter | null | false {
  const groups = fields.length
    ? fields.map((field) => allows.filter((grant) => grantsField(grant, collection, field)))
    : [allows];
  const relevant = denies.filter((rule) => affectsFields(rule, fields));
  if (groups.some((group) => !group.length) || relevant.some((rule) => !rule.condition)) {
    return false;
  }
  // Deny rules exclude records by key, which needs exactly one key column.
  if (relevant.length && collection.model.primaryKeyAttributes.length !== 1) {
    return false;
  }
  const conditions = new Map<string, Filter | null>();
  for (const group of groups) {
    const condition = anyOf(group.map((grant) => grant.condition));
    conditions.set(JSON.stringify(condition), condition);
  }
  return allOf([...conditions.values(), ...relevant.map((rule) => excludeDenied(collection, rule.id))]);
}

export class AccessResolver {
  private readonly builtInCan: ACL['can'];

  constructor(
    readonly dataSource: DataSource,
    private store: RuleStore,
  ) {
    this.builtInCan = dataSource.acl.can.bind(dataSource.acl);
  }

  /** Makes every consumer of the ACL (requests, exports, charts, files, AI tools) see the rules. */
  install() {
    this.dataSource.acl.can = (options) => this.can(options);
  }

  get db(): Database | undefined {
    return (this.dataSource.collectionManager as SequelizeCollectionManager)?.db;
  }

  isManaged(roles: string[], collectionName: string) {
    return !roles.includes('root') && this.store.isManaged(this.dataSource.name, roles, collectionName);
  }

  /**
   * Collects the rules of all roles. A role with an allow rule on a collection is governed by its rules alone; otherwise
   * its built-in permission counts as allowed. Deny rules of any role always apply.
   */
  permission(
    roles: string[],
    collection: Collection,
    action: RuleAction,
    builtInGrant = (role: string) => this.builtInGrant(role, collection, action),
  ): Permission {
    const permission: Permission = { allows: [], denies: [] };
    if (this.store.failed) {
      return permission;
    }
    for (const role of roles) {
      const rules = this.store.rulesOf(this.dataSource.name, role, collection.name);
      permission.denies.push(
        ...rules.filter((rule) => rule.enabled && rule.effect === 'deny' && rule.actions.has(action)),
      );
      const allowRules = rules.filter((rule) => rule.effect === 'allow');
      if (allowRules.length) {
        const own = allowRules.filter((rule) => rule.enabled && rule.actions.has(action));
        permission.allows.push(
          ...own.map((rule) => ({
            role,
            rule,
            condition: this.ruleCondition(rule, collection),
            fields: rule.fields,
            maxPageSize: rule.maxPageSize,
          })),
        );
      } else {
        const grant = builtInGrant(role);
        if (grant) {
          permission.allows.push(grant);
        }
      }
    }
    permission.denies = [...new Set(permission.denies)];
    return permission;
  }

  private ruleCondition(rule: Rule, collection: Collection): Filter | null {
    try {
      return queryCondition(rule, collection, this.store.getEnv());
    } catch {
      // A variable was deleted. The reason is logged when the conditions are resolved for the request.
      return matchNothing(collection);
    }
  }

  getEnv() {
    return this.store.getEnv();
  }

  /** Records can be linked to others when the user may read them. */
  linkPermission(roles: string[], collection: Collection): Permission {
    const reads = (['get', 'list'] as const).map((mode) => this.permission(roles, collection, mode));
    return {
      allows: reads.flatMap(({ allows }) => allows),
      denies: [...new Set(reads.flatMap(({ denies }) => denies.filter((rule) => !rule.fields)))],
    };
  }

  /** Built-in permissions never apply to the records that store links, so roles without an allow rule may link freely. */
  linkRecordPermission(roles: string[], links: Collection, action: 'create' | 'destroy'): Permission {
    return this.permission(roles, links, action, (role) => ({
      role,
      condition: null,
      fields: null,
      maxPageSize: null,
    }));
  }

  private builtInGrant(role: string, collection: Collection, action: string): Grant | null {
    const result = this.builtInCan({ role, resource: collection.name, action });
    if (!result) {
      return null;
    }
    const params = (result.params || {}) as ActionParams;
    const fields = params.whitelist ?? (params.fields && [...params.fields, ...(params.appends || [])]);
    return {
      role,
      condition: isEmptyFilter(params.filter) ? null : (params.filter as Filter),
      fields: fields ? new Set(fields) : null,
      maxPageSize: null,
    };
  }

  /** What the roles may read, or null when they may not read at all. */
  access(roles: string[], collectionName: string, mode: ReadMode): ReadAccess | null {
    const collection = this.db?.getCollection(collectionName);
    if (!collection) {
      return null;
    }
    const modes = mode === 'record' ? (['get', 'list'] as const) : [mode];
    const items = modes
      .map((item) => this.toReadAccess(collection, this.permission(roles, collection, item)))
      .filter((item): item is ReadAccess => Boolean(item));
    return items.length ? mergeAccess(items) : null;
  }

  /** Exports are reads of many records, so they need list access as well as their own permission. */
  exportAccess(roles: string[], collectionName: string, action: string): ReadAccess | null {
    const list = this.access(roles, collectionName, 'list');
    const collection = this.db?.getCollection(collectionName);
    const builtIn = (role: string) => this.builtInGrant(role, collection as Collection, action);
    const own = collection && this.toReadAccess(collection, this.permission(roles, collection, 'export', builtIn));
    if (!list || !own) {
      return null;
    }
    return {
      fields:
        list.fields && own.fields
          ? new Set([...own.fields].filter((name) => list.fields?.has(name)))
          : list.fields ?? own.fields,
      filter: allOf([list.filter, own.filter]),
      maxPageSize: null,
    };
  }

  private toReadAccess(collection: Collection, permission: Permission): ReadAccess | null {
    const filter = recordFilter(collection, {
      ...permission,
      denies: permission.denies.filter((rule) => !rule.fields),
    });
    if (filter === false) {
      return null;
    }
    // A list returns the same columns for every row, so a field denied on some records is left out of all of them.
    const denied = new Set(permission.denies.flatMap((rule) => [...(rule.fields || [])]));
    const { allows } = permission;
    const names = allows.some((grant) => !grant.fields)
      ? denied.size
        ? allFields(collection)
        : null
      : allows.flatMap((grant) => [...(grant.fields as Set<string>)]);
    const { rawAttributes, associations } = collection.model;
    return {
      fields:
        names &&
        new Set([
          ...names.filter((name) => (rawAttributes[name] || associations[name]) && !denied.has(name)),
          ...recordKeys(collection),
        ]),
      filter,
      maxPageSize: pageSizeLimit(allows),
    };
  }

  private can(options: CanOptions): CanResult | null {
    const roles = options.role ? [options.role] : options.roles || [];
    if (!this.isManaged(roles, options.resource)) {
      return this.builtInCan(options);
    }
    const action = this.dataSource.acl.resolveActionAlias(options.action);
    // Aggregate queries ask for `view` without a request resource. They read many records, so they need list access.
    // Record-level checks (file access, allowed actions) always pass the request resource.
    const mode: ReadMode | undefined =
      READ_ACTIONS[options.action] ?? (action === 'view' ? (options.rawResourceName ? 'record' : 'list') : undefined);
    if (mode) {
      return this.readResult(options, roles, this.access(roles, options.resource, mode));
    }
    if (EXPORT_ACTIONS.includes(action)) {
      return this.readResult(options, roles, this.exportAccess(roles, options.resource, options.action));
    }
    if (WRITE_ACTIONS[action]) {
      return this.writeResult(options, roles, action);
    }
    return this.store.failed ? null : this.builtInCan(options);
  }

  private readResult(options: CanOptions, roles: string[], access: ReadAccess | null): CanResult | null {
    if (!access) {
      return null;
    }
    const params: ActionParams = {};
    if (access.fields) {
      const associations = this.db?.getCollection(options.resource)?.model.associations || {};
      params.fields = [...access.fields].filter((name) => !associations[name]);
      params.appends = [...access.fields].filter((name) => associations[name]);
    }
    return this.toCanResult(options, roles, params, access.filter);
  }

  private writeResult(options: CanOptions, roles: string[], action: string): CanResult | null {
    const collection = this.db?.getCollection(options.resource);
    if (!collection) {
      return null;
    }
    const ruleAction = WRITE_ACTIONS[action];
    const permission = this.permission(roles, collection, ruleAction, (role) =>
      this.builtInGrant(role, collection, action),
    );
    const filter = recordFilter(collection, permission);
    if (filter === false) {
      return null;
    }
    if (ruleAction === 'destroy') {
      return this.toCanResult(options, roles, {}, filter);
    }
    const writable = allFields(collection).filter(
      (field) =>
        permission.allows.some((grant) => grantsField(grant, collection, field)) &&
        !permission.denies.some((rule) => !rule.condition && rule.fields?.has(field)),
    );
    if (action === 'importXlsx') {
      // Imports link related records themselves, so a relation is only importable when any record may be linked.
      const importable = writable.filter((field) => {
        const association = collection.model.associations[field];
        const target = association && this.db?.getCollectionByModelName(association.target.name);
        const links =
          association?.associationType === 'BelongsToMany' &&
          this.db?.getCollectionByModelName((association as BelongsToMany).through.model.name);
        return (
          (!target || recordFilter(target, this.linkPermission(roles, target)) === null) &&
          (!links || recordFilter(links, this.linkRecordPermission(roles, links, 'create')) === null)
        );
      });
      return this.toCanResult(options, roles, { fields: importable }, null);
    }
    if (ruleAction === 'create') {
      // A condition on new records cannot be part of a query. It is checked after the record is saved.
      return this.toCanResult(options, roles, { whitelist: writable }, null);
    }
    // Core finds the records of an array update by the keys in its values. Changed keys were already rejected.
    return this.toCanResult(
      options,
      roles,
      { whitelist: [...new Set([...writable, ...recordKeys(collection)])] },
      filter,
    );
  }

  private toCanResult(options: CanOptions, roles: string[], params: ActionParams, filter: Filter | null): CanResult {
    if (filter) {
      params.filter = structuredClone(filter);
    }
    const fixedParams = this.dataSource.acl['fixedParamsManager'].getParams(
      options.rawResourceName || options.resource,
      options.action,
    );
    return {
      role: roles[0],
      resource: options.resource,
      action: options.action,
      params: assign(params, fixedParams, { filter: 'andMerge' }),
    };
  }
}
