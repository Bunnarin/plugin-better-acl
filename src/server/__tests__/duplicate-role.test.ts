import type { MockServer } from '@nocobase/test';
import { missingPermission } from '../escalation/compare';
import { PolicySnapshot } from '../escalation/snapshot';
import { allowReading, createApp, createRole, createRule, createSchool, createUser, inherit } from './helpers';

describe('duplicating a role', () => {
  let app: MockServer;
  let root: Awaited<ReturnType<typeof createUser>>;
  const repo = (name: string) => app.db.getRepository(name);
  const duplicate = async (agent: any, name: string, title: string) => {
    const { status, body } = await agent.post(`/roles:duplicate?filterByTk=${name}`).send({ title });
    return { status, error: body.errors?.[0], name: body.data?.name as string };
  };
  const linked = async (table: string, roleName: string, key: string) =>
    (await repo(table).find({ filter: { roleName } })).map((row) => row.get(key)).sort();

  beforeAll(async () => {
    app = await createApp(['departments', 'client', 'mobile', 'action-custom-request']);
    await createSchool(app);
    await createRole(app, 'base', []);
    await repo('desktopRoutes').create({ values: [{ title: 'A' }, { title: 'B' }] });
    const [route] = await repo('desktopRoutes').find({ filter: { title: 'A' } });
    await repo('roles').create({
      values: {
        name: 'teacher',
        title: 'Teacher',
        description: 'd',
        default: true,
        allowNewMenu: true,
        strategy: { actions: ['view', 'destroy'] },
        snippets: ['pm.x'],
        desktopRoutes: [route.get('id')],
      },
    });
    await repo('roles').update({ filterByTk: 'teacher', values: { allowNewMobileMenu: true } });
    const scope = await repo('dataSourcesRolesResourcesScopes').create({
      values: { name: 's', resourceName: 'courses', scope: { title: 'Maths' } },
    });
    await repo('dataSourcesRolesResources').create({
      values: {
        dataSourceKey: 'main',
        roleName: 'teacher',
        name: 'courses',
        usingActionsConfig: true,
        actions: [{ name: 'view', fields: ['title'], scopeId: scope.get('id') }],
      },
    });
    await repo('customRequests').create({ values: { key: 'request', roles: ['teacher'] } });
    await allowReading(app, 'teacher', 'students', { fields: ['code'], condition: { code: 'S1' } });
    await createRule(app, 'base', { collectionName: 'persons', effect: 'deny', actions: ['get', 'list'] });
    await inherit(app, 'teacher', ['base']);
    await createUser(app, ['teacher']);
    root = await app.agent().login(await repo('users').findOne({ filter: { 'roles.name': 'root' } }), 'root');
  }, 120000);

  afterAll(() => app.destroy());

  it('copies all permissions, but not the users or being the default role', async () => {
    const { status, error, name } = await duplicate(root, 'teacher', 'Copy');
    expect([status, error]).toEqual([200, undefined]);
    const [source, copy] = await Promise.all(
      ['teacher', name].map(async (key) => (await repo('roles').findOne({ filterByTk: key })).toJSON()),
    );
    for (const key of ['description', 'strategy', 'snippets', 'allowNewMenu', 'allowNewMobileMenu']) {
      expect([key, copy[key]]).toEqual([key, source[key]]);
    }
    expect([copy.title, copy.default, source.default]).toEqual(['Copy', false, true]);
    expect(await repo('rolesUsers').count({ filter: { roleName: name } })).toBe(0);
    for (const [table, key] of [
      ['rolesDesktopRoutes', 'desktopRouteId'],
      ['customRequestsRoles', 'customRequestKey'],
      ['betterAclRulesRoles', 'ruleId'],
    ]) {
      const expected = await linked(table, 'teacher', key);
      expect(expected).toHaveLength(1);
      expect(await linked(table, name, key)).toEqual(expected);
    }
    const snapshot = await PolicySnapshot.load(app.db, [app.dataSourceManager.dataSources.get('main')], () => ({}));
    expect(missingPermission(snapshot, ['teacher'], snapshot, name)).toBeFalsy();
    expect(missingPermission(snapshot, [name], snapshot, 'teacher')).toBeFalsy();
  });

  it('takes effect at once', async () => {
    const { status: copied, name } = await duplicate(root, 'teacher', 'Working copy');
    expect(copied).toBe(200);
    const agent = await createUser(app, [name]);
    const list = async (resource: string) => {
      const { status, body } = await agent.resource(resource).list({ sort: ['id'] });
      return [status, body.data?.map(({ createdAt, updatedAt, createdById, updatedById, ...values }) => values)];
    };
    expect(await list('students')).toEqual([200, [expect.objectContaining({ code: 'S1' })]]);
    expect(await list('courses')).toEqual([200, [expect.objectContaining({ title: 'Maths' })]]);
    expect((await list('persons'))[0]).toBe(403);
    expect((await list('badges'))[0]).toBe(200);
  });

  it('refuses bad names and root, and leaves nothing behind when it fails', async () => {
    const count = await repo('roles').count();
    expect((await duplicate(root, 'teacher', ' ')).status).toBe(400);
    expect((await duplicate(root, 'teacher', 'Teacher')).status).toBe(400);
    expect((await duplicate(root, 'root', 'R')).status).toBe(404);
    expect((await duplicate(root, 'missing', 'R')).status).toBe(404);
    const known = [...app.acl.roles.keys()];
    const fail = () => {
      throw new Error('failed');
    };
    app.db.on('betterAclInheritance.beforeCreate', fail);
    expect((await duplicate(root, 'teacher', 'Broken')).status).not.toBe(200);
    app.db.off('betterAclInheritance.beforeCreate', fail);
    expect(await repo('roles').count()).toBe(count);
    expect([...app.acl.roles.keys()]).toEqual(known);
  });

  it('only copies roles that the user could assign', async () => {
    const values = { strategy: { actions: ['view'] }, snippets: ['pm.acl.roles'] };
    await repo('roles').create({ values: { ...values, name: 'office' } });
    await allowReading(app, 'office', 'students', { fields: ['code'], condition: { code: 'S1' } });
    const office = await createUser(app, ['office']);
    // Without its rule, the unfinished copy would have more permissions than the user.
    expect((await duplicate(office, 'office', 'Office 2')).status).toBe(200);
    expect(await duplicate(office, 'teacher', 'Stolen')).toMatchObject({
      status: 403,
      error: { code: 'ROLE_ESCALATION' },
    });
    expect(await repo('roles').count({ filter: { title: 'Stolen' } })).toBe(0);
    const base = await createUser(app, ['base']);
    expect((await duplicate(base, 'base', 'Base 2')).status).toBe(403);
  });
});
