import type { MockServer } from '@nocobase/test';
import { RULE_COLLECTION } from '../constants';
import { createApp, createRole, createRule, createSchool, createUser, getPlugin, allowReading } from './helpers';

describe('rules', () => {
  let app: MockServer;

  beforeEach(async () => {
    app = await createApp();
    await createSchool(app);
    await createRole(app, 'teacher');
  });

  afterEach(() => app.destroy());

  it('keeps the built-in behaviour without rules', async () => {
    const agent = await createUser(app, ['teacher']);
    const res = await agent.resource('students').list({ appends: ['person'], sort: ['id'] });
    expect(res.status).toBe(200);
    expect(res.body.data[1]).toMatchObject({ secret: 's2', person: { secret: 'p2' } });
  });

  it('separates get and list, and blocks other ways to list', async () => {
    const agent = await createUser(app, ['teacher']);
    await allowReading(app, 'teacher', 'persons', { list: false, fields: ['name'] });
    await allowReading(app, 'teacher', 'notes', { list: false, fields: ['body'] });
    expect((await agent.resource('persons').list()).status).toBe(403);
    expect((await agent.resource('persons').get({ filterByTk: 1 })).body.data.name).toBe('Dara');
    const query = await agent
      .resource('persons')
      .query({ values: { measures: [{ field: ['id'], aggregation: 'count', alias: 'n' }] } });
    expect(query.status).toBe(403);
    expect((await agent.resource('students').list({ appends: ['notes'] })).status).toBe(403);
    expect((await agent.resource('students').list({ appends: ['person'] })).status).toBe(200);

    await allowReading(app, 'teacher', 'persons', { get: false, list: true, fields: ['name'] });
    expect((await agent.resource('persons').get({ filterByTk: 1 })).status).toBe(403);
    expect((await agent.resource('persons').list()).status).toBe(200);
  });

  it('checks fields of aggregate queries', async () => {
    const agent = await createUser(app, ['teacher']);
    await allowReading(app, 'teacher', 'students', { fields: ['code'], condition: { code: 'S1' } });
    const run = (field: string) =>
      agent
        .resource('students')
        .query({ values: { measures: [{ field: [field], aggregation: 'count', alias: 'n' }] } });
    expect((await run('secret')).status).toBe(403);
    const res = await run('code');
    expect(res.status).toBe(200);
    expect(Number(res.body.data[0].n)).toBe(1);
  });

  it('has no page size limit unless one is configured', async () => {
    const agent = await createUser(app, ['teacher']);
    const students = agent.resource('students');
    await allowReading(app, 'teacher', 'students', { fields: ['code'] });
    expect((await students.list({ pageSize: 100000 })).status).toBe(200);
    expect((await students.list({ paginate: false })).status).toBe(200);

    await allowReading(app, 'teacher', 'students', { fields: ['code'], maxPageSize: 1 });
    const sorted = { sort: ['code'] };
    const requests = [{}, ...[2, '1e9', 0, -1, 0.5, 'x'].map((pageSize) => ({ pageSize })), { paginate: false }];
    for (const request of requests) {
      const { status, body } = await students.list({ ...sorted, ...request } as object);
      expect([status, body.data.map(({ code }) => code), body.meta.count]).toEqual([200, ['S1'], 2]);
    }
    const second = await students.list({ ...sorted, page: 2, pageSize: 100 });
    expect(second.body.data.map(({ code }) => code)).toEqual(['S2']);
  });

  it('adds up the access of several roles', async () => {
    await createRole(app, 'nurse', []);
    await allowReading(app, 'teacher', 'students', { fields: ['code'], condition: { code: 'S1' } });
    await allowReading(app, 'nurse', 'students', { fields: ['score'], condition: { code: 'S2' } });
    const agent = await createUser(app, ['teacher', 'nurse'], 'allow-use-union');
    const res = await agent.resource('students').list({ sort: ['id'] });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0]).toMatchObject({ code: 'S1', score: 10 });
    expect(res.body.data[0]).not.toHaveProperty('secret');
  });

  it('resolves the current user in a scope', async () => {
    const agent = await createUser(app, ['teacher']);
    const user = await app.db.getRepository('users').findOne({ sort: ['-id'] });
    await app.db.getRepository('students').update({ filterByTk: 2, values: { score: user.id } });
    await allowReading(app, 'teacher', 'students', { fields: ['code'], condition: { score: '{{$user.id}}' } });
    const res = await agent.resource('students').list();
    expect(res.status).toBe(200);
    expect(res.body.data.map((item) => item.code)).toEqual(['S2']);
  });

  it('hides relations of source records that are out of scope', async () => {
    const agent = await createUser(app, ['teacher']);
    await allowReading(app, 'teacher', 'students', { fields: ['code', 'courses'], condition: { code: 'S2' } });
    expect((await agent.resource('students.courses', 1).list()).status).toBe(403);
    expect((await agent.resource('students.courses', 2).list()).status).toBe(200);
  });

  it('grants new fields only when allowNewFields is on, and never foreign keys', async () => {
    await allowReading(app, 'teacher', 'students', { fields: ['code'] });
    await allowReading(app, 'teacher', 'persons', { fields: ['name'], allowNewFields: true });
    const fields = app.db.getRepository('fields');
    for (const collectionName of ['students', 'persons']) {
      await fields.create({ context: {}, values: { collectionName, name: 'extra', type: 'string' } });
    }
    await fields.create({
      context: {},
      values: { collectionName: 'persons', name: 'boss', type: 'belongsTo', target: 'persons', foreignKey: 'bossId' },
    });
    const read = async (collectionName: string) =>
      (await app.db.getRepository(RULE_COLLECTION).findOne({ filter: { collectionName } })).get('fields');
    expect(await read('students')).toEqual(['code']);
    expect(await read('persons')).toEqual(['name', 'extra', 'boss']);

    await fields.destroy({ filter: { collectionName: 'persons', name: 'extra' }, individualHooks: true, context: {} });
    expect(await read('persons')).toEqual(['name', 'boss']);
  });

  it('rejects invalid rules', async () => {
    await expect(allowReading(app, 'teacher', 'students', { fields: 'code' })).rejects.toThrow();
    await expect(allowReading(app, 'teacher', 'students', { fields: null })).rejects.toThrow();
    await expect(allowReading(app, 'teacher', 'students', { fields: [], maxPageSize: 0 })).rejects.toThrow();
  });

  it('denies reads when rules are corrupt, except for root', async () => {
    const agent = await createUser(app, ['teacher']);
    const root = await app
      .agent()
      .login(await app.db.getRepository('users').findOne({ filter: { 'roles.name': 'root' } }));
    await allowReading(app, 'teacher', 'students', { fields: ['code'] });
    await app.db
      .getModel(RULE_COLLECTION)
      .update({ fields: { broken: true } }, { where: { collectionName: 'students' }, hooks: false });
    await getPlugin(app).store.reload();
    expect((await agent.resource('students').list()).status).toBe(403);
    expect((await agent.resource('persons').list()).status).toBe(200);
    expect((await root.resource('students').list()).status).toBe(200);

    vi.spyOn(app.db, 'getRepository').mockImplementationOnce(() => {
      throw new Error('database is down');
    });
    await getPlugin(app).store.reload();
    expect((await agent.resource('persons').list()).status).toBe(403);
    expect((await root.resource('persons').list()).status).toBe(200);
    expect((await root.resource('applicationPlugins').list()).status).toBe(200);
  });

  it('only lets administrators change rules', async () => {
    const agent = await createUser(app, ['teacher']);
    const res = await agent.resource(RULE_COLLECTION).create({
      values: { title: 'x', collectionName: 'students', actions: ['list'], fields: ['secret'], roles: ['teacher'] },
    });
    expect(res.status).toBe(403);
    expect((await agent.resource(RULE_COLLECTION).list()).status).toBe(403);
  });

  it('forgets the rules of a deleted role', async () => {
    await allowReading(app, 'teacher', 'students', { fields: ['code'] });
    expect(getPlugin(app).store.rulesOf('main', 'teacher', 'students')).toHaveLength(1);
    await app.db.getRepository('roles').destroy({ filterByTk: 'teacher' });
    expect(getPlugin(app).store.rulesOf('main', 'teacher', 'students')).toEqual([]);
  });

  it('loads the rules on restart', async () => {
    await allowReading(app, 'teacher', 'students', { fields: ['code'] });
    getPlugin(app).store['byTarget'].clear();
    await app.emitAsync('afterStart', app, {});
    expect(getPlugin(app).store.rulesOf('main', 'teacher', 'students')).toHaveLength(1);
  });

  describe('deny rules', () => {
    const allow = (fields = ['code', 'score', 'notes']) => allowReading(app, 'teacher', 'students', { fields });
    const deny = (values: Record<string, unknown>, roles = ['teacher']) =>
      createRule(app, roles, { effect: 'deny', collectionName: 'students', actions: ['list'], ...values });
    const codes = async (agent, params = {}) => {
      const res = await agent.resource('students').list({ sort: ['id'], ...params });
      return res.status === 200 ? res.body.data.map((item) => item.code) : res.status;
    };

    beforeEach(() => app.db.getRepository('students').create({ values: [{ code: 'S3', score: null }] }));

    it('hides matching records and keeps records with an empty value', async () => {
      const agent = await createUser(app, ['teacher']);
      await allow();
      await deny({ condition: { score: { $gt: 15 } } });
      expect(await codes(agent)).toEqual(['S1', 'S3']);
      expect((await agent.resource('students').list()).body.meta.count).toBe(2);
      // The rule covers list only.
      expect((await agent.resource('students').get({ filterByTk: 2 })).body.data.code).toBe('S2');
    });

    it('checks conditions on relations with several records', async () => {
      const agent = await createUser(app, ['teacher']);
      await allow();
      // S1 also has a note that does not match.
      await deny({ condition: { 'notes.body': 'Hidden' } });
      expect(await codes(agent)).toEqual(['S2', 'S3']);
    });

    it('checks conditions on nested relations and on the current user', async () => {
      const agent = await createUser(app, ['teacher']);
      const user = await app.db.getRepository('users').findOne({ sort: ['-id'] });
      await app.db.getRepository('students').update({ filterByTk: 2, values: { score: user.id } });
      await allow();
      await deny({ condition: { $or: [{ score: '{{$user.id}}' }, { 'notes.author.name': 'Author' }] } });
      expect(await codes(agent)).toEqual(['S3']);
    });

    it('applies to a user even when another role allows the record', async () => {
      await createRole(app, 'nurse', []);
      const agent = await createUser(app, ['teacher', 'nurse'], 'allow-use-union');
      await allow();
      await deny({ condition: { code: 'S1' } }, ['nurse']);
      expect(await codes(agent)).toEqual(['S2', 'S3']);
    });

    it('limits the built-in permission of a role that has no allow rule', async () => {
      const agent = await createUser(app, ['teacher']);
      await deny({ fields: ['secret'] });
      const res = await agent.resource('students').list({ sort: ['id'] });
      expect(res.body.data[0]).toMatchObject({ code: 'S1', score: 10 });
      expect(res.body.data[0]).not.toHaveProperty('secret');
      expect((await agent.resource('students').list({ fields: ['secret'] })).status).toBe(403);
    });

    it('also hides related records, in aggregates too', async () => {
      const agent = await createUser(app, ['teacher']);
      await allow(['code', 'person']);
      await deny({ collectionName: 'persons', actions: ['get', 'list'], condition: { name: 'Dara' } });
      const res = await agent.resource('students').list({ sort: ['id'], appends: ['person'] });
      expect(res.body.data.map((item) => item.person?.name ?? null)).toEqual([null, 'Hidden Sok', null]);
      const query = await agent
        .resource('persons')
        .query({ values: { measures: [{ field: ['name'], aggregation: 'count', alias: 'n' }] } });
      expect(Number(query.body.data[0].n)).toBe(2);
    });

    it('cannot be tested through the operator it uses', async () => {
      const agent = await createUser(app, ['teacher']);
      await allow();
      const rule = await deny({ condition: { code: 'S1' } });
      expect(await codes(agent, { filter: { id: { $deniedByRule: String(rule.get('id')) } } })).toBe(400);
    });

    it('can be disabled, while a disabled allow rule keeps the collection closed', async () => {
      const agent = await createUser(app, ['teacher']);
      const rule = await deny({ condition: null });
      expect(await codes(agent)).toBe(403);
      await rule.update({ enabled: false });
      expect(await codes(agent)).toHaveLength(3);
      await (await allow()).update({ enabled: false });
      expect(await codes(agent)).toBe(403);
    });
  });

  it('shares one rule between roles and applies edits at once', async () => {
    await createRole(app, 'nurse', []);
    const agents = [await createUser(app, ['teacher']), await createUser(app, ['nurse'])];
    const rule = await createRule(app, ['teacher', 'nurse'], {
      collectionName: 'students',
      actions: ['list'],
      fields: ['code'],
      condition: { code: 'S1' },
    });
    for (const agent of agents) {
      expect((await agent.resource('students').list()).body.data.map((item) => item.code)).toEqual(['S1']);
    }
    await rule.update({ condition: { code: 'S2' } });
    for (const agent of agents) {
      expect((await agent.resource('students').list()).body.data.map((item) => item.code)).toEqual(['S2']);
    }
    await app.db
      .getRepository(RULE_COLLECTION)
      .update({ filterByTk: rule.get('id') as string, values: { roles: ['nurse'] } });
    expect((await agents[1].resource('students').list()).status).toBe(200);
    expect((await agents[0].resource('students').list()).body.data).toHaveLength(2);
  });
});
