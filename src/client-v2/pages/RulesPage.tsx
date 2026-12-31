import { PlusOutlined } from '@ant-design/icons';
import { useFlowEngine } from '@nocobase/flow-engine';
import { useRequest } from 'ahooks';
import { App, Button, Card, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import React, { useState } from 'react';
import { useT } from '../locale';
import { EffectiveDrawer } from '../rules/EffectiveDrawer';
import { PolicyIssues } from '../rules/PolicyIssues';
import { RuleDrawer } from '../rules/RuleDrawer';
import { ACTION_LABELS, type PolicyIssue, type RoleOption, type RuleRecord } from '../rules/types';

const PAGE_SIZE = 20;
const NO_ROLES: RoleOption[] = [];

export default function RulesPage() {
  const t = useT();
  const engine = useFlowEngine();
  const { modal } = App.useApp();
  const { api, dataSourceManager } = engine.context;
  const [page, setPage] = useState(1);
  const [roleName, setRoleName] = useState<string>();
  const [editing, setEditing] = useState<{ rule?: RuleRecord; addedRoles?: string[] } | null>(null);

  const [showEffective, setShowEffective] = useState(false);

  const rules = useRequest(
    async () => {
      const response = await api.resource('betterAclRules').list({
        page,
        pageSize: PAGE_SIZE,
        sort: ['dataSourceKey', 'collectionName', 'id'],
        appends: ['roles'],
        ...(roleName ? { filter: { id: { $in: await ruleIdsOf(roleName) } } } : {}),
      });
      return { rows: response.data.data as RuleRecord[], total: response.data.meta?.count as number };
    },
    { refreshDeps: [page, roleName] },
  );
  const checks = useRequest(async () => {
    const response = await api.resource('betterAclEffective').check();
    return response.data.data as PolicyIssue[];
  });
  const refresh = () => {
    rules.refresh();
    checks.refresh();
  };
  const roles = useRequest(async () => {
    const response = await api
      .resource('roles')
      .list({ paginate: false, fields: ['name', 'title', 'description'], sort: ['title'] });
    // Rules never restrict root.
    return (response.data.data as RoleOption[]).filter(({ name }) => name !== 'root');
  });
  const roleTitle = ({ name, title }: RoleOption) => (title ? engine.translate(title) : name);

  /** A filter on the relation itself would hide the other roles of each rule. */
  async function ruleIdsOf(name: string) {
    const response = await api
      .resource('betterAclRules')
      .list({ paginate: false, fields: ['id'], filter: { roles: { name } } });
    return (response.data.data as RuleRecord[]).map(({ id }) => id);
  }

  const editRule = async (id: string) => {
    const response = await api.resource('betterAclRules').get({ filterByTk: id, appends: ['roles'] });
    setEditing({ rule: response.data.data as RuleRecord });
  };

  const toggle = async (rule: RuleRecord, enabled: boolean) => {
    await api.resource('betterAclRules').update({ filterByTk: rule.id, values: { enabled } });
    refresh();
  };

  const remove = (rule: RuleRecord) => {
    modal.confirm({
      title: t('Delete rule "{{title}}"?', { title: rule.title, interpolation: { escapeValue: false } }),
      content:
        rule.effect === 'allow'
          ? t(
              'Roles without another allow rule on this collection get their built-in permissions back, which may be wider.',
            )
          : t('Its roles may gain access that this rule blocks.'),
      okText: t('Delete'),
      okButtonProps: { danger: true },
      cancelText: t('Cancel'),
      onOk: async () => {
        await api.resource('betterAclRules').destroy({ filterByTk: rule.id });
        if (page > 1 && rules.data?.rows.length === 1) {
          setPage(page - 1);
          checks.refresh();
        } else {
          refresh();
        }
      },
    });
  };

  const columns: ColumnsType<RuleRecord> = [
    { title: t('Title'), dataIndex: 'title' },
    {
      title: t('Effect'),
      dataIndex: 'effect',
      render: (effect: RuleRecord['effect']) =>
        effect === 'allow' ? <Tag color="green">{t('Allow')}</Tag> : <Tag color="red">{t('Deny')}</Tag>,
    },
    {
      title: t('Collection'),
      dataIndex: 'collectionName',
      render: (name: string, { dataSourceKey }) => {
        const title = dataSourceManager.getCollection(dataSourceKey, name)?.title ?? name;
        return dataSourceKey === 'main' ? title : `${dataSourceKey} / ${title}`;
      },
    },
    {
      title: t('Actions'),
      dataIndex: 'actions',
      render: (actions: RuleRecord['actions']) =>
        (actions ?? []).map((action) => <Tag key={action}>{t(ACTION_LABELS[action] ?? action)}</Tag>),
    },
    {
      title: t('Records'),
      dataIndex: 'condition',
      render: (condition: RuleRecord['condition']) =>
        condition && Object.keys(condition).length ? t('With condition') : t('All records'),
    },
    {
      title: t('Roles'),
      dataIndex: 'roles',
      render: (items: RoleOption[] = [], { isDefault }) =>
        items.length || isDefault ? (
          <>
            {isDefault && <Tag color="blue">{t('Default')}</Tag>}
            {items.map((role) => (
              <Tag key={role.name}>{roleTitle(role)}</Tag>
            ))}
          </>
        ) : (
          <Typography.Text type="secondary">{t('None')}</Typography.Text>
        ),
    },
    {
      title: t('Enabled'),
      dataIndex: 'enabled',
      render: (enabled: boolean, rule) => (
        <Switch
          size="small"
          checked={enabled}
          aria-label={`${t('Enabled')}: ${rule.title}`}
          onChange={(checked) => toggle(rule, checked)}
        />
      ),
    },
    {
      key: 'operations',
      render: (_, rule) => (
        <Space>
          <Button
            type="link"
            size="small"
            aria-label={`${t('Edit')}: ${rule.title}`}
            onClick={() => setEditing({ rule })}
          >
            {t('Edit')}
          </Button>
          <Button
            type="link"
            size="small"
            danger
            aria-label={`${t('Delete')}: ${rule.title}`}
            onClick={() => remove(rule)}
          >
            {t('Delete')}
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <Card bordered={false}>
      <Typography.Paragraph type="secondary">
        {t(
          'Rules add to "Roles & Permissions". Roles without an allow rule on a collection keep their built-in permissions there, minus their deny rules.',
        )}
      </Typography.Paragraph>
      <PolicyIssues
        // Opens or closes by itself when the first result arrives.
        key={checks.data ? 'checked' : 'waiting'}
        issues={checks.data}
        failed={Boolean(checks.error)}
        loading={checks.loading}
        roleTitle={(name) => roleTitle(roles.data?.find((role) => role.name === name) ?? { name })}
        onCheck={checks.refresh}
        onEdit={editRule}
      />
      <Space style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 16 }} wrap>
        <Select
          allowClear
          showSearch
          optionFilterProp="label"
          aria-label={t('Filter by role')}
          placeholder={t('Filter by role')}
          style={{ minWidth: 200 }}
          value={roleName}
          options={(roles.data ?? []).map((role) => ({ value: role.name, label: roleTitle(role) }))}
          onChange={(name) => {
            setPage(1);
            setRoleName(name);
          }}
        />
        <Space>
          <Button onClick={() => setShowEffective(true)}>{t('Effective permissions')}</Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing({})}>
            {t('Add rule')}
          </Button>
        </Space>
      </Space>
      <Table<RuleRecord>
        rowKey="id"
        loading={rules.loading}
        columns={columns}
        dataSource={rules.data?.rows}
        scroll={{ x: 'max-content' }}
        pagination={{
          current: page,
          pageSize: PAGE_SIZE,
          total: rules.data?.total,
          showSizeChanger: false,
          onChange: setPage,
        }}
      />
      {showEffective && (
        <EffectiveDrawer
          roles={roles.data ?? NO_ROLES}
          onClose={() => setShowEffective(false)}
          onInheritanceChange={checks.refresh}
          onRolesChange={() => {
            refresh();
            return roles.refreshAsync();
          }}
        />
      )}
      {editing && (
        <RuleDrawer
          // The form keeps the values it was opened with.
          key={editing.rule?.id ?? 'new'}
          rule={editing.rule}
          addedRoles={editing.addedRoles}
          onReuse={(rule, addedRoles) => setEditing({ rule, addedRoles })}
          roles={roles.data ?? NO_ROLES}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
    </Card>
  );
}
