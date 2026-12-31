import type { ConditionFilter } from './condition';

export const RULE_ACTIONS = ['get', 'list', 'create', 'update', 'destroy', 'export'] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];

/** Actions for which an allow rule must list the permitted fields. */
const FIELD_ACTIONS: RuleAction[] = ['get', 'list', 'create', 'update', 'export'];
export const needsFields = (actions: RuleAction[] = []) => actions.some((action) => FIELD_ACTIONS.includes(action));

export const ACTION_LABELS: Record<RuleAction, string> = {
  get: 'View one record',
  list: 'List records',
  create: 'Create',
  update: 'Edit',
  destroy: 'Delete',
  export: 'Export',
};

export interface RoleOption {
  name: string;
  title?: string;
  description?: string | null;
}

/** The roles that a role inherits from. */
export interface RoleInheritance {
  roleName: string;
  parents: string[];
}

export interface EffectiveAction {
  action: RuleAction;
  allowed: boolean;
  /** Null means every field. */
  fields: string[] | null;
  conditional: boolean;
  /** `rule` is the title of a rule, or null for a built-in permission. */
  sources: { role: string; rule: string | null; isDefault: boolean }[];
  /** Titles of deny rules. */
  denies: string[];
}

export interface EffectivePermissions {
  role: string;
  inherited: string[];
  snippets: string[];
  collections: { dataSourceKey: string; name: string; actions: EffectiveAction[] }[];
}

/** A possible mistake that the server found in the saved rules. */
export interface PolicyIssue {
  type: string;
  severity: 'error' | 'warning' | 'info';
  dataSourceKey: string;
  collectionName: string;
  /** The first one is the rule to look at. */
  rules: { id: string; title: string }[];
  roles: string[];
  actions: RuleAction[];
  fields: string[];
  detail: string;
}

export interface RuleRecord {
  id: string | number;
  title: string;
  message?: string | null;
  enabled: boolean;
  dataSourceKey: string;
  collectionName: string;
  effect: 'allow' | 'deny';
  actions: RuleAction[];
  condition?: ConditionFilter | null;
  fields?: string[] | null;
  maxPageSize?: number | null;
  allowNewFields?: boolean;
  /** Applies to every role without its own or inherited permissions on the collection. */
  isDefault?: boolean;
  /** For its actions, the roles of the rule do not inherit anything on the collection. */
  overridesInherited?: boolean;
  roles?: RoleOption[];
}
