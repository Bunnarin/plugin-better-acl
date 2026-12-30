import { defineCollection } from '@nocobase/database';

export default defineCollection({
  name: 'betterAclRulesRoles',
  dataCategory: 'system',
  dumpRules: 'required',
  migrationRules: ['overwrite', 'schema-only'],
  indexes: [{ unique: true, fields: ['ruleId', 'roleName'] }],
  fields: [
    { type: 'snowflakeId', name: 'id', primaryKey: true, allowNull: false },
    // Declared here so the index does not depend on the order in which the related collections are loaded.
    { type: 'bigInt', name: 'ruleId', allowNull: false },
    { type: 'string', name: 'roleName', allowNull: false },
  ],
});
