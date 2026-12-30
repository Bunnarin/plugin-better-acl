import { useFlowEngine } from '@nocobase/flow-engine';
import { useRequest } from 'ahooks';
import { Alert, Button, List, Space, Tag, Typography } from 'antd';
import React from 'react';
import { useT } from '../locale';
import { ACTION_LABELS, type RoleOption, type RuleAction, type RuleRecord } from './types';

interface SimilarRulesProps {
  dataSourceKey: string;
  collectionName: string;
  actions: RuleAction[];
  onReuse: (rule: RuleRecord) => void;
}

/** Suggests rules that already exist for the chosen collection and actions, so that roles can share them. */
export function SimilarRules({ dataSourceKey, collectionName, actions, onReuse }: SimilarRulesProps) {
  const t = useT();
  const engine = useFlowEngine();
  const { data = [] } = useRequest(
    async () => {
      const response = await engine.context.api.resource('betterAclRules').list({
        paginate: false,
        sort: ['id'],
        appends: ['roles'],
        filter: { dataSourceKey, collectionName },
      });
      return response.data.data as RuleRecord[];
    },
    { refreshDeps: [dataSourceKey, collectionName] },
  );
  const similar = data.filter((rule) => rule.actions?.some((action) => actions.includes(action)));
  if (!similar.length) {
    return null;
  }
  const roleTitle = ({ name, title }: RoleOption) => (title ? engine.translate(title) : name);

  return (
    <Alert
      type="info"
      style={{ marginBottom: 24 }}
      message={t('Reuse an existing rule?')}
      description={
        <>
          {t(
            'These rules already cover this collection and some of these actions. The chosen roles are added to them.',
          )}
          <List
            size="small"
            style={{ maxHeight: 240, overflow: 'auto' }}
            dataSource={similar}
            rowKey="id"
            renderItem={(rule) => (
              <List.Item
                // Adding roles to a rule of the collection would take it away from all other roles.
                actions={
                  rule.isDefault
                    ? undefined
                    : [
                        <Button
                          key="reuse"
                          size="small"
                          aria-label={`${t('Reuse')}: ${rule.title}`}
                          onClick={() => onReuse(rule)}
                        >
                          {t('Reuse')}
                        </Button>,
                      ]
                }
              >
                <Space size={4} wrap>
                  <Tag color={rule.effect === 'allow' ? 'green' : 'red'}>
                    {rule.effect === 'allow' ? t('Allow') : t('Deny')}
                  </Tag>
                  <Typography.Text>{rule.title}</Typography.Text>
                  <Typography.Text type="secondary">
                    {[
                      rule.actions.map((action) => t(ACTION_LABELS[action] ?? action)).join(', '),
                      ...(rule.condition && Object.keys(rule.condition).length ? [t('With condition')] : []),
                      ...(rule.isDefault ? [t('Default')] : []),
                      ...(rule.roles?.length ? [rule.roles.map(roleTitle).join(', ')] : []),
                      ...(rule.enabled ? [] : [t('Disabled')]),
                    ].join(' · ')}
                  </Typography.Text>
                </Space>
              </List.Item>
            )}
          />
        </>
      }
    />
  );
}
