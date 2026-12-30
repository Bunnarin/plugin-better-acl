import { useFlowEngine } from '@nocobase/flow-engine';
import { useRequest } from 'ahooks';
import { Drawer, message as antdMessage, Select, Table, Typography } from 'antd';
import React, { useState } from 'react';
import { useT } from '../locale';
import { descendantsOf } from './inheritance';
import type { RoleInheritance, RoleOption } from './types';

interface InheritanceDrawerProps {
  roles: RoleOption[];
  onClose: () => void;
}

/** Chooses from which roles each role inherits. Every change is saved immediately. */
export function InheritanceDrawer({ roles, onClose }: InheritanceDrawerProps) {
  const t = useT();
  const engine = useFlowEngine();
  const [messageApi, messageHolder] = antdMessage.useMessage();
  const [saving, setSaving] = useState<string>();
  const resource = engine.context.api.resource('betterAclInheritance');
  const inheritance = useRequest(async () => {
    const response = await resource.list({ paginate: false });
    return response.data.data as RoleInheritance[];
  });
  const rows = inheritance.data ?? [];
  const title = (role: RoleOption) => (role.title ? engine.translate(role.title) : role.name);

  const save = async (roleName: string, parents: string[]) => {
    setSaving(roleName);
    try {
      await (rows.some((row) => row.roleName === roleName)
        ? resource.update({ filterByTk: roleName, values: { parents } })
        : resource.create({ values: { roleName, parents } }));
    } catch {
      // The API client already shows the reason.
      messageApi.error(t('The inheritance was not saved'));
    }
    await inheritance.refreshAsync();
    setSaving(undefined);
  };

  return (
    <Drawer open title={t('Role inheritance')} width="min(720px, 100vw)" onClose={onClose}>
      {messageHolder}
      <Typography.Paragraph type="secondary">
        {t(
          'A role also gets the rules, built-in permissions, menus and plugin permissions of the roles it inherits from. Changes are saved immediately.',
        )}
      </Typography.Paragraph>
      <Table<RoleOption>
        rowKey="name"
        loading={inheritance.loading}
        dataSource={roles}
        pagination={false}
        columns={[
          { title: t('Role'), key: 'role', width: '35%', render: (_, role) => title(role) },
          {
            title: t('Inherits from'),
            key: 'parents',
            render: (_, role) => {
              const circular = descendantsOf(role.name, rows);
              return (
                <Select
                  mode="multiple"
                  aria-label={`${t('Inherits from')}: ${title(role)}`}
                  style={{ width: '100%' }}
                  optionFilterProp="label"
                  loading={saving === role.name}
                  // One change at a time, so that circles are checked against what is saved.
                  disabled={!inheritance.data || Boolean(saving)}
                  value={rows.find((row) => row.roleName === role.name)?.parents ?? []}
                  options={roles
                    .filter(({ name }) => name !== role.name)
                    .map((item) => ({ value: item.name, label: title(item), disabled: circular.has(item.name) }))}
                  onChange={(parents) => save(role.name, parents)}
                />
              );
            },
          },
        ]}
      />
    </Drawer>
  );
}
