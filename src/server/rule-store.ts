import type { Database, Model, Transaction } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { INHERITANCE_COLLECTION, RULE_ACTIONS, RULE_COLLECTION, type RuleAction } from './constants';
import { mapEveryConditions, splitEvery } from './every-conditions';
import { expandRoles, type RoleParents, validateParents } from './inheritance';
import { mapVariableConditions, type Variables } from './variable-conditions';

export type Filter = Record<string, unknown>;

export interface Rule {
  id: string;
  title: string;
  message: string | null;
  enabled: boolean;
  effect: 'allow' | 'deny';
  dataSourceKey: string;
  collectionName: string;
  actions: Set<RuleAction>;
  /** Null matches every record. */
  condition: Filter | null;
  /** Null means every field. Only deny rules may leave it empty. */
  fields: Set<string> | null;
  maxPageSize: number | null;
  isDefault: boolean;
  overridesInherited: boolean;
  allowNewFields: boolean;
  /** Names of the roles that the rule is assigned to. */
  roles: string[];
  /** Why the rule cannot be used, or null. It blocks its collection then. */
  invalid: string | null;
}

const FIELD_ACTIONS = ['get', 'list', 'create', 'update', 'export'];

/** Returns why a rule is invalid, or null when it is valid. */
export function validateRule(row: Record<string, unknown>): string | null {
  if (typeof row.title !== 'string' || !row.title.trim()) {
    return 'title is required';
  }
  if (typeof row.collectionName !== 'string' || !row.collectionName) {
    return 'collectionName is required';
  }
  if (row.effect !== 'allow' && row.effect !== 'deny') {
    return 'effect must be allow or deny';
  }
  const { actions, fields } = row;
  if (!Array.isArray(actions) || !actions.length || actions.some((action) => !RULE_ACTIONS.includes(action))) {
    return `actions must be a list of ${RULE_ACTIONS.join(', ')}`;
  }
  if (fields !== null && fields !== undefined) {
    if (!Array.isArray(fields) || fields.some((field) => typeof field !== 'string' || field.includes('.'))) {
      return 'fields must be a list of field names';
    }
    if (row.effect === 'deny' && !fields.length) {
      return 'a deny rule must name at least one field, or leave fields empty to deny the whole record';
    }
  } else if (row.effect === 'allow' && actions.some((action) => FIELD_ACTIONS.includes(action))) {
    return 'an allow rule must list the permitted fields';
  }
  if (row.condition !== null && row.condition !== undefined && !isPlainObject(row.condition)) {
    return 'condition must be a filter object';
  }
  if (row.condition) {
    try {
      mapEveryConditions(
        mapVariableConditions(row.condition as Filter, (_variable, value) => {
          splitEvery(value);
          return {};
        }),
        () => ({}),
      );
    } catch (error) {
      return (error as Error).message;
    }
  }
  const max = row.maxPageSize;
  if (max !== null && max !== undefined && (!Number.isInteger(max) || Number(max) <= 0)) {
    return 'maxPageSize must be a positive integer';
  }
  return null;
}

function toRule(data: Record<string, unknown>, invalid: string | null): Rule {
  const base = {
    id: String(data.id),
    title: String(data.title ?? ''),
    message: (data.message as string) || null,
    dataSourceKey: String(data.dataSourceKey || 'main'),
    collectionName: String(data.collectionName),
    isDefault: Boolean(data.isDefault),
    overridesInherited: Boolean(data.overridesInherited),
    allowNewFields: Boolean(data.allowNewFields),
    roles: ((data.roles || []) as { name: string }[]).map(({ name }) => name),
    invalid,
  };
  if (invalid) {
    // A rule that cannot be understood must not open access, so it blocks its collection until it is fixed.
    return {
      ...base,
      enabled: true,
      effect: 'deny',
      actions: new Set(RULE_ACTIONS),
      condition: null,
      fields: null,
      maxPageSize: null,
    };
  }
  const condition = data.condition as Filter | null;
  return {
    ...base,
    enabled: Boolean(data.enabled),
    effect: data.effect as Rule['effect'],
    actions: new Set(data.actions as RuleAction[]),
    condition: condition && Object.keys(condition).length ? condition : null,
    fields: Array.isArray(data.fields) ? new Set(data.fields as string[]) : null,
    maxPageSize: (data.maxPageSize as number) ?? null,
  };
}

export class RuleStore {
  private rules = new Map<string, Rule>();
  private byTarget = new Map<string, Rule[]>();
  private parents: RoleParents = new Map();
  failed = false;

  constructor(
    private db: Database,
    private onError: (message: string, error?: unknown) => void,
    /** The values from "Variables and secrets". */
    readonly getEnv: () => Variables = () => ({}),
  ) {}

  private key(dataSourceKey: string, roleName: string, collectionName: string) {
    return JSON.stringify([dataSourceKey, roleName, collectionName]);
  }

  async reload(transaction?: Transaction) {
    try {
      const rows: Model[] = await this.db.getRepository(RULE_COLLECTION).find({
        appends: ['roles'],
        sort: ['id'],
        transaction,
      });
      const rules = new Map<string, Rule>();
      const byTarget = new Map<string, Rule[]>();
      const parents = await this.loadParents(transaction);
      for (const row of rows) {
        const data = row.toJSON() as Record<string, unknown>;
        const reason = validateRule(data);
        if (reason) {
          this.onError(`better-acl: rule ${data.id} blocks ${data.collectionName} because it is invalid: ${reason}`);
        }
        const rule = toRule(data, reason);
        rules.set(rule.id, rule);
        for (const name of rule.roles) {
          const key = this.key(rule.dataSourceKey, name, rule.collectionName);
          byTarget.set(key, [...(byTarget.get(key) || []), rule]);
        }
      }
      this.rules = rules;
      this.byTarget = byTarget;
      this.parents = parents;
      this.failed = false;
    } catch (error) {
      // Falling back to the built-in grants could expose restricted data.
      this.failed = true;
      this.onError('better-acl: rules could not be loaded; access is denied for every role except root', error);
    }
  }

  /** Throws on invalid rows: ignoring a parent could drop its deny rules. */
  private async loadParents(transaction?: Transaction) {
    const parents: RoleParents = new Map();
    for (const row of (await this.db.getRepository(INHERITANCE_COLLECTION).find({ transaction })) as Model[]) {
      const reason = validateParents(parents, row.get('roleName'), row.get('parents'));
      if (reason) {
        throw new Error(`invalid inheritance: ${reason}`);
      }
      parents.set(row.get('roleName') as string, row.get('parents') as string[]);
    }
    return parents;
  }

  parentsOf(role: string) {
    return this.parents.get(role) || [];
  }

  /** The roles and every role that they inherit from. */
  expand(roles: string[]) {
    return expandRoles(this.parents, roles);
  }

  all() {
    return [...this.rules.values()];
  }

  get(ruleId: string) {
    return this.rules.get(ruleId);
  }

  rulesOf(dataSourceKey: string, roleName: string, collectionName: string): Rule[] {
    return this.byTarget.get(this.key(dataSourceKey, roleName, collectionName)) || [];
  }

  /** The rules for roles that have no other permissions on the collection. */
  defaultsOf(dataSourceKey: string, collectionName: string): Rule[] {
    return [...this.rules.values()].filter(
      (rule) => rule.isDefault && rule.dataSourceKey === dataSourceKey && rule.collectionName === collectionName,
    );
  }

  /** Every rule that can matter to the roles, including inherited and default rules. */
  rulesOfRoles(roles: string[]): Rule[] {
    const names = this.expand(roles);
    const found = new Set([...this.rules.values()].filter((rule) => rule.isDefault));
    for (const [key, rules] of this.byTarget) {
      if (names.includes(JSON.parse(key)[1])) {
        rules.forEach((rule) => found.add(rule));
      }
    }
    return [...found];
  }

  managedCollections(dataSourceKey: string, roles: string[]) {
    return [
      ...new Set(
        this.rulesOfRoles(roles)
          .filter((rule) => rule.dataSourceKey === dataSourceKey)
          .map((rule) => rule.collectionName),
      ),
    ];
  }
}
