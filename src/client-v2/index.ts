import { Plugin } from '@nocobase/client-v2';

export class PluginBetterAclClientV2 extends Plugin {
  async load() {
    // Plugins load in any order, so the menu may not exist yet.
    if (!this.pluginSettingsManager.has('users-permissions')) {
      this.pluginSettingsManager.addMenuItem({
        key: 'users-permissions',
        title: this.t('Users & Permissions'),
        isPinned: true,
        sort: 200,
        icon: 'TeamOutlined',
        showTabs: true,
      });
    }
    this.pluginSettingsManager.addPageTabItem({
      menuKey: 'users-permissions',
      key: 'better-acl-rules',
      title: this.t('Permission rules'),
      icon: 'SafetyOutlined',
      aclSnippet: 'pm.better-acl.rules',
      sort: 5,
      componentLoader: () => import('./pages/RulesPage'),
    });
  }
}

export default PluginBetterAclClientV2;
