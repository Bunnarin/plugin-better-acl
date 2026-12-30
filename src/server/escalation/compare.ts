import type { Collection } from '@nocobase/database';
import { isEqual } from 'lodash';
import { type AccessResolver, allFields, type Grant, grantsField, pageSizeLimit, type Permission } from '../access';
import { RULE_ACTIONS, type RuleAction } from '../constants';
import { storesLinks } from '../foreign-keys';
import type { Filter, Rule } from '../rule-store';
import type { PolicySnapshot } from './snapshot';

/** Built-in actions that the actions of rules stand for. */
const COVERED_ACTIONS = ['view', 'create', 'update', 'destroy', 'export'];

/** Splits a condition into parts that must all hold. */
function conjuncts(condition: Filter | null | undefined): Filter[] {
  return Object.entries(condition || {}).flatMap(([key, value]) =>
    key === '$and' && Array.isArray(value) ? value.flatMap((item) => conjuncts(item as Filter)) : [{ [key]: value }],
  );
}

/**
 * Whether every record that meets the narrow condition is certain to meet the wide one. There is no general way to prove
 * this, so it only holds when the narrow condition contains the wide one literally.
 */
export function conditionCovers(
  wide: Filter | null | undefined,
  narrow: Filter | null | undefined,
  sameRole = false,
): boolean {
  const required = conjuncts(wide);
  // The same condition on the current role gives another result for another role.
  if (!sameRole && JSON.stringify(required).includes('$nRole')) {
    return false;
  }
  const given = conjuncts(narrow);
  return required.every((part) => given.some((item) => isEqual(item, part)));
}

// Rules are compared by what they say, because the change may be to a rule that both roles have.
export const conditionOf = ({ rule, condition }: Grant) => (rule ? rule.condition : condition);

export const canTouch = (grant: Grant, collection: Collection, action: RuleAction, field: string) =>
  ['get', 'list', 'export'].includes(action)
    ? !grant.fields || grant.fields.has(field)
    : grantsField(grant, collection, field);

export function denyCovers(wide: Rule, narrow: Rule, sameRole: boolean) {
  const { fields } = narrow;
  return (
    (!wide.fields || Boolean(fields && [...fields].every((field) => wide.fields?.has(field)))) &&
    conditionCovers(wide.condition, narrow.condition, sameRole)
  );
}

/** Returns what the target allows beyond the actor, or null when the actor certainly has all of it. */
export function missingGrant(
  collection: Collection,
  action: RuleAction,
  actor: Permission,
  target: Permission,
  sameRole = false,
): string | null {
  const name = `${collection.name}:${action}`;
  if (!target.allows.length || target.denies.some((rule) => !rule.fields && !rule.condition)) {
    return null;
  }
  const fields = action === 'destroy' ? [] : allFields(collection);
  const denied = (field: string) => target.denies.some((rule) => !rule.condition && rule.fields?.has(field));
  const touched = new Set<string>();
  for (const grant of target.allows) {
    const candidates = actor.allows.filter((item) => conditionCovers(conditionOf(item), conditionOf(grant), sameRole));
    if (!candidates.length) {
      return name;
    }
    for (const field of fields) {
      if (canTouch(grant, collection, action, field) && !denied(field)) {
        touched.add(field);
        if (!candidates.some((item) => canTouch(item, collection, action, field))) {
          return `${name} (${field})`;
        }
      }
    }
  }
  const deny = actor.denies.find(
    (rule) =>
      (!rule.fields || [...rule.fields].some((field) => touched.has(field))) &&
      !target.denies.some((item) => denyCovers(item, rule, sameRole)),
  );
  if (deny) {
    return `${name} (${deny.title})`;
  }
  const limit = pageSizeLimit(actor.allows);
  const targetLimit = pageSizeLimit(target.allows);
  return action === 'list' && limit && (!targetLimit || targetLimit > limit) ? `${name} (> ${limit})` : null;
}

type Params = { filter?: Filter; fields?: string[]; whitelist?: string[]; appends?: string[] };

/** Compares actions that rules do not cover, and collections that are not in an SQL database. */
function missingAction(
  actor: AccessResolver,
  actorRoles: string[],
  target: AccessResolver,
  role: string,
  name: string,
) {
  const { acl } = target.dataSource;
  const isSql = Boolean(target.db?.getCollection(name));
  for (const action of acl.getAvailableActions().keys()) {
    if (isSql && COVERED_ACTIONS.includes(action)) {
      continue;
    }
    const wanted = target.can({ roles: [role], resource: name, action });
    if (!wanted) {
      continue;
    }
    const own = actor.can({ roles: [...actorRoles], resource: name, action });
    const params = (own?.params || {}) as Params;
    const wantedParams = (wanted.params || {}) as Params;
    const covers = (key: 'fields' | 'whitelist' | 'appends') =>
      !params[key] || Boolean(wantedParams[key]?.every((field) => params[key]?.includes(field)));
    if (
      !own ||
      !conditionCovers(params.filter, wantedParams.filter, actorRoles.length === 1 && actorRoles[0] === role) ||
      !covers('fields') ||
      !covers('whitelist') ||
      (wantedParams.appends?.length && !covers('appends'))
    ) {
      return `${name}:${action}`;
    }
  }
  return null;
}

/** General permissions, for example `view` or `view:own`. They also cover collections that do not exist yet. */
function generalActions(snapshot: PolicySnapshot, dataSourceKey: string, roles: string[]) {
  const acl = snapshot.resolvers.get(dataSourceKey)?.dataSource.acl;
  return snapshot.store.expand(roles).flatMap((name) => {
    const strategy = acl?.getRole(name)?.getStrategy();
    if (strategy?.options.actions === '*') {
      return [...acl.getAvailableActions().keys()].map((action) => ({ action, scope: 'all' }));
    }
    // Core only looks for the resolved name, so an alias such as `list` has no effect here.
    return Object.entries(strategy?.actionsAsObject ?? {})
      .filter(([action]) => acl?.resolveActionAlias(action) === action)
      .map(([action, scope]) => ({ action, scope: scope || 'all' }));
  });
}

/**
 * Returns a permission that the role has and the actor does not, or null when the actor certainly has all of them. In
 * case of doubt the permission counts as missing.
 */
export function missingPermission(
  before: PolicySnapshot,
  actorRoles: string[],
  snapshot: PolicySnapshot,
  role: string,
): string | null {
  if (actorRoles.includes('root') || (snapshot === before && actorRoles.includes(role))) {
    return null;
  }
  if (snapshot.store.expand([role]).some((name) => name === 'root')) {
    return 'root';
  }
  const sameRole = actorRoles.length === 1 && actorRoles[0] === role;
  const snippets = before.snippets(actorRoles);
  for (const snippet of snapshot.snippets([role])) {
    if (!snippets.has(snippet)) {
      return snippet;
    }
  }
  const menus = before.menus(actorRoles);
  for (const menu of snapshot.menus([role])) {
    if (!menus.has(menu)) {
      return menu;
    }
  }
  const configures = (source: PolicySnapshot, roles: string[]) =>
    source.store.expand(roles).some((name) => source.roles.get(name)?.allowConfigure);
  if (configures(snapshot, [role]) && !configures(before, actorRoles)) {
    return 'allowConfigure';
  }

  for (const [key, target] of snapshot.resolvers) {
    const actor = before.resolvers.get(key);
    const prefix = key === 'main' ? '' : `${key} / `;
    if (!actor) {
      return key;
    }
    const general = generalActions(before, key, actorRoles);
    for (const { action, scope } of generalActions(snapshot, key, [role])) {
      if (!general.some((item) => item.action === action && ['all', scope].includes(item.scope))) {
        return `${prefix}${scope === 'all' ? action : `${action}:${scope}`}`;
      }
    }
    // The collection manager leaves out link collections that were created automatically.
    const names = new Set([
      ...target.dataSource.collectionManager.getCollections().map(({ options }) => options.name as string),
      ...(target.db?.collections.keys() ?? []),
    ]);
    for (const name of names) {
      const collection = target.db?.getCollection(name);
      let missing = missingAction(actor, actorRoles, target, role, name);
      if (collection) {
        for (const action of RULE_ACTIONS) {
          missing ??= missingGrant(
            collection,
            action,
            actor.permission(actorRoles, collection, action),
            target.permission([role], collection, action),
            sameRole,
          );
        }
        // Without rules, linking records is free.
        const comparesLinks = actor.isManaged(actorRoles, name) && storesLinks(collection);
        for (const action of comparesLinks ? (['create', 'destroy'] as const) : []) {
          missing ??= missingGrant(
            collection,
            action,
            actor.linkRecordPermission(actorRoles, collection, action),
            target.linkRecordPermission([role], collection, action),
            sameRole,
          );
        }
      }
      if (missing) {
        return `${prefix}${missing}`;
      }
    }
  }
  return null;
}
