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
  roles?: RoleOption[];
}
