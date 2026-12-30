import type { Collection } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { type AccessResolver, allFields, type Grant, pageSizeLimit, type Permission } from './access';
import { isToMany } from './access-context';
import { RULE_ACTIONS, type RuleAction } from './constants';
import {
  canTouch,
  conditionCovers,
  conditionOf,
  denyCovers,
  missingGrant,
  missingPermission,
} from './escalation/compare';
import type { PolicySnapshot } from './escalation/snapshot';
import { isForeignKeyField, relationsStoredIn } from './foreign-keys';
import type { Filter, Rule } from './rule-store';
import { queryCondition } from './variable-conditions';

/** `error` changes what the rule is meant to do, `warning` probably is a mistake, `info` can be intended. */
const SEVERITIES = {
  invalidRule: 'error',
  missingCollection: 'error',
  brokenVariable: 'error',
  unknownConditionFields: 'error',
  denyNeedsKey: 'warning',
  missingFields: 'warning',
  noRoles: 'warning',
  denyDeleteWithFields: 'warning',
  fieldsHiddenEverywhere: 'warning',
  uncheckedForeignKeys: 'warning',
  shadowedRule: 'warning',
  shadowedFields: 'warning',
  brokenRelations: 'warning',
  invisibleFields: 'warning',
  invisibleRecords: 'warning',
  unlinkableRelations: 'warning',
  requiredFieldsMissing: 'warning',
  exportWithoutList: 'warning',
  redundantRule: 'info',
  redundantOverride: 'info',
  overrideWithoutParents: 'info',
  ignoredPageSize: 'info',
  exportIgnoresPageSize: 'info',
  noAssignableRole: 'info',
} as const;

export type IssueType = keyof typeof SEVERITIES;

interface IssueValues {
  rules?: Rule[];
  roles?: string[];
  actions?: RuleAction[];
  fields?: string[];
  /** A technical reason or a number, depending on the type. */
  detail?: string;
}

export interface Issue {
  type: IssueType;
  severity: (typeof SEVERITIES)[IssueType];
  dataSourceKey: string;
  collectionName: string;
  /** The first one is the rule to look at. */
  rules: { id: string; title: string }[];
  roles: string[];
  actions: RuleAction[];
  fields: string[];
  detail: string;
}

const READS: RuleAction[] = ['get', 'list', 'export'];
/** Fields that NocoBase fills in itself. */
const AUTOMATIC_TYPES = ['uid', 'uuid', 'nanoid', 'snowflakeId', 'sequence', 'sort', 'context'];
const AUTOMATIC_RELATIONS = ['createdBy', 'updatedBy'];

/** Collects problems. The same problem of several roles or actions becomes one entry. */
class Issues {
  private readonly items: Issue[] = [];

  add(type: IssueType, dataSourceKey: string, collectionName: string, values: IssueValues) {
    const { rules = [], roles = [], actions = [], fields = [], detail = '' } = values;
    this.items.push({
      type,
      severity: SEVERITIES[type],
      dataSourceKey,
      collectionName,
      rules: rules.map(({ id, title }) => ({ id, title })),
      roles,
      actions,
      fields,
      detail,
    });
  }

  private merge(items: Issue[], key: 'roles' | 'actions'): Issue[] {
    const merged = new Map<string, Issue>();
    for (const item of items) {
      const id = JSON.stringify({ ...item, [key]: null });
      const values = [...new Set([...(merged.get(id)?.[key] ?? []), ...item[key]])];
      merged.set(id, { ...item, [key]: values });
    }
    return [...merged.values()];
  }

  list(): Issue[] {
    const order = Object.keys(SEVERITIES);
    return this.merge(this.merge(this.items, 'actions'), 'roles').sort(
      (a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.collectionName.localeCompare(b.collectionName),
    );
  }
}

/** Names in a condition that the collection and its relations do not have. */
function unknownFields(collection: Collection, filter: unknown, prefix = ''): string[] {
  if (!isPlainObject(filter)) {
    return [];
  }
  return Object.entries(filter as Filter).flatMap(([key, value]) => {
    if (key.startsWith('$')) {
      return [value].flat().flatMap((item) => unknownFields(collection, item, prefix));
    }
    // Variables of the user and the settings do not belong to the record.
    if (key.includes('{{')) {
      return [];
    }
    const [name, ...rest] = key.split('.');
    const association = collection.model.associations[name];
    if (association) {
      const target = collection.db.getCollectionByModelName(association.target.name);
      return target
        ? unknownFields(target, rest.length ? { [rest.join('.')]: value } : value, `${prefix}${name}.`)
        : [];
    }
    return collection.model.rawAttributes[name] || collection.getField(name) ? [] : [`${prefix}${name}`];
  });
}

/** Problems that a rule has on its own, whatever the roles are. */
function checkRule(issues: Issues, snapshot: PolicySnapshot, rule: Rule) {
  const resolver = snapshot.resolvers.get(rule.dataSourceKey);
  const add = (type: IssueType, values: IssueValues = {}) =>
    issues.add(type, rule.dataSourceKey, rule.collectionName, { rules: [rule], ...values });
  if (rule.invalid) {
    add('invalidRule', { detail: rule.invalid });
    return;
  }
  if (!rule.roles.length && !rule.isDefault) {
    add('noRoles');
  }
  if (!resolver?.dataSource.collectionManager.getCollection(rule.collectionName)) {
    add('missingCollection');
    return;
  }
  const collection = resolver.db?.getCollection(rule.collectionName);
  if (!collection) {
    return;
  }
  const names = allFields(collection);
  const fields = [...(rule.fields ?? [])];
  if (rule.condition) {
    try {
      queryCondition(rule, collection, snapshot.store.getEnv());
    } catch (error) {
      add('brokenVariable', { detail: (error as Error).message });
    }
    const unknown = [...new Set(unknownFields(collection, rule.condition))];
    if (unknown.length) {
      add('unknownConditionFields', { fields: unknown });
    }
  }
  if (rule.effect === 'allow') {
    const missing = fields.filter((name) => !names.includes(name));
    if (missing.length) {
      add('missingFields', { fields: missing });
    }
    // With a relation on this side, writing the key is checked like writing the relation.
    const unchecked = fields.filter(
      (name) =>
        collection.model.rawAttributes[name] &&
        isForeignKeyField(collection, name) &&
        !relationsStoredIn(collection, name).length,
    );
    const writes = (['create', 'update'] as const).filter((action) => rule.actions.has(action));
    if (unchecked.length && writes.length) {
      add('uncheckedForeignKeys', { fields: unchecked, actions: writes });
    }
    return;
  }
  if (rule.fields && rule.actions.has('destroy')) {
    add('denyDeleteWithFields');
  }
  if (!rule.condition) {
    return;
  }
  const reads = READS.filter((action) => rule.actions.has(action));
  if (rule.fields && reads.length) {
    add('fieldsHiddenEverywhere', { fields, actions: reads });
  }
  if (!rule.fields && collection.model.primaryKeyAttributes.length !== 1) {
    add('denyNeedsKey');
  }
}

/** Whether other permissions already give everything that an allow rule gives for an action. */
function grantCovers(collection: Collection, action: RuleAction, grant: Grant, rule: Rule) {
  return (
    !rule.maxPageSize &&
    !(rule.allowNewFields && grant.fields && !grant.rule?.allowNewFields) &&
    conditionCovers(conditionOf(grant), rule.condition, true) &&
    (action === 'destroy' || [...(rule.fields ?? [])].every((field) => canTouch(grant, collection, action, field)))
  );
}

const isDenied = ({ denies }: Permission) => denies.some((rule) => !rule.fields && !rule.condition);

/** Whether a rule, and not the built-in permissions, allows the action. */
const isAllowedByRule = (permission: Permission) => permission.allows.some(({ rule }) => rule) && !isDenied(permission);

/** Problems that a role has on a collection because of how its rules work together. */
class RoleCheck {
  private readonly permissions: Record<RuleAction, Permission>;
  private readonly own: Rule[];
  private readonly names: string[];

  constructor(
    private issues: Issues,
    private snapshot: PolicySnapshot,
    private resolver: AccessResolver,
    private role: string,
    private collection: Collection,
  ) {
    this.permissions = Object.fromEntries(
      RULE_ACTIONS.map((action) => [action, resolver.permission([role], collection, action)]),
    ) as Record<RuleAction, Permission>;
    this.own = snapshot.store.rulesOf(resolver.dataSource.name, role, collection.name).filter((rule) => rule.enabled);
    this.names = allFields(collection);
  }

  run() {
    RULE_ACTIONS.forEach((action) => this.checkShadowed(action));
    this.own.forEach((rule) => (rule.overridesInherited ? this.checkOverride(rule) : this.checkRedundant(rule)));
    this.checkRelations();
    this.checkEditing();
    this.checkCreating();
    this.checkLimits();
  }

  private add(type: IssueType, values: IssueValues) {
    this.issues.add(type, this.resolver.dataSource.name, this.collection.name, { roles: [this.role], ...values });
  }

  /** Limiting what comes from another role is what deny rules are for, so only rules of the role itself count. */
  private checkShadowed(action: RuleAction) {
    const { allows, denies } = this.permissions[action];
    for (const { rule } of allows) {
      if (!rule || !(rule.isDefault || this.own.includes(rule))) {
        continue;
      }
      for (const deny of denies) {
        if (
          deny.invalid ||
          (rule.isDefault && !deny.isDefault) ||
          !conditionCovers(deny.condition, rule.condition, true)
        ) {
          continue;
        }
        const fields = [...(rule.fields ?? [])].filter((field) => deny.fields?.has(field));
        const values = { rules: [rule, deny], actions: [action] };
        if (!deny.fields) {
          this.add('shadowedRule', values);
        } else if (action !== 'destroy' && fields.length) {
          this.add(fields.length === rule.fields?.size ? 'shadowedRule' : 'shadowedFields', {
            ...values,
            fields: fields.length === rule.fields?.size ? [] : fields,
          });
        }
      }
    }
  }

  private checkRedundant(rule: Rule) {
    const covers = (action: RuleAction, wide: Rule | Grant, narrow: Rule) =>
      'effect' in wide ? denyCovers(wide, narrow, true) : grantCovers(this.collection, action, wide, narrow);
    // Of two equal rules only the later one is reported.
    const isEarlier = (action: RuleAction, other?: Rule) => {
      const index = other ? this.own.indexOf(other) : -1;
      if (!other || index < this.own.indexOf(rule)) {
        return true;
      }
      const reverse = this.permissions[action].allows.find((grant) => grant.rule === rule) ?? rule;
      return !covers(action, reverse, other);
    };
    const others = [...rule.actions].map((action) => {
      const { allows, denies } = this.permissions[action];
      if (rule.effect === 'deny') {
        const other = denies.find(
          (item) => item !== rule && !item.invalid && covers(action, item, rule) && isEarlier(action, item),
        );
        return other && { other };
      }
      const grant = allows.find(
        (item) => item.rule !== rule && covers(action, item, rule) && isEarlier(action, item.rule),
      );
      return grant && { other: grant.rule };
    });
    if (others.every(Boolean)) {
      const rules = [...new Set(others.flatMap((item) => item?.other ?? []))];
      this.add('redundantRule', { rules: [rule, ...rules] });
    }
  }

  private checkOverride(rule: Rule) {
    const parents = this.snapshot.store.parentsOf(this.role);
    if (!parents.length) {
      this.add('overrideWithoutParents', { rules: [rule] });
      return;
    }
    const isSame = [...rule.actions].every((action) => {
      const inherited = this.resolver.permission(parents, this.collection, action);
      const own = this.permissions[action];
      return (
        !missingGrant(this.collection, action, inherited, own, true) &&
        !missingGrant(this.collection, action, own, inherited, true)
      );
    });
    if (isSame) {
      this.add('redundantOverride', { rules: [rule] });
    }
  }

  private targetOf(field: string) {
    const association = this.collection.model.associations[field];
    return association && this.collection.db.getCollectionByModelName(association.target.name);
  }

  /** Relations that a rule names and the role may use for one of the actions, with the rules that name them. */
  private relations(actions: RuleAction[]) {
    const found = new Map<Rule, Set<string>>();
    for (const action of actions) {
      const { allows, denies } = this.permissions[action];
      if (isDenied(this.permissions[action])) {
        continue;
      }
      for (const { rule } of allows) {
        for (const field of rule?.fields ?? []) {
          if (rule && this.targetOf(field) && !denies.some((deny) => !deny.condition && deny.fields?.has(field))) {
            found.set(rule, (found.get(rule) ?? new Set()).add(field));
          }
        }
      }
    }
    return found;
  }

  private checkRelations() {
    const { associations } = this.collection.model;
    for (const [rule, names] of this.relations(['get', 'list'])) {
      const fields = [...names].filter((name) => {
        const mode = isToMany(associations[name]) ? 'list' : 'record';
        return !this.resolver.access([this.role], this.targetOf(name)?.name as string, mode);
      });
      if (fields.length) {
        this.add('brokenRelations', { rules: [rule], fields });
      }
    }
    for (const [rule, names] of this.relations(['create', 'update'])) {
      const fields = [...names].filter(
        (name) =>
          !AUTOMATIC_RELATIONS.includes(this.collection.getField(name)?.options.interface) &&
          (!this.resolver.access([this.role], this.targetOf(name)?.name as string, 'record') || !this.canLink(name)),
      );
      if (fields.length) {
        this.add('unlinkableRelations', { rules: [rule], fields });
      }
    }
  }

  private canLink(name: string) {
    const association = this.collection.model.associations[name] as unknown as {
      associationType: string;
      through?: { model: { name: string } };
    };
    const links =
      association.associationType === 'BelongsToMany' &&
      this.collection.db.getCollectionByModelName(association.through?.model.name as string);
    if (!links) {
      return true;
    }
    const permission = this.resolver.linkRecordPermission([this.role], links, 'create');
    return permission.allows.length > 0 && !isDenied(permission);
  }

  private checkEditing() {
    const access = this.resolver.access([this.role], this.collection.name, 'get');
    if (!access) {
      const actions = (['update', 'destroy'] as const).filter((action) => isAllowedByRule(this.permissions[action]));
      const seen = actions.length && this.resolver.access([this.role], this.collection.name, 'list');
      // Deleting from a table is fine, but an edit form has to open the record.
      const blocked = seen ? actions.filter((action) => action === 'update') : actions;
      if (blocked.length) {
        this.add('invisibleRecords', { actions: blocked });
      }
      return;
    }
    if (isDenied(this.permissions.update)) {
      return;
    }
    for (const { rule } of this.permissions.update.allows) {
      const fields = [...(rule?.fields ?? [])].filter((name) => {
        const { type, hidden } = this.collection.getField(name)?.options ?? {};
        return this.names.includes(name) && access.fields && !access.fields.has(name) && !hidden && type !== 'password';
      });
      if (rule && fields.length) {
        this.add('invisibleFields', { rules: [rule], fields });
      }
    }
  }

  private checkCreating() {
    const permission = this.permissions.create;
    const { rawAttributes } = this.collection.model;
    if (!isAllowedByRule(permission)) {
      return;
    }
    const canSet = (name: string) =>
      permission.allows.some((grant) => canTouch(grant, this.collection, 'create', name)) &&
      !permission.denies.some((rule) => !rule.condition && rule.fields?.has(name));
    const fields = [...this.collection.fields.values()]
      .filter(({ options }) => {
        const attribute = rawAttributes[options.name];
        return (
          attribute?.allowNull === false &&
          attribute.defaultValue === undefined &&
          !attribute.primaryKey &&
          !attribute.autoIncrement &&
          !AUTOMATIC_TYPES.includes(options.type)
        );
      })
      .map(({ options }) => options.name as string)
      .filter((name) => ![name, ...relationsStoredIn(this.collection, name)].some(canSet));
    if (fields.length) {
      this.add('requiredFieldsMissing', {
        rules: permission.allows.flatMap(({ rule }) => rule ?? []),
        fields,
      });
    }
  }

  private checkLimits() {
    const { list, export: exported } = this.permissions;
    const canExport = isAllowedByRule(exported);
    const canList = list.allows.length > 0 && !isDenied(list);
    const rules = exported.allows.flatMap(({ rule }) => rule ?? []);
    if (canExport && !canList) {
      this.add('exportWithoutList', { rules });
    }
    const limit = pageSizeLimit(list.allows);
    if (canExport && canList && limit) {
      this.add('exportIgnoresPageSize', { rules, detail: String(limit) });
    }
    // Within a role the strictest limit counts.
    for (const { role, rule } of list.allows) {
      const strictest = pageSizeLimit(list.allows.filter((grant) => grant.role === role));
      if (rule?.maxPageSize && strictest && rule.maxPageSize > strictest) {
        this.add('ignoredPageSize', { rules: [rule], detail: String(strictest) });
      }
    }
  }
}

/** Finds roles that may change who has which role, but can only ever assign their own role or the default one. */
function checkAssigning(issues: Issues, snapshot: PolicySnapshot, role: string) {
  const main = snapshot.resolvers.get('main');
  const others = [...snapshot.roles].filter(([name, info]) => !['root', role].includes(name) && !info.isDefault);
  const targets: [string, string?][] = [['rolesUsers'], ['users', 'roles'], ['roles', 'users']];
  for (const [name, field] of main && others.length ? targets : []) {
    const collection = main?.db?.getCollection(name);
    const rules = (['create', 'update'] as const).flatMap((action) => {
      const permission = collection && main?.permission([role], collection, action);
      return permission && !isDenied(permission)
        ? permission.allows.flatMap(({ rule }) => (rule && (!field || rule.fields?.has(field)) ? rule : []))
        : [];
    });
    if (rules.length) {
      if (others.every(([other]) => missingPermission(snapshot, [role], snapshot, other))) {
        issues.add('noAssignableRole', 'main', name, { rules: [...new Set(rules)], roles: [role] });
      }
      return;
    }
  }
}

/** Looks for rules that contradict each other, have no effect or probably do not do what they are meant to do. */
export function checkPolicy(snapshot: PolicySnapshot): Issue[] {
  const issues = new Issues();
  const { store } = snapshot;
  store
    .all()
    .filter((rule) => rule.enabled)
    .forEach((rule) => checkRule(issues, snapshot, rule));
  for (const role of snapshot.roles.keys()) {
    if (store.expand([role]).includes('root')) {
      continue;
    }
    for (const [key, resolver] of snapshot.resolvers) {
      for (const name of store.managedCollections(key, [role])) {
        const collection = resolver.db?.getCollection(name);
        if (collection) {
          new RoleCheck(issues, snapshot, resolver, role, collection).run();
        }
      }
    }
    checkAssigning(issues, snapshot, role);
  }
  return issues.list();
}
