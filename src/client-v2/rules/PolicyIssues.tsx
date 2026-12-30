import { useFlowEngine } from '@nocobase/flow-engine';
import { Alert, Button, Collapse, List, Space, Tag, Typography } from 'antd';
import React from 'react';
import { useT } from '../locale';
import { ACTION_LABELS, type PolicyIssue } from './types';

const SEVERITIES: Record<PolicyIssue['severity'], { color: string; label: string }> = {
  error: { color: 'red', label: 'Error' },
  warning: { color: 'gold', label: 'Warning' },
  info: { color: 'blue', label: 'Note' },
};

const MESSAGES: Record<string, string> = {
  invalidRule: 'The rule is invalid, so it blocks everything on this collection for its roles. Reason: {{detail}}',
  missingCollection: 'The collection of this rule does not exist.',
  brokenVariable:
    'The condition cannot be used: {{detail}}. An allow rule then matches nothing, and a deny rule blocks every record.',
  unknownConditionFields: 'The condition uses fields that do not exist: {{fields}}.',
  denyNeedsKey:
    'The collection does not have exactly one primary key, so this deny rule blocks every record, not only the matching ones.',
  missingFields: 'The rule names fields that do not exist: {{fields}}.',
  noRoles: 'The rule has lost its roles and applies to nobody.',
  denyDeleteWithFields: 'The rule does not deny deleting, because it names fields. Use a rule without fields for that.',
  fieldsHiddenEverywhere:
    'When reading, these fields are hidden on all records, not only on the matching ones: {{fields}}.',
  uncheckedForeignKeys:
    'These foreign keys can be set to any record, without checking whether the user may see it: {{fields}}. Use the relation field instead.',
  shadowedRule: 'The rule has no effect for these actions ({{actions}}), because "{{others}}" denies all of it.',
  shadowedFields: 'The rule allows fields that "{{others}}" always denies ({{actions}}): {{fields}}.',
  brokenRelations:
    'The rule shows relations to records that the role cannot read, so pages that load them fail: {{fields}}.',
  invisibleFields: 'The role can edit fields that it cannot see, so forms do not show their value: {{fields}}.',
  invisibleRecords: 'The role may do this but cannot open the records: {{actions}}.',
  unlinkableRelations:
    'The role can edit these relations but cannot choose a record, because it may not read or link it: {{fields}}.',
  requiredFieldsMissing: 'Creating always fails, because the role cannot set these required fields: {{fields}}.',
  exportWithoutList: 'Exporting does not work, because the role may not list the records.',
  redundantRule: 'The rule adds nothing. This already covers it: {{others}}.',
  redundantOverride: 'The rule replaces inherited permissions with the same permissions.',
  overrideWithoutParents: 'The rule replaces inherited permissions, but the role does not inherit from any role.',
  ignoredPageSize: 'The limit of records has no effect, because another rule of the role has a lower one: {{detail}}.',
  exportIgnoresPageSize:
    'A list request may return {{detail}} records at most, but the role can export more than that at once.',
  noAssignableRole:
    'The role may change who has which role, but it can only assign itself and the default role. It lacks permissions of every other role.',
};

interface PolicyIssuesProps {
  issues?: PolicyIssue[];
  failed: boolean;
  loading: boolean;
  roleTitle: (roleName: string) => string;
  onCheck: () => void;
  onEdit: (ruleId: string) => void;
}

/** Warns about rules that contradict each other, have no effect or probably do something else than intended. */
export function PolicyIssues({ issues = [], failed, loading, roleTitle, onCheck, onEdit }: PolicyIssuesProps) {
  const t = useT();
  const { dataSourceManager } = useFlowEngine().context;
  const checkButton = (
    <Button size="small" loading={loading} onClick={onCheck}>
      {t('Check again')}
    </Button>
  );
  if (failed) {
    return (
      <Alert
        type="error"
        showIcon
        style={{ marginBottom: 16 }}
        message={t('The rules could not be checked')}
        action={checkButton}
      />
    );
  }
  if (!issues.length) {
    return null;
  }

  const describe = ({ type, rules, actions, fields, detail, dataSourceKey, collectionName }: PolicyIssue) => {
    const collection = dataSourceManager.getCollection(dataSourceKey, collectionName);
    const fieldTitle = (name: string) => collection?.getField(name)?.title || name;
    return t(MESSAGES[type] ?? type, {
      others:
        rules
          .slice(1)
          .map(({ title }) => title)
          .join('", "') || t('Built-in permission'),
      actions: actions.map((action) => t(ACTION_LABELS[action])).join(', '),
      fields: fields.map(fieldTitle).join(', '),
      detail,
      interpolation: { escapeValue: false },
    });
  };
  const counts = (Object.keys(SEVERITIES) as PolicyIssue['severity'][])
    .map((severity) => ({ severity, count: issues.filter((issue) => issue.severity === severity).length }))
    .filter(({ count }) => count);

  return (
    <Collapse
      style={{ marginBottom: 16 }}
      // Notes alone are not worth pushing the rules down.
      defaultActiveKey={issues.some(({ severity }) => severity !== 'info') ? ['issues'] : []}
      items={[
        {
          key: 'issues',
          label: (
            <Space size={4} wrap>
              {t('Possible problems')}
              {counts.map(({ severity, count }) => (
                <Tag key={severity} color={SEVERITIES[severity].color}>
                  {t(SEVERITIES[severity].label)}: {count}
                </Tag>
              ))}
            </Space>
          ),
          extra: <span onClick={(event) => event.stopPropagation()}>{checkButton}</span>,
          children: (
            <List
              size="small"
              style={{ maxHeight: 360, overflow: 'auto' }}
              dataSource={issues}
              rowKey={(issue) => JSON.stringify(issue)}
              renderItem={(issue) => {
                const [rule] = issue.rules;
                const name =
                  dataSourceManager.getCollection(issue.dataSourceKey, issue.collectionName)?.title ??
                  issue.collectionName;
                return (
                  <List.Item
                    actions={
                      rule && [
                        <Button
                          key="edit"
                          type="link"
                          size="small"
                          aria-label={`${t('Edit')}: ${rule.title}`}
                          onClick={() => onEdit(rule.id)}
                        >
                          {t('Edit')}
                        </Button>,
                      ]
                    }
                  >
                    <List.Item.Meta
                      avatar={<Tag color={SEVERITIES[issue.severity].color}>{t(SEVERITIES[issue.severity].label)}</Tag>}
                      title={[issue.dataSourceKey === 'main' ? name : `${issue.dataSourceKey} / ${name}`, rule?.title]
                        .filter(Boolean)
                        .join(' · ')}
                      description={
                        <>
                          <Typography.Text>{describe(issue)}</Typography.Text>
                          {issue.roles.length > 0 && (
                            <div>
                              {t('Roles')}: {issue.roles.map(roleTitle).join(', ')}
                            </div>
                          )}
                        </>
                      }
                    />
                  </List.Item>
                );
              }}
            />
          ),
        },
      ]}
    />
  );
}
