import type { MockServer } from '@nocobase/test';
import { INHERITANCE_COLLECTION, RULE_COLLECTION } from '../constants';
import { createApp, createRole, createRule, createSchool, createUser } from './helpers';

/** Sends the requests of the settings page as a user who only has the permission for that page. */
describe('settings page requests', () => {
  let app: MockServer;

  beforeEach(async () => {
    app = await createApp();
    await createSchool(app);
    await createRole(app, 'teacher');
    await createRole(app, 'assistant');
    await app.db.getRepository('roles').create({
      values: {
        name: 'manager',
        // Nobody can change roles that have more permissions than they have.
        strategy: { actions: ['view', 'create', 'update', 'export'] },
        snippets: ['pm.better-acl.rules'],
      },
    });
  });

  afterEach(() => app.destroy());

  it('lists, adds, edits, disables and deletes rules', async () => {
    const manager = await createUser(app, ['manager']);
    const teacher = await createUser(app, ['teacher']);
    const rules = manager.resource(RULE_COLLECTION);
    const roles = await manager
      .resource('roles')
      .list({ paginate: false, fields: ['name', 'title', 'description'], sort: ['title'] });
    expect(roles.body.data.map(({ name }) => name)).toContain('teacher');

    const values = {
      title: 'Read S1',
      message: null,
      enabled: true,
      dataSourceKey: 'main',
      collectionName: 'students',
      effect: 'allow',
      actions: ['get', 'list'],
      condition: { $and: [{ code: { $eq: 'S1' } }, { person: { name: { $ne: null } } }] },
      fields: ['code'],
      maxPageSize: null,
      allowNewFields: false,
      roles: ['teacher', 'assistant'],
    };
    const created = await rules.create({ values });
    expect(created.status).toBe(200);
    const codes = async () => (await teacher.resource('students').list({ sort: ['id'] })).body.data.map((s) => s.code);
    expect(await codes()).toEqual(['S1']);
    await createRule(app, 'assistant', { collectionName: 'persons', actions: ['list'], fields: ['name'] });

    const ids = await rules.list({ paginate: false, fields: ['id'], filter: { roles: { name: 'teacher' } } });
    const listed = await rules.list({
      page: 1,
      pageSize: 20,
      sort: ['dataSourceKey', 'collectionName', 'id'],
      appends: ['roles'],
      filter: { id: { $in: ids.body.data.map(({ id }) => id) } },
    });
    expect(listed.body.meta.count).toBe(1);
    expect(listed.body.data[0]).toMatchObject({ title: 'Read S1', condition: values.condition });
    expect(listed.body.data[0].roles.map(({ name }) => name).sort()).toEqual(['assistant', 'teacher']);

    const { id } = listed.body.data[0];
    expect((await rules.update({ filterByTk: id, values: { ...values, condition: null } })).status).toBe(200);
    expect(await codes()).toEqual(['S1', 'S2']);
    await rules.update({ filterByTk: id, values: { ...values, condition: { $and: [{ code: { $eq: null } }] } } });
    expect(await codes()).toEqual([]);

    expect((await rules.update({ filterByTk: id, values: { enabled: false } })).status).toBe(200);
    expect((await teacher.resource('students').list()).status).toBe(403);
    expect((await rules.destroy({ filterByTk: id })).status).toBe(200);
    expect(await codes()).toEqual(['S1', 'S2']);
  });

  it('edits role inheritance', async () => {
    const manager = await createUser(app, ['manager']);
    const teacher = await createUser(app, ['teacher']);
    const inheritance = manager.resource(INHERITANCE_COLLECTION);
    const save = async (request: Promise<{ status: number }>) => (await request).status;
    expect(await save(inheritance.create({ values: { roleName: 'teacher', parents: ['assistant'] } }))).toBe(200);
    expect((await inheritance.list({ paginate: false })).body.data).toMatchObject([
      { roleName: 'teacher', parents: ['assistant'] },
    ]);
    expect(await save(inheritance.create({ values: { roleName: 'assistant', parents: ['teacher'] } }))).not.toBe(200);
    expect(await save(inheritance.update({ filterByTk: 'teacher', values: { parents: [] } }))).toBe(200);
    expect((await inheritance.list()).body.data[0].parents).toEqual([]);
    expect((await teacher.resource(INHERITANCE_COLLECTION).list()).status).toBe(403);
  });

  it('is closed without the permission', async () => {
    const teacher = await createUser(app, ['teacher']);
    expect((await teacher.resource(RULE_COLLECTION).create({ values: {} })).status).toBe(403);
  });
});
