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
  Steps,
  Switch,
} from 'antd';
import React, { useMemo, useRef, useState } from 'react';
import { useT } from '../locale';
import { ConditionEditor, type ConditionEditorRef } from './ConditionEditor';
import type { ConditionFilter } from './condition';
import { foreignKeysOf } from './fields';
import { SimilarRules } from './SimilarRules';
import { ACTION_LABELS, needsFields, type RoleOption, RULE_ACTIONS, type RuleRecord } from './types';

type FormValues = Omit<RuleRecord, 'id' | 'condition' | 'roles'> & { roles: string[] };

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

/** The fields of each step. Every step stays mounted, so that no value is lost. */
const STEPS: { title: string; fields: (keyof FormValues)[] }[] = [
  { title: 'Roles and actions', fields: ['effect', 'roles', 'dataSourceKey', 'collectionName', 'actions'] },
  { title: 'Fields and records', fields: ['fields', 'maxPageSize'] },
  { title: 'Title and status', fields: ['title', 'message'] },
];
const RECORDS_STEP = 1;
const LAST_STEP = STEPS.length - 1;

const matches = (input: string, option?: { label?: unknown; value?: unknown }) =>
  `${option?.label} ${option?.value}`.toLowerCase().includes(input.toLowerCase());

export function toRuleValues(values: FormValues, condition: ConditionFilter | null) {
  const allow = values.effect === 'allow';
  // Without fields, a deny rule covers the whole record.
  const hasFields = needsFields(values.actions) && (allow || values.fields?.length > 0);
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
    // Saved instead of derived on the server: a rule that loses its last role must not start to apply to everyone.
    isDefault: !values.roles?.length,
    overridesInherited: Boolean(values.roles?.length && values.overridesInherited),
    roles: values.roles ?? [],
  };
}

export function RuleDrawer({ rule, addedRoles, onReuse, roles, onClose, onSaved }: RuleDrawerProps) {
  const t = useT();
  const engine = useFlowEngine();
  const [form] = Form.useForm<FormValues>();
  const [messageApi, messageHolder] = antdMessage.useMessage();
  const [saving, setSaving] = useState(false);
  const [step, setStep] = useState(0);
  const [conditionError, setConditionError] = useState<string>();
  const conditionRef = useRef<ConditionEditorRef>(null);
  const { dataSourceManager } = engine.context;

  const initialValues = useMemo<Partial<FormValues>>(() => {
    if (!rule) {
      return { enabled: true, effect: 'allow', dataSourceKey: 'main', actions: ['get', 'list'] };
    }
    return {
      ...rule,
      fields: rule.fields ?? undefined,
      roles: [...new Set([...(rule.roles ?? []).map(({ name }) => name), ...(addedRoles ?? [])])],
    };
  }, [rule, addedRoles]);

  // The watched values are undefined on the first render only.
  const watched: Partial<FormValues> = Form.useWatch([], form) ?? initialValues;
  const { dataSourceKey, collectionName, effect, actions, roles: roleNames } = watched;

  const collection = collectionName
    ? (dataSourceManager.getCollection(dataSourceKey, collectionName) as Collection | undefined)
    : undefined;
  const isSavedCollection = rule?.dataSourceKey === dataSourceKey && rule?.collectionName === collectionName;
  const allow = effect === 'allow';
  const showFields = needsFields(actions);
  const hasRoles = roleNames?.length > 0;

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

  /** Returns whether the steps before `end` are complete. Otherwise it shows the first one that is not. */
  const checkSteps = async (end: number) => {
    let invalid = -1;
    try {
      await form.validateFields(STEPS.slice(0, end).flatMap(({ fields }) => fields));
    } catch (error) {
      const names = (error as { errorFields: { name: (string | number)[] }[] }).errorFields.map(({ name }) => name[0]);
      invalid = STEPS.findIndex(({ fields }) => fields.some((name) => names.includes(name)));
    }
    if (end > RECORDS_STEP) {
      try {
        conditionRef.current?.getFilter();
        setConditionError(undefined);
      } catch {
        setConditionError(t('Complete or remove every condition'));
        invalid = invalid < 0 ? RECORDS_STEP : Math.min(invalid, RECORDS_STEP);
      }
    }
    if (invalid >= 0) {
      setStep(invalid);
    }
    return invalid < 0;
  };

  const goTo = async (target: number) => {
    if (target < step || (await checkSteps(target))) {
      setStep(target);
    }
  };

  const save = async () => {
    if (!(await checkSteps(STEPS.length))) {
      return;
    }
    const values: FormValues = form.getFieldsValue();
    // Without the collection there is no editor, so the saved condition is kept.
    const condition = conditionRef.current ? conditionRef.current.getFilter() : rule?.condition ?? null;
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

  let rolesHint: string | undefined;
  if (!hasRoles) {
    rolesHint = t(
      'Without roles, this is a rule of the collection. It applies to every role that has no own or inherited permissions on it.',
    );
  } else if (rule?.isDefault) {
    rolesHint = t('The rule will only apply to these roles, no longer to every role without own permissions.');
  }
  let fieldsHint = t('Prefer relation fields over their foreign keys.');
  if (!allow) {
    fieldsHint = actions?.includes('destroy')
      ? t('Leave empty to deny the whole record. Deleting is only denied when this is empty.')
      : t('Leave empty to deny the whole record.');
  }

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
          {step > 0 && <Button onClick={() => goTo(step - 1)}>{t('Back')}</Button>}
          {step < LAST_STEP && (
            <Button type={rule ? 'default' : 'primary'} onClick={() => goTo(step + 1)}>
              {t('Next')}
            </Button>
          )}
          {(rule || step === LAST_STEP) && (
            <Button type="primary" loading={saving} onClick={save}>
              {t('Save')}
            </Button>
          )}
        </Space>
      }
    >
      {messageHolder}
      {addedRoles && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 24 }}
          message={
            addedRoles.length
              ? t('You are reusing an existing rule. Your roles were added. Other changes affect all of its roles.')
              : t('You are reusing an existing rule. Add your roles to it. Other changes affect all of its roles.')
          }
        />
      )}
      <Steps
        size="small"
        current={step}
        onChange={goTo}
        items={STEPS.map(({ title }) => ({ title: t(title) }))}
        style={{ marginBottom: 24 }}
      />
      <Form form={form} layout="vertical" initialValues={initialValues}>
        <div hidden={step !== 0}>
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
          <Form.Item name="roles" label={t('Roles')} extra={rolesHint}>
            <Select
              mode="multiple"
              filterOption={matches}
              options={roles.map(({ name, title }) => ({ value: name, label: title ? engine.translate(title) : name }))}
            />
          </Form.Item>
          {hasRoles && (
            <Form.Item
              name="overridesInherited"
              valuePropName="checked"
              extra={t('Otherwise the rule adds to them. Only replacing can lift an inherited deny rule.')}
            >
              <Checkbox>{t('Replace inherited permissions for these actions')}</Checkbox>
            </Form.Item>
          )}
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
        </div>
        <div hidden={step !== 1}>
          {showFields && (
            <>
              <Form.Item
                name="fields"
                label={t('Fields')}
                // A collection that only links records has nothing to select.
                rules={allow && hasOwnFields ? required : undefined}
                extra={fieldsHint}
                style={{ marginBottom: 8 }}
              >
                <Select
                  mode="multiple"
                  allowClear
                  disabled={!collection}
                  filterOption={matches}
                  options={fieldOptions}
                />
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
              extra={t('Leave empty for no limit. A request for more records gets this number.')}
            >
              <InputNumber min={1} precision={0} />
            </Form.Item>
          )}
        </div>
        <div hidden={step !== 2}>
          <Form.Item name="title" label={t('Title')} rules={[{ ...required[0], whitespace: true }]}>
            <Input />
          </Form.Item>
          {!allow && (
            <Form.Item name="message" label={t('Error message')} extra={t('Leave empty to show the title.')}>
              <Input.TextArea autoSize={{ minRows: 2 }} />
            </Form.Item>
          )}
          <Form.Item name="enabled" label={t('Enabled')} valuePropName="checked">
            <Switch />
          </Form.Item>
        </div>
      </Form>
    </Drawer>
  );
}
