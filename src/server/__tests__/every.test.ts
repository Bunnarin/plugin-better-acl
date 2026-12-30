import type { MockServer } from '@nocobase/test';
import { createApp, createRole, createRule, createSchool, createUser } from './helpers';

describe('$every', () => {
  let app: MockServer;

  beforeEach(async () => {
    app = await createApp();
    await createSchool(app);
    await createRole(app, 'teacher');
  });

  afterEach(() => app.destroy());

  /** S1 has the courses Maths and Hidden, and notes "open" (with an author) and "Hidden". S2 has neither. */
  const visible = async (condition: object, values = {}) => {
    await app.db.getRepository('betterAclRules').destroy({ filter: { title: 'x' } });
    const rule = { title: 'x', collectionName: 'students', actions: ['list'], fields: ['code'], condition, ...values };
    await createRule(app, 'teacher', rule);
    const agent = await createUser(app, ['teacher']);
    const res = await agent.resource('students').list({ sort: ['id'] });
    expect(res.status).toBe(200);
    return res.body.data.map(({ code }) => code);
  };

  it('needs all related records to match, for both kinds of to-many relations', async () => {
    await app.db.getRepository('students').create({ values: { code: 'S3', courses: [1], notes: [{ body: 'open' }] } });
    expect(await visible({ courses: { title: { $eq: 'Maths' } } })).toEqual(['S1', 'S3']);
    expect(await visible({ courses: { title: { $eq: 'Maths', $every: true } } })).toEqual(['S2', 'S3']);
    expect(await visible({ 'notes.body': { $eq: 'open', $every: true } })).toEqual(['S2', 'S3']);
    expect(await visible({ courses: { title: { $in: ['Maths', 'Hidden'], $every: true } } })).toEqual([
      'S1',
      'S2',
      'S3',
    ]);
    // No course matches at all.
    expect(await visible({ courses: { title: { $eq: 'none', $every: true } } })).toEqual(['S2']);
    expect(await visible({ courses: { title: { $eq: 'Maths', $every: false } } })).toEqual(['S1', 'S3']);
  });

  it('combines with other conditions, nested relations and deny rules', async () => {
    const every = { courses: { title: { $eq: 'Maths', $every: true } } };
    expect(await visible({ $or: [every, { code: 'S1' }] })).toEqual(['S1', 'S2']);
    expect(await visible({ ...every, code: 'S1' })).toEqual([]);
    expect(await visible({ notes: { author: { name: { $eq: 'Author', $every: true } } } })).toEqual(['S1', 'S2']);
    expect(await visible({ notes: { author: { name: { $ne: 'Author', $every: true } } } })).toEqual(['S2']);
    expect(await visible(every, { effect: 'deny', fields: null })).toEqual(['S1']);
  });

  it('fails closed for a relation that does not exist, and cannot be faked in a request', async () => {
    expect(await visible({ gone: { title: { $eq: 'a', $every: true } } })).toEqual([]);
    expect(await visible({ gone: { title: { $eq: 'a', $every: true } } }, { effect: 'deny', fields: null })).toEqual(
      [],
    );
    await visible({ code: 'S1' });
    const agent = await createUser(app, ['teacher']);
    for (const operator of ['$everyRelated', '$violatesEvery']) {
      expect((await agent.resource('students').list({ filter: { id: { [operator]: 'x' } } })).status).toBe(400);
    }
  });

  it('lets admins edit the password only of users without a higher role', async () => {
    await app.db.getRepository('collections.fields', 'roles').create({
      context: {},
      values: { name: 'higherThanAdmin', type: 'boolean' },
    });
    await createRole(app, 'office', []);
    await app.db.getRepository('roles').create({ values: { name: 'boss', higherThanAdmin: true } });
    const add = async (nickname: string, roles: string[]) =>
      (await app.db.getRepository('users').create({ values: { nickname, roles } })).get('id') as number;
    const low = await add('low', ['teacher']);
    const mixed = await add('mixed', ['teacher', 'boss']);
    const rule = { collectionName: 'users', actions: ['get', 'list', 'update'] };
    await createRule(app, 'office', { ...rule, fields: ['nickname'] });
    await createRule(app, 'office', {
      ...rule,
      actions: ['update'],
      fields: ['password'],
      condition: { roles: { higherThanAdmin: { $isFalsy: true, $every: true } } },
    });
    const admin = await createUser(app, ['office']);
    const update = async (id: number, values: object) =>
      (await admin.resource('users').update({ filterByTk: id, values })).status;
    expect(await update(low, { password: 'Secret-123' })).toBe(200);
    expect(await update(mixed, { password: 'Secret-123' })).toBe(403);
    expect(await update(mixed, { nickname: 'new' })).toBe(200);
  });

  it('works for the roles of the current user', async () => {
    const condition = { '{{$user.roles.name}}': { $eq: 'teacher', $every: true } };
    expect(await visible(condition)).toEqual(['S1', 'S2']);
    await createRole(app, 'assistant');
    const both = await createUser(app, ['teacher', 'assistant'], 'allow-use-union');
    await createRule(app, 'assistant', { collectionName: 'students', actions: ['list'], fields: ['code'], condition });
    expect((await both.resource('students').list()).body.data).toEqual([]);
  });
});
