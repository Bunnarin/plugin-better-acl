import { useFlowEngine } from '@nocobase/flow-engine';
import { useRequest } from 'ahooks';
import { Descriptions, Drawer, Input, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import React, { useState } from 'react';
import { useT } from '../locale';
import { ACTION_LABELS, type EffectiveAction, type EffectivePermissions, type RoleOption } from './types';

interface EffectiveDrawerProps {
  roles: RoleOption[];
  onClose: () => void;
}

/** Shows what a role may do in the end, with inheritance, defaults and deny rules applied. */
export function EffectiveDrawer({ roles, onClose }: EffectiveDrawerProps) {
  const t = useT();
  const engine = useFlowEngine();
  const { api, dataSourceManager } = engine.context;
  const [roleName, setRoleName] = useState<string>();
  const [search, setSearch] = useState('');
  const { data, loading } = useRequest(
    async () => {
      const response = await api.resource('betterAclEffective').get({ filterByTk: roleName });
      return response.data.data as EffectivePermissions;
    },
    { ready: Boolean(roleName), refreshDeps: [roleName] },
  );
  const result = data?.role === roleName ? data : undefined;
  const title = (name: string) => {
    const role = roles.find((item) => item.name === name);
    return role?.title ? engine.translate(role.title) : name;
  };
  const collectionTitle = (dataSourceKey: string, name: string) =>
    dataSourceManager.getCollection(dataSourceKey, name)?.title ?? name;

  const details = ({ allowed, fields, conditional, sources, denies }: EffectiveAction) => (
    <>
      {allowed && (
        <div>
          {t('Fields')}: {fields ? fields.join(', ') || t('None') : t('All')}
        </div>
      )}
      {allowed && <div>{conditional ? t('With condition') : t('All records')}</div>}
      {sources.map(({ role, rule, isDefault }) => (
        <div key={`${role}.${rule}`}>
          {isDefault ? t('Default') : title(role)}: {rule ?? t('Built-in permission')}
        </div>
      ))}
      {denies.length > 0 && (
        <div>
          {t('Deny')}: {denies.join(', ')}
        </div>
      )}
    </>
  );

  const rows = (result?.collections ?? []).filter(({ dataSourceKey, name }) =>
    `${name} ${collectionTitle(dataSourceKey, name)}`.toLowerCase().includes(search.toLowerCase()),
  );

  return (
    <Drawer open title={t('Effective permissions')} width="min(960px, 100vw)" onClose={onClose}>
      <Space wrap style={{ marginBottom: 16 }}>
        <Select
          showSearch
          optionFilterProp="label"
          aria-label={t('Role')}
          placeholder={t('Role')}
          style={{ minWidth: 240 }}
          value={roleName}
          options={roles.map(({ name }) => ({ value: name, label: title(name) }))}
          onChange={setRoleName}
        />
        <Input.Search
          allowClear
          aria-label={t('Search collections')}
          placeholder={t('Search collections')}
          onChange={(event) => setSearch(event.target.value)}
        />
      </Space>
      {result && (
        <Descriptions
          column={1}
          size="small"
          items={[
            {
              key: 'inherited',
              label: t('Inherits from'),
              children: result.inherited.map(title).join(', ') || t('None'),
            },
            { key: 'snippets', label: t('Plugin permissions'), children: result.snippets.join(', ') || t('None') },
          ]}
        />
      )}
      <Table
        size="small"
        loading={loading}
        rowKey={({ dataSourceKey, name }) => `${dataSourceKey}.${name}`}
        dataSource={rows}
        columns={[
          {
            title: t('Collection'),
            key: 'collection',
            render: (_, { dataSourceKey, name }) => {
              const label = collectionTitle(dataSourceKey, name);
              return dataSourceKey === 'main' ? label : `${dataSourceKey} / ${label}`;
            },
          },
          {
            title: t('Actions'),
            key: 'actions',
            render: (_, { actions }) =>
              actions.map((item) => (
                <Tooltip key={item.action} title={details(item)} trigger={['hover', 'focus']}>
                  <Tag tabIndex={0} color={item.allowed ? (item.conditional ? 'gold' : 'green') : 'red'}>
                    {t(ACTION_LABELS[item.action])}
                  </Tag>
                </Tooltip>
              )),
          },
        ]}
      />
      <Typography.Text type="secondary">
        {t('Green: all records. Yellow: some records. Red: denied. Point at an action to see where it comes from.')}
      </Typography.Text>
    </Drawer>
  );
}
