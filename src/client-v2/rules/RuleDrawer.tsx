import { type Collection, useFlowEngine } from '@nocobase/flow-engine';
import {
  Alert,
  Button,
  Checkbox,
  Drawer,
  Form,
  Input,
  InputNumber,
  message as antdMessage,
  Radio,
  Select,
  Space,
  Switch,
} from 'antd';
import React, { useMemo, useRef, useState } from 'react';
import { useT } from '../locale';
import { ConditionEditor, type ConditionEditorRef } from './ConditionEditor';
import type { ConditionFilter } from './condition';
import { foreignKeysOf } from './fields';
import { SimilarRules } from './SimilarRules';
import { ACTION_LABELS, needsFields, type RoleOption, RULE_ACTIONS, type RuleRecord } from './types';

type FormValues = Omit<RuleRecord, 'id' | 'condition' | 'roles'> & { roles: string[]; wholeRecord: boolean };

interface RuleDrawerProps {
  /** Undefined adds a new rule. */
  rule?: RuleRecord;
  /** Roles to add to an existing rule that is reused. */
  addedRoles?: string[];
  /** Opens an existing rule instead of the new one. */
  onReuse: (rule: RuleRecord, roles: string[]) => void;
  roles: RoleOption[];
  onClose: () => void;
  onSaved: () => void;
}

const matches = (input: string, option?: { label?: unknown; value?: unknown }) =>
  `${option?.label} ${option?.value}`.toLowerCase().includes(input.toLowerCase());

export function toRuleValues(values: FormValues, condition: ConditionFilter | null) {
  const allow = values.effect === 'allow';
  const hasFields = allow ? needsFields(values.actions) : !values.wholeRecord;
  return {
    title: values.title.trim(),
    message: allow ? null : values.message?.trim() || null,
    enabled: values.enabled,
    dataSourceKey: values.dataSourceKey,
    collectionName: values.collectionName,
    effect: values.effect,
    // Drops actions that no longer exist.
    actions: RULE_ACTIONS.filter((action) => values.actions.includes(action)),
    condition,
    fields: hasFields ? values.fields ?? [] : null,
    maxPageSize: allow && values.actions.includes('list') ? values.maxPageSize ?? null : null,
    allowNewFields: allow && hasFields && values.dataSourceKey === 'main' && Boolean(values.allowNewFields),
    isDefault: Boolean(values.isDefault),
    overridesInherited: Boolean(values.overridesInherited),
    roles: values.roles ?? [],
  };
}

export function RuleDrawer({ rule, addedRoles, onReuse, roles, onClose, onSaved }: RuleDrawerProps) {
  const t = useT();
  const engine = useFlowEngine();
  const [form] = Form.useForm<FormValues>();
  const [messageApi, messageHolder] = antdMessage.useMessage();
  const [saving, setSaving] = useState(false);
  const [conditionError, setConditionError] = useState<string>();
  const conditionRef = useRef<ConditionEditorRef>(null);
  const { dataSourceManager } = engine.context;

  const initialValues = useMemo<Partial<FormValues>>(() => {
    if (!rule) {
      return { enabled: true, effect: 'allow', dataSourceKey: 'main', actions: ['get', 'list'], wholeRecord: true };
    }
    return {
      ...rule,
      fields: rule.fields ?? undefined,
      wholeRecord: !rule.fields,
      roles: [...new Set([...(rule.roles ?? []).map(({ name }) => name), ...(addedRoles ?? [])])],
    };
  }, [rule, addedRoles]);

  // The watched values are undefined on the first render only.
  const watched: Partial<FormValues> = Form.useWatch([], form) ?? initialValues;
  const { dataSourceKey, collectionName, effect, actions, wholeRecord } = watched;

  const collection = collectionName
    ? (dataSourceManager.getCollection(dataSourceKey, collectionName) as Collection | undefined)
    : undefined;
  const isSavedCollection = rule?.dataSourceKey === dataSourceKey && rule?.collectionName === collectionName;
  const allow = effect === 'allow';
  const showFields = allow ? needsFields(actions) : !wholeRecord;

  const foreignKeys = useMemo(() => (collection ? foreignKeysOf(collection) : new Set<string>()), [collection]);
  const fieldOptions = useMemo(
    () =>
      (collection?.getFields() ?? []).map(({ name, title }) => {
        const label = title && title !== name ? `${title} (${name})` : name;
        return { value: name, label: foreignKeys.has(name) ? `${label} – ${t('foreign key')}` : label };
      }),
    [collection, foreignKeys, t],
  );
  const hasOwnFields = fieldOptions.some(
    ({ value }) => !foreignKeys.has(value) && value !== collection?.filterTargetKey,
  );
  const required = [{ required: true, message: t('This field is required') }];

  const clearCollectionValues = () => {
    form.setFieldsValue({ fields: undefined });
    setConditionError(undefined);
  };

  const save = async () => {
    let values: FormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    let condition: ConditionFilter | null;
    try {
      // Without the collection there is no editor, so the saved condition is kept.
      condition = conditionRef.current ? conditionRef.current.getFilter() : rule?.condition ?? null;
    } catch {
      setConditionError(t('Complete or remove every condition'));
      return;
    }
    setConditionError(undefined);
    setSaving(true);
    try {
      const resource = engine.context.api.resource('betterAclRules');
      const data = toRuleValues(values, condition);
      await (rule ? resource.update({ filterByTk: rule.id, values: data }) : resource.create({ values: data }));
      onSaved();
    } catch {
      // The API client already shows the reason.
      messageApi.error(t('The rule was not saved'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open
      title={rule ? t('Edit rule') : t('Add rule')}
      width="min(720px, 100vw)"
      onClose={onClose}
      maskClosable={false}
      footer={
        <Space style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button onClick={onClose}>{t('Cancel')}</Button>
          <Button type="primary" loading={saving} onClick={save}>
            {t('Save')}
          </Button>
        </Space>
      }
    >
      {messageHolder}
      {addedRoles && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 24 }}
          message={t('You are reusing an existing rule. Your roles were added. Other changes affect all of its roles.')}
        />
      )}
      <Form form={form} layout="vertical" initialValues={initialValues}>
        <Form.Item name="title" label={t('Title')} rules={[{ ...required[0], whitespace: true }]}>
          <Input />
        </Form.Item>
        <Form.Item name="effect" label={t('Effect')} rules={required}>
          <Radio.Group
            optionType="button"
            options={[
              { value: 'allow', label: t('Allow') },
              { value: 'deny', label: t('Deny') },
            ]}
          />
        </Form.Item>
        <Alert
          type={allow ? 'warning' : 'info'}
          showIcon
          style={{ marginBottom: 24 }}
          message={
            allow
              ? t(
                  'Roles with an allow rule lose their built-in permissions on this collection. They can only do what their rules allow.',
                )
              : t('A deny rule always wins, also over allow rules of other roles.')
          }
        />
        <Form.Item name="roles" label={t('Roles')} style={{ marginBottom: 8 }}>
          <Select
            mode="multiple"
            filterOption={matches}
            options={roles.map(({ name, title }) => ({ value: name, label: title ? engine.translate(title) : name }))}
          />
        </Form.Item>
        <Form.Item name="isDefault" valuePropName="checked">
          <Checkbox>
            {t(
              'This is a collecction-based rule: default for roles without their own or inherited permissions on this collection',
            )}
          </Checkbox>
        </Form.Item>
        <Form.Item
          name="dataSourceKey"
          label={t('Data source')}
          rules={required}
          hidden={dataSourceManager.getDataSources().length < 2}
        >
          <Select
            options={dataSourceManager
              .getDataSources()
              .map(({ key, displayName }) => ({ value: key, label: displayName || key }))}
            onChange={() => {
              form.setFieldsValue({ collectionName: undefined });
              clearCollectionValues();
            }}
          />
        </Form.Item>
        <Form.Item name="collectionName" label={t('Collection')} rules={required}>
          <Select
            showSearch
            filterOption={matches}
            options={(dataSourceManager.getDataSource(dataSourceKey)?.getCollections() ?? []).map(
              ({ name, title }) => ({ value: name, label: title === name ? name : `${title} (${name})` }),
            )}
            onChange={clearCollectionValues}
          />
        </Form.Item>
        <Form.Item name="actions" label={t('Actions')} rules={required}>
          <Checkbox.Group options={RULE_ACTIONS.map((value) => ({ value, label: t(ACTION_LABELS[value]) }))} />
        </Form.Item>
        {!rule && dataSourceKey && collectionName && actions?.length > 0 && (
          <SimilarRules
            dataSourceKey={dataSourceKey}
            collectionName={collectionName}
            actions={actions}
            onReuse={(item) => onReuse(item, form.getFieldValue('roles') ?? [])}
          />
        )}
        <Form.Item
          name="overridesInherited"
          valuePropName="checked"
          extra={t('Otherwise the rule adds to them. Only replacing can lift an inherited deny rule.')}
        >
          <Checkbox>{t('Replace inherited permissions for these actions')}</Checkbox>
        </Form.Item>
        {!allow && (
          <Form.Item name="wholeRecord" label={t('Applies to')}>
            <Radio.Group
              options={[
                { value: true, label: t('The whole record') },
                { value: false, label: t('Selected fields') },
              ]}
            />
          </Form.Item>
        )}
        {showFields && (
          <>
            <Form.Item
              name="fields"
              label={t('Fields')}
              // A collection that only links records has nothing to select.
              rules={hasOwnFields ? required : undefined}
              extra={t('Prefer relation fields over their foreign keys.')}
              style={{ marginBottom: 8 }}
            >
              <Select mode="multiple" allowClear disabled={!collection} filterOption={matches} options={fieldOptions} />
            </Form.Item>
            <Button
              type="link"
              size="small"
              disabled={!collection}
              style={{ padding: 0, marginBottom: 16 }}
              onClick={() =>
                form.setFieldsValue({
                  fields: fieldOptions.map(({ value }) => value).filter((name) => !foreignKeys.has(name)),
                })
              }
            >
              {t('Select all except foreign keys')}
            </Button>
          </>
        )}
        {showFields && allow && dataSourceKey === 'main' && (
          <Form.Item name="allowNewFields" valuePropName="checked">
            <Checkbox>{t('Also allow fields that are added later')}</Checkbox>
          </Form.Item>
        )}
        <Form.Item
          label={t('Condition')}
          extra={t('Without a condition, the rule applies to all records.')}
          validateStatus={conditionError ? 'error' : undefined}
          help={conditionError}
        >
          {collection ? (
            <ConditionEditor
              key={`${dataSourceKey}.${collectionName}`}
              ref={conditionRef}
              collection={collection}
              roles={roles}
              initialValue={isSavedCollection ? rule?.condition : null}
            />
          ) : (
            t('Select a collection first')
          )}
        </Form.Item>
        {allow && actions?.includes('list') && (
          <Form.Item
            name="maxPageSize"
            label={t('Max records per request')}
            extra={t('Leave empty for no limit. A request for more records is rejected.')}
          >
            <InputNumber min={1} precision={0} />
          </Form.Item>
        )}
        {!allow && (
          <Form.Item name="message" label={t('Error message')} extra={t('Leave empty to show the title.')}>
            <Input.TextArea autoSize={{ minRows: 2 }} />
          </Form.Item>
        )}
        <Form.Item name="enabled" label={t('Enabled')} valuePropName="checked">
          <Switch />
        </Form.Item>
      </Form>
    </Drawer>
  );
}
