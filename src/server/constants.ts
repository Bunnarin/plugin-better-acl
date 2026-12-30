export const NAMESPACE = '@bunnarin/plugin-better-acl';
export const RULE_COLLECTION = 'betterAclRules';
export const RULE_ROLE_COLLECTION = 'betterAclRulesRoles';
export const INHERITANCE_COLLECTION = 'betterAclInheritance';
export const RULE_ACTIONS = ['get', 'list', 'create', 'update', 'destroy', 'export'] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];
