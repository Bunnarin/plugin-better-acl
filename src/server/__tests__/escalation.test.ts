import type { MockServer } from '@nocobase/test';
import { INHERITANCE_COLLECTION, RULE_COLLECTION } from '../constants';
import { conditionCovers } from '../escalation/compare';
import { createApp, createRole, createRule, createSchool, createUser, inherit } from './helpers';

const ALL = ['view', 'create', 'update', 'destroy', 'export', 'importXlsx'];
const SNIPPETS = ['pm.acl.roles', 'pm.users', 'pm.better-acl.rules'];

describe('escalation prevention', () => {
  let app: MockServer;
  let admin: Awaited<ReturnType<typeof createUser>>;
  let target: number;

  const repo = (name: string) => app.db.getRepository(name);
  const newUser = async (roles: string[]) => (await repo('users').create({ values: { roles } })).get('id') as number;
  const rolesOf = async (userId: number) =>
    (await repo('rolesUsers').find({ filter: { userId } })).map((row) => row.get('roleName')).sort();
  const status = async (request: PromiseLike<{ status: number; body: { errors?: { code: string }[] } }>) => {
    const res = await request;
    return res.body?.errors?.[0]?.code ?? res.status;
  };
  const REFUSED = 'ROLE_ESCALATION';

  beforeEach(async () => {
    app = await createApp(['departments']);
    await createSchool(app);
    // `admin` has general permissions, but may not delete.
    await repo('roles').create({
      values: {
        name: 'office',
        strategy: { actions: ALL.filter((action) => action !== 'destroy') },
        snippets: SNIPPETS,
      },
    });
    await createRole(app, 'weak', ['view']);
    await createRole(app, 'strong', ALL);
    admin = await createUser(app, ['office']);
    target = await newUser(['weak']);
  });

  afterEach(() => app.destroy());

  it('proves conditions only when they are contained literally', () => {
    const own = { createdById: 1 };
    expect(conditionCovers(null, own)).toBe(true);
    expect(conditionCovers(own, null)).toBe(false);
    expect(conditionCovers(own, { $and: [{ createdById: 1 }, { a: 2 }] })).toBe(true);
    expect(conditionCovers({ ...own, a: 2 }, own)).toBe(false);
    expect(conditionCovers(own, { $or: [own, { a: 2 }] })).toBe(false);
    const role = { '{{$nRole}}': { $eq: 'x' } };
    expect(conditionCovers(role, role)).toBe(false);
  });

  it('refuses to assign a stronger role on every path', async () => {
    const users = admin.resource('users');
    expect(await status(users.update({ filterByTk: target, values: { roles: ['weak', 'strong'] } }))).toBe(REFUSED);
    expect(await status(users.update({ filterByTk: target, values: { roles: [{ name: 'strong' }] } }))).toBe(REFUSED);
    expect(await status(users.create({ values: { username: 'new', roles: ['strong'] } }))).toBe(REFUSED);
    expect(await repo('users').count({ filter: { username: 'new' } })).toBe(0);
    for (const action of ['add', 'set'] as const) {
      expect(await status(admin.resource('users.roles', target)[action]({ values: ['strong'] }))).toBe(REFUSED);
      expect(await status(admin.resource('roles.users', 'strong')[action]({ values: [target] }))).toBe(REFUSED);
    }
    expect(await status(admin.resource('users.roles', target).toggle({ values: { tk: 'strong' } }))).toBe(REFUSED);
    expect(await rolesOf(target)).toEqual(['weak']);
  });

  it('allows equal and weaker roles, and leaves unchanged stronger roles alone', async () => {
    const users = admin.resource('users');
    expect(await status(users.update({ filterByTk: target, values: { roles: ['weak', 'office'] } }))).toBe(200);
    expect(await rolesOf(target)).toEqual(['office', 'weak']);
    const boss = await newUser(['strong']);
    expect(await status(users.update({ filterByTk: boss, values: { nickname: 'B', roles: ['strong', 'weak'] } }))).toBe(
      200,
    );
    expect(await rolesOf(boss)).toEqual(['strong', 'weak']);
    // New users get the default role from the server.
    await repo('roles').update({ filterByTk: 'strong', values: { default: true } });
    expect(await status(users.create({ values: { username: 'new' } }))).toBe(200);
  });

  it('refuses to take away a stronger role, also by deleting the user', async () => {
    const boss = await newUser(['strong', 'weak']);
    expect(await status(admin.resource('users.roles', boss).remove({ values: ['strong'] }))).toBe(REFUSED);
    expect(await status(admin.resource('users').update({ filterByTk: boss, values: { roles: [] } }))).toBe(REFUSED);
    expect(await rolesOf(boss)).toEqual(['strong', 'weak']);
    expect(await status(admin.resource('users.roles', boss).remove({ values: ['weak'] }))).toBe(200);
    await createRole(app, 'deleter', ['destroy']);
    const deleter = await createUser(app, ['office', 'deleter'], 'allow-use-union');
    await repo('roles').update({ filterByTk: 'strong', values: { snippets: ['pm.workflow', 'pm.*'] } });
    expect(await status(deleter.resource('users').destroy({ filterByTk: boss }))).toBe(REFUSED);
    expect(await rolesOf(boss)).toEqual(['strong']);
    expect(await status(deleter.resource('users').destroy({ filterByTk: target }))).toBe(200);
  });

  it('never assigns root, and does not restrict root otherwise', async () => {
    const { userId } = (await repo('rolesUsers').findOne({ filter: { roleName: 'root' } })).toJSON();
    const root = await app.agent().login(userId, 'root');
    expect(await status(root.resource('users.roles', target).add({ values: ['strong'] }))).toBe(200);
    expect(await status(root.resource('users.roles', target).add({ values: ['root'] }))).not.toBe(200);
    expect(await status(admin.resource('users.roles', target).add({ values: ['root'] }))).toBe(REFUSED);
    expect(await rolesOf(target)).toEqual(['strong', 'weak']);
  });

  it('covers roles of departments', async () => {
    const department = await repo('departments').create({ values: { title: 'D', roles: ['strong'] } });
    const id = department.get('id') as number;
    await repo('roles').update({ filterByTk: 'office', values: { snippets: [...SNIPPETS, 'pm.departments'] } });
    expect(await status(admin.resource('departments.members', id).add({ values: [target] }))).toBe(REFUSED);
    expect(await status(admin.resource('users').update({ filterByTk: target, values: { departments: [id] } }))).toBe(
      REFUSED,
    );
    const empty = (await repo('departments').create({ values: { title: 'E' } })).get('id') as number;
    expect(await status(admin.resource('departments.roles', empty).add({ values: ['strong'] }))).toBe(REFUSED);
    expect(await status(admin.resource('departments.roles', empty).add({ values: ['weak'] }))).toBe(200);
    expect(await status(admin.resource('departments.members', empty).add({ values: [target] }))).toBe(200);
  });

  it('refuses to give a role, also the own one, more than the actor has', async () => {
    const roles = admin.resource('roles');
    const update = (name: string, values: object) => status(roles.update({ filterByTk: name, values }));
    for (const name of ['weak', 'office']) {
      expect(await update(name, { strategy: { actions: ['view', 'destroy'] } })).toBe(REFUSED);
      expect(await update(name, { snippets: ['pm.*'] })).toBe(REFUSED);
    }
    expect(
      await status(
        admin
          .resource('dataSources.roles', 'main')
          .update({ filterByTk: 'weak', values: { strategy: { actions: ['destroy'] } } }),
      ),
    ).toBe(REFUSED);
    // Core changes the permissions in memory before the refusal.
    expect(app.acl.can({ role: 'weak', resource: 'students', action: 'destroy' })).toBeNull();
    expect(app.acl.can({ role: 'weak', resource: 'students', action: 'view' })).toBeTruthy();
    // An alias of `view`, which core ignores in the general permissions. Custom actions do count.
    expect(await update('weak', { strategy: { actions: ['view', 'list'] } })).toBe(200);
    expect(app.acl.can({ role: 'weak', resource: 'students', action: 'list' })).toBeTruthy();
    expect(await update('weak', { strategy: { actions: ['view', 'customAction'] } })).toBe(REFUSED);
    const main = admin.resource('dataSources.roles', 'main');
    expect(
      await status(main.update({ filterByTk: 'weak', values: { strategy: { actions: ['view', 'create'] } } })),
    ).toBe(200);
    expect(app.acl.can({ role: 'weak', resource: 'students', action: 'create' })).toBeTruthy();
    expect(await status(roles.create({ values: { name: 'made', strategy: { actions: ['destroy'] } } }))).toBe(REFUSED);
    expect(await status(roles.create({ values: { name: 'made', strategy: { actions: ['view'] } } }))).toBe(200);
    expect(await update('weak', { strategy: { actions: ['view', 'update'] } })).toBe(200);
    const nested = { filterByTk: target, updateAssociationValues: ['roles'] };
    const values = { roles: [{ name: 'weak', strategy: { actions: ['destroy'] } }] };
    expect(await status(admin.resource('users').update({ ...nested, values }))).toBe(REFUSED);
  });

  it('refuses to change or delete a stronger role', async () => {
    const roles = admin.resource('roles');
    expect(await status(roles.update({ filterByTk: 'strong', values: { strategy: { actions: [] } } }))).toBe(REFUSED);
    expect(await status(roles.destroy({ filterByTk: 'strong' }))).toBe(REFUSED);
    expect(app.acl.can({ role: 'strong', resource: 'students', action: 'destroy' })).toBeTruthy();
    expect(await status(roles.update({ filterByTk: 'strong', values: { title: 'Strongest' } }))).toBe(200);
    expect(await status(roles.destroy({ filterByTk: 'weak' }))).toBe(200);
  });

  it('checks individual built-in permissions', async () => {
    const create = (actions: object[]) =>
      status(
        admin.resource('roles.dataSourceResources', 'weak').create({
          filterByTk: 'students',
          filter: { name: 'students', dataSourceKey: 'main' },
          values: { name: 'students', dataSourceKey: 'main', usingActionsConfig: true, actions },
        }),
      );
    expect(await create([{ name: 'destroy', fields: [] }])).toBe(REFUSED);
    expect(await create([{ name: 'view', fields: ['code'] }])).toBe(200);
    const update = (actions: object[]) =>
      status(
        admin.resource('roles.dataSourceResources', 'weak').update({
          filter: { name: 'students', dataSourceKey: 'main' },
          values: { usingActionsConfig: true, actions },
        }),
      );
    expect(await update([{ name: 'destroy', fields: [] }])).toBe(REFUSED);
    expect(await update([{ name: 'update', fields: ['code'] }])).toBe(200);
    expect(app.acl.can({ role: 'weak', resource: 'students', action: 'destroy' })).toBeNull();
  });

  it('checks rules and inheritance', async () => {
    const students = { collectionName: 'students', roles: ['weak'] };
    const rules = admin.resource(RULE_COLLECTION);
    const create = (values: object) => status(rules.create({ values: { title: 'x', ...students, ...values } }));
    expect(await create({ actions: ['destroy'] })).toBe(REFUSED);
    expect(await create({ actions: ['get', 'list'], fields: ['code'] })).toBe(200);
    // A default that takes something from a stronger role.
    expect(await create({ roles: [], isDefault: true, effect: 'deny', actions: ['destroy'] })).toBe(REFUSED);

    const deny = await createRule(app, ['office', 'weak'], {
      collectionName: 'students',
      effect: 'deny',
      actions: ['list'],
      condition: { code: 'S1' },
    });
    const id = deny.get('id') as number;
    expect(await status(rules.update({ filterByTk: id, values: { roles: ['office'] } }))).toBe(REFUSED);
    expect(await status(rules.update({ filterByTk: id, values: { condition: { code: 'S2' } } }))).toBe(REFUSED);
    expect(await status(rules.destroy({ filterByTk: id }))).toBe(REFUSED);
    expect(await status(rules.update({ filterByTk: id, values: { title: 'y' } }))).toBe(200);

    const inheritance = admin.resource(INHERITANCE_COLLECTION);
    const save = (roleName: string, parents: string[]) => status(inheritance.create({ values: { roleName, parents } }));
    expect(await save('office', ['strong'])).toBe(REFUSED);
    expect(await save('weak', ['strong'])).toBe(REFUSED);
    expect(await save('office', ['weak'])).toBe(200);
    // The inherited role makes an otherwise weak role strong.
    await createRole(app, 'heir', []);
    await inherit(app, 'heir', ['strong']);
    expect(await status(admin.resource('users.roles', target).add({ values: ['heir'] }))).toBe(REFUSED);
  });

  it('compares linking only on collections that store links', async () => {
    const values = { actions: ['get'], fields: ['id'] };
    await createRule(app, 'office', { ...values, collectionName: 'badges' });
    await createRole(app, 'empty', []);
    const add = () => status(admin.resource('users.roles', target).add({ values: ['empty'] }));
    expect(await add()).toBe(200);
    await status(admin.resource('users.roles', target).remove({ values: ['empty'] }));
    await createRule(app, 'office', { ...values, collectionName: 'enrolments' });
    expect(await add()).toBe(REFUSED);
  });

  it('does not restrict what the server does on its own', async () => {
    app.db.on('persons.afterCreate', (_model, { transaction }) =>
      app.db.getRepository('users').update({ filterByTk: target, values: { roles: ['strong'] }, transaction }),
    );
    expect(await status(admin.resource('persons').create({ values: { name: 'x' } }))).toBe(200);
    expect(await rolesOf(target)).toEqual(['strong']);
  });

  it('reports the effective permissions', async () => {
    await inherit(app, 'weak', ['strong']);
    const values = { title: 'Some', collectionName: 'students', fields: ['code'] };
    await createRule(app, 'strong', { ...values, actions: ['get', 'list'], condition: { code: 'S1' } });
    await createRule(app, 'weak', { ...values, title: 'No', effect: 'deny', actions: ['list'], fields: null });
    const { data } = (await admin.resource('betterAclEffective').get({ filterByTk: 'weak' })).body;
    expect(data).toMatchObject({ role: 'weak', inherited: ['strong'], snippets: [] });
    const { actions } = data.collections.find(({ name }) => name === 'students');
    expect(actions).toEqual([
      {
        action: 'get',
        allowed: true,
        fields: ['code', 'id'],
        conditional: true,
        sources: [{ role: 'strong', rule: 'Some', isDefault: false }],
        denies: [],
      },
      expect.objectContaining({ action: 'list', allowed: false, denies: ['No'] }),
    ]);
    const weak = await createUser(app, ['weak']);
    expect((await weak.resource('betterAclEffective').get({ filterByTk: 'weak' })).status).toBe(403);
  });
});
