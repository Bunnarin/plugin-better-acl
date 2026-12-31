import { useFlowEngine } from '@nocobase/flow-engine';
import { useRequest } from 'ahooks';
import {
  Descriptions,
  Drawer,
  Empty,
  Flex,
  Input,
  message as antdMessage,
  Select,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import React, { useCallback, useState } from 'react';
import { useT } from '../locale';
import { DuplicateRole } from './DuplicateRole';
import { descendantsOf } from './inheritance';
import { RoleTree } from './RoleTree';
import {
  ACTION_LABELS,
  type EffectiveAction,
  type EffectivePermissions,
  type RoleInheritance,
  type RoleOption,
} from './types';

interface EffectiveDrawerProps {
  roles: RoleOption[];
  onClose: () => void;
  onInheritanceChange: () => void;
  onRolesChange: () => Promise<unknown>;
}

const NO_ROWS: RoleInheritance[] = [];

/** Shows what a role may do in the end, and edits from which roles it inherits. */
export function EffectiveDrawer({ roles, onClose, onInheritanceChange, onRolesChange }: EffectiveDrawerProps) {
  const t = useT();
  const engine = useFlowEngine();
  const { api, dataSourceManager } = engine.context;
  const [roleName, setRoleName] = useState<string>();
  const [search, setSearch] = useState('');
  const [messageApi, messageHolder] = antdMessage.useMessage();
  const [saving, setSaving] = useState(false);
  const inheritanceResource = api.resource('betterAclInheritance');
  const inheritance = useRequest(async () => {
    const response = await inheritanceResource.list({ paginate: false });
    return response.data.data as RoleInheritance[];
  });
  const parentRows = inheritance.data ?? NO_ROWS;
  const { data, loading, refresh } = useRequest(
    async () => {
      const response = await api.resource('betterAclEffective').get({ filterByTk: roleName });
      return response.data.data as EffectivePermissions;
    },
    { ready: Boolean(roleName), refreshDeps: [roleName] },
  );
  const result = data?.role === roleName ? data : undefined;
  const title = useCallback(
    (name: string) => {
      const role = roles.find((item) => item.name === name);
      return role?.title ? engine.translate(role.title) : name;
    },
    [engine, roles],
  );
  // The role itself and its heirs cannot be chosen, because that would close a circle.
  const circular = descendantsOf(roleName ?? '', parentRows);
  const heirs = [...circular].filter((name) => name !== roleName);

  const saveParents = async (parents: string[]) => {
    setSaving(true);
    try {
      await (parentRows.some((row) => row.roleName === roleName)
        ? inheritanceResource.update({ filterByTk: roleName, values: { parents } })
        : inheritanceResource.create({ values: { roleName, parents } }));
      onInheritanceChange();
    } catch {
      // The API client already shows the reason.
      messageApi.error(t('The inheritance was not saved'));
    }
    // `finally` alone would let the error of a failed request go unhandled.
    await inheritance.refreshAsync().catch(() => undefined);
    setSaving(false);
    refresh();
  };
  const description = roles.find(({ name }) => name === roleName)?.description ?? '';
  const saveDescription = async (value: string) => {
    const text = value.trim();
    if (text === description) {
      return;
    }
    try {
      await api.resource('roles').update({ filterByTk: roleName, values: { description: text || null } });
      await onRolesChange();
    } catch {
      // The API client already shows the reason.
      messageApi.error(t('The description was not saved'));
    }
  };
  const showCopy = async (name: string) => {
    await Promise.all([onRolesChange(), inheritance.refreshAsync()]);
    setRoleName(name);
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

  const empty = (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={t('Select a role to see its permissions and to change from which roles it inherits.')}
    />
  );
  const renderRole = () => (
    <>
      <Flex justify="space-between" align="center" style={{ marginBottom: 8 }}>
        <Typography.Title level={5} style={{ margin: 0 }}>
          {title(roleName)}
        </Typography.Title>
        <DuplicateRole roleName={roleName} title={title(roleName)} onDuplicated={showCopy} />
      </Flex>
      <Descriptions
        column={1}
        size="small"
        style={{ marginBottom: 16 }}
        items={[
          {
            key: 'description',
            label: t('Description'),
            children: (
              <Typography.Text
                // Editing ends when another role is selected.
                key={roleName}
                type={description ? undefined : 'secondary'}
                style={{ width: '100%' }}
                editable={{
                  text: description,
                  tooltip: t('Edit description'),
                  // The column holds 255 characters.
                  maxLength: 255,
                  onChange: saveDescription,
                }}
              >
                {description || t('None')}
              </Typography.Text>
            ),
          },
          {
            key: 'parents',
            label: t('Inherits from'),
            children: (
              <Select
                mode="multiple"
                aria-label={t('Inherits from')}
                placeholder={t('None')}
                style={{ width: '100%' }}
                optionFilterProp="label"
                loading={saving}
                // One change at a time, so that circles are checked against what is saved.
                disabled={!inheritance.data || saving}
                value={parentRows.find((row) => row.roleName === roleName)?.parents ?? []}
                options={roles
                  .filter(({ name }) => name !== roleName)
                  .map(({ name }) => ({ value: name, label: title(name), disabled: circular.has(name) }))}
                onChange={saveParents}
              />
            ),
          },
          ...(heirs.length ? [{ key: 'heirs', label: t('Inherited by'), children: heirs.map(title).join(', ') }] : []),
          { key: 'snippets', label: t('Plugin permissions'), children: result?.snippets.join(', ') || t('None') },
        ]}
      />
      <Typography.Paragraph type="secondary">
        {t(
          'A role also gets the rules, built-in permissions, menus and plugin permissions of the roles it inherits from. Changes are saved immediately.',
        )}
      </Typography.Paragraph>
      <Input.Search
        allowClear
        aria-label={t('Search collections')}
        placeholder={t('Search collections')}
        style={{ marginBottom: 16 }}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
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
    </>
  );

  return (
    <Drawer open title={t('Effective permissions')} width="min(960px, 100vw)" onClose={onClose}>
      {messageHolder}
      <Flex wrap gap="large">
        <div style={{ flex: '1 1 220px' }}>
          <Typography.Paragraph type="secondary">
            {t('Inherited roles are at the top, with the roles that inherit from them below.')}
          </Typography.Paragraph>
          <RoleTree roles={roles} rows={parentRows} title={title} selected={roleName} onSelect={setRoleName} />
        </div>
        <div style={{ flex: '3 1 480px', minWidth: 0 }}>{roleName ? renderRole() : empty}</div>
      </Flex>
    </Drawer>
  );
}
