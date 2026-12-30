import { Plugin } from '@nocobase/client';

export class PluginBetterAclClient extends Plugin {
  async load() {
    // Shown next to the built-in "Roles & Permissions" page, which still manages roles, menus and system permissions.
    this.app.pluginSettingsManager.add('users-permissions.better-acl-rules', {
      title: 'Permission rules',
      icon: 'SafetyOutlined',
      aclSnippet: 'pm.better-acl.rules',
      sort: 3,
      componentLoader: () => import('../client-v2/pages/RulesPage'),
    });
  }
}

export default PluginBetterAclClient;
