import { defineCollection } from '@nocobase/database';

export default defineCollection({
  name: 'betterAclRules',
  dataCategory: 'system',
  dumpRules: 'required',
  migrationRules: ['overwrite', 'schema-only'],
  fields: [
    { type: 'snowflakeId', name: 'id', primaryKey: true, allowNull: false },
    { type: 'string', name: 'title', allowNull: false },
    // Shown when the rule blocks a request. Empty means the title is shown.
    { type: 'text', name: 'message' },
    { type: 'boolean', name: 'enabled', defaultValue: true },
    { type: 'string', name: 'dataSourceKey', defaultValue: 'main', allowNull: false },
    { type: 'string', name: 'collectionName', allowNull: false },
    { type: 'string', name: 'effect', defaultValue: 'allow', allowNull: false },
    { type: 'json', name: 'actions', defaultValue: [] },
    // Record filter in the same format as built-in data scopes. Empty means all records.
    { type: 'json', name: 'condition' },
    // Allow rules list the permitted fields. Null on a deny rule denies the whole record.
    { type: 'json', name: 'fields' },
    // Null means no limit.
    { type: 'integer', name: 'maxPageSize' },
    { type: 'boolean', name: 'allowNewFields', defaultValue: false },
    // Applies to every role without its own or inherited permissions on the collection.
    { type: 'boolean', name: 'isDefault', defaultValue: false },
    // For the actions of the rule, its roles inherit nothing on the collection.
    { type: 'boolean', name: 'overridesInherited', defaultValue: false },
    {
      type: 'belongsToMany',
      name: 'roles',
      target: 'roles',
      through: 'betterAclRulesRoles',
      foreignKey: 'ruleId',
      otherKey: 'roleName',
      sourceKey: 'id',
      targetKey: 'name',
    },
  ],
});
