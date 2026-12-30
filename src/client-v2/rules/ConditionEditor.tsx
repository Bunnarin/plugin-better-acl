import {
  FilterGroup,
  type FilterOption,
  useFilterOptions,
  VariableFilterItem,
  type VariableFilterItemValue,
} from '@nocobase/client-v2';
import {
  type Collection,
  type Converters,
  createCollectionContextMeta,
  type FlowEngine,
  FlowModel,
  FlowModelProvider,
  type MetaTreeNode,
  observable,
  observer,
  type PropertyMeta,
  type PropertyMetaOrFactory,
  randomId,
  useFlowEngine,
} from '@nocobase/flow-engine';
import { Input, Select, Typography } from 'antd';
import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import { type Translate, useT } from '../locale';
import {
  type ConditionFilter,
  type ConditionGroup,
  type ConditionItem,
  filterToGroup,
  groupToFilter,
  parseJsonCondition,
  pathToVariable,
  variableToPath,
} from './condition';
import type { RoleOption } from './types';

export interface ConditionEditorRef {
  /** Throws when a condition is unfinished or invalid. */
  getFilter: () => ConditionFilter | null;
}

interface ConditionEditorProps {
  collection: Collection;
  roles: RoleOption[];
  initialValue?: ConditionFilter | null;
}

const variableConverters: Pick<Converters, 'resolvePathFromValue' | 'resolveValueFromPath'> = {
  resolvePathFromValue: (value) => variableToPath(value)?.split('.'),
  resolveValueFromPath: (node) => pathToVariable(node.paths.join('.')),
};

const listOf = (mode: 'multiple' | 'tags') => ({ 'x-component': 'Select', 'x-component-props': { mode } });

const ROLE_OPERATORS = [
  { value: '$eq', label: 'is' },
  { value: '$ne', label: 'is not' },
  { value: '$in', label: 'is any of', schema: listOf('multiple') },
  { value: '$notIn', label: 'is none of', schema: listOf('multiple') },
];
const TEXT_OPERATORS = [
  { value: '$eq', label: 'is' },
  { value: '$ne', label: 'is not' },
  { value: '$includes', label: 'contains' },
  { value: '$notIncludes', label: 'does not contain' },
  { value: '$in', label: 'is any of', schema: listOf('tags') },
  { value: '$notIn', label: 'is none of', schema: listOf('tags') },
  { value: '$empty', label: 'is empty', noValue: true },
  { value: '$notEmpty', label: 'is not empty', noValue: true },
];

/** Whether a path such as `record.roles.name` can lead to several related records. */
function hasManyRecords(roots: Record<string, Collection | undefined>, path: string) {
  const [root, ...names] = (path || '').split('.');
  let collection = roots[root];
  for (const name of names) {
    const field = collection?.getField(name);
    if (field && ['hasMany', 'belongsToMany'].includes(field.type)) {
      return true;
    }
    collection = field?.targetCollection;
  }
  return false;
}

function hasOperator(roots: Record<string, FilterOption[]>, { path, operator }: ConditionItem) {
  const [root, first, ...rest] = path.split('.');
  if (root === 'role' || root === '$env') {
    return (root === 'role' ? ROLE_OPERATORS : TEXT_OPERATORS).some(({ value }) => value === operator);
  }
  let option = roots[root]?.find(({ name }) => name === first);
  for (const key of rest) {
    option = option?.children?.find(({ name }) => name === key);
  }
  return Boolean(option?.operators?.some(({ value }) => value === operator));
}

/** Everything a condition can test: the record and the variables that the server knows. */
function conditionTree(engine: FlowEngine, collection: Collection, roles: RoleOption[], t: Translate): PropertyMeta {
  const { context } = engine;
  const env = context.getPropertyOptions('$env')?.meta as PropertyMeta | undefined;
  const properties: Record<string, PropertyMetaOrFactory> = {
    record: Object.assign(createCollectionContextMeta(collection, t('Current record')), { sort: 4 }),
    user: Object.assign(
      createCollectionContextMeta(() => context.dataSourceManager.getCollection('main', 'users'), t('Current user')),
      { sort: 3 },
    ),
    role: {
      type: 'string',
      title: t('Current role'),
      sort: 2,
      uiSchema: {
        type: 'string',
        'x-component': 'Select',
        enum: roles.map(({ name, title }) => ({ value: name, label: title ? engine.translate(title) : name })),
        'x-filter-operators': ROLE_OPERATORS,
      },
    },
  };
  if (env) {
    properties.$env = {
      type: 'object',
      title: env.title,
      sort: 1,
      properties: async () => {
        const variables = typeof env.properties === 'function' ? await env.properties() : env.properties ?? {};
        return Object.fromEntries(
          Object.entries(variables).map(([name, meta]) => [
            name,
            { ...meta, uiSchema: { type: 'string', 'x-component': 'Input', 'x-filter-operators': TEXT_OPERATORS } },
          ]),
        );
      },
    };
  }
  return { type: 'object', title: '', properties: properties as Record<string, PropertyMeta> };
}

interface VisualEditorProps {
  collection: Collection;
  users?: Collection;
  roles: RoleOption[];
  group: ConditionGroup;
}

function VisualEditor({ collection, users, roles, group }: VisualEditorProps) {
  const t = useT();
  const engine = useFlowEngine();
  const [model, setModel] = useState<FlowModel>();

  useEffect(() => {
    const next = engine.createModel<FlowModel>({ uid: randomId('betterAclCondition_'), use: FlowModel });
    // The condition row lists the children of `collection` on its left side.
    next.context.defineProperty('collection', {
      value: collection,
      meta: conditionTree(engine, collection, roles, t),
    });
    setModel(next);
    return () => {
      next.remove();
    };
  }, [engine, collection, roles, t]);

  // A new component type on each render would remount the inputs and lose the focus.
  const FilterItem = useMemo(() => {
    if (!model) {
      return undefined;
    }
    const variables = async () => {
      const tree: MetaTreeNode[] = await model.context.getPropertyMetaTree();
      return tree
        .filter(({ name }) => ['user', 'role', '$env'].includes(name))
        .map((node) => (node.name === 'role' ? node : { ...node, selectable: false }));
    };
    return observer(function RuleConditionItem({
      value,
    }: {
      value: VariableFilterItemValue & Pick<ConditionItem, 'every'>;
    }) {
      const hasMany = hasManyRecords({ record: collection, user: users }, value.path);
      useEffect(() => {
        if (!hasMany && value.every) {
          value.every = false;
        }
      }, [hasMany, value]);
      return (
        <FlowModelProvider model={model}>
          <div style={{ display: 'flex', gap: 8 }}>
            {hasMany && (
              <Select
                aria-label={t('Related records that must match')}
                style={{ flex: '0 0 72px' }}
                popupMatchSelectWidth={false}
                value={value.every ? 'every' : 'any'}
                options={[
                  { value: 'any', label: t('Any') },
                  { value: 'every', label: t('All') },
                ]}
                onChange={(match) => {
                  value.every = match === 'every';
                }}
              />
            )}
            <div style={{ flex: 1, minWidth: 0 }}>
              <VariableFilterItem
                value={value}
                model={model}
                rightAsVariable
                rightMetaTree={variables}
                rightVariableConverters={variableConverters}
              />
            </div>
          </div>
        </FlowModelProvider>
      );
    });
  }, [model, collection, users, t]);

  return FilterItem ? <FilterGroup value={group} FilterItem={FilterItem} /> : null;
}

/** Edits the initial value it was mounted with. Give it a new key to edit another rule or collection. */
export const ConditionEditor = forwardRef<ConditionEditorRef, ConditionEditorProps>(
  ({ collection, roles, initialValue }, ref) => {
    const t = useT();
    const engine = useFlowEngine();
    const users = engine.context.dataSourceManager.getCollection('main', 'users') as Collection | undefined;
    const options = useFilterOptions(collection);
    const userOptions = useFilterOptions(users);
    const [group] = useState<ConditionGroup | null>(() => {
      const roots = { record: options, user: userOptions };
      const parsed = filterToGroup(
        initialValue,
        (item) =>
          hasOperator(roots, item) && (!item.every || hasManyRecords({ record: collection, user: users }, item.path)),
      );
      return parsed && observable(parsed);
    });
    const [json, setJson] = useState(() => JSON.stringify(initialValue ?? {}, null, 2));

    useImperativeHandle(ref, () => ({ getFilter: () => (group ? groupToFilter(group) : parseJsonCondition(json)) }), [
      group,
      json,
    ]);

    if (group) {
      return <VisualEditor collection={collection} users={users} roles={roles} group={group} />;
    }
    return (
      <>
        <Typography.Paragraph type="secondary">
          {t('This condition cannot be shown in the visual editor, so it is edited as JSON.')}
        </Typography.Paragraph>
        <Input.TextArea
          aria-label={t('Condition')}
          autoSize={{ minRows: 4, maxRows: 16 }}
          value={json}
          onChange={(event) => setJson(event.target.value)}
        />
      </>
    );
  },
);

ConditionEditor.displayName = 'ConditionEditor';
