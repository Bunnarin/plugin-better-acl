import { defineCollection } from '@nocobase/database';

export default defineCollection({
  name: 'betterAclInheritance',
  dataCategory: 'system',
  dumpRules: 'required',
  migrationRules: ['overwrite', 'schema-only'],
  autoGenId: false,
  filterTargetKey: 'roleName',
  fields: [
    { type: 'string', name: 'roleName', primaryKey: true, allowNull: false },
    // Names of the roles that this role inherits from.
    { type: 'json', name: 'parents', defaultValue: [] },
  ],
});
