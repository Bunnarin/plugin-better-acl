import type { MockServer } from '@nocobase/test';
import { createApp, createRole, createSchool, createUser, allowReading } from './helpers';

const visible = { name: { $notIncludes: 'Hidden' } };

describe('read policies', () => {
  let app: MockServer;
  let agent: any;

  const list = (params = {}, resource = 'students') => agent.resource(resource).list({ sort: ['id'], ...params });

  beforeAll(async () => {
    app = await createApp();
    await createSchool(app);
    await createRole(app, 'teacher');
    agent = await createUser(app, ['teacher']);
    await allowReading(app, 'teacher', 'students', {
      fields: ['code', 'score', 'person', 'badge', 'notes', 'courses'],
    });
    await allowReading(app, 'teacher', 'persons', { fields: ['name'], condition: visible });
    await allowReading(app, 'teacher', 'badges', { fields: ['code'], condition: { code: { $ne: 'Hidden' } } });
    await allowReading(app, 'teacher', 'notes', { fields: ['body', 'author'], condition: { body: { $ne: 'Hidden' } } });
    await allowReading(app, 'teacher', 'courses', { fields: ['title'], condition: { title: { $ne: 'Hidden' } } });
  });

  afterAll(() => app.destroy());

  describe('fields', () => {
    it('returns only the allowed fields by default', async () => {
      const res = await list();
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(
        Object.keys(res.body.data[0])
          .filter((key) => key !== 'allowedActions')
          .sort(),
      ).toEqual(['code', 'id', 'score']);
    });

    it('rejects a forbidden field, on list and get', async () => {
      expect((await list({ fields: ['id', 'secret'] })).status).toBe(403);
      expect((await agent.resource('students').get({ filterByTk: 1, fields: ['secret'] })).status).toBe(403);
    });

    it('rejects a foreign key that is not allowed', async () => {
      expect((await list({ fields: ['id', 'personId'] })).status).toBe(403);
    });

    it('drops fields that do not exist', async () => {
      const res = await list({ fields: ['id', 'code', 'ghost', 'person.ghost', 'ghost.name'] });
      expect(res.status).toBe(200);
      expect(res.body.data[0]).toMatchObject({ id: 1, code: 'S1' });
      expect(res.body.data[0]).not.toHaveProperty('ghost');
    });

    it('does not fall back to every field when only missing fields are requested', async () => {
      const res = await list({ fields: ['ghost'] });
      expect(res.status).toBe(200);
      expect(res.body.data[0]).not.toHaveProperty('secret');
      expect(res.body.data[0]).not.toHaveProperty('code');
    });

    it('supports except', async () => {
      const res = await list({ except: ['score'] });
      expect(res.body.data[0].code).toBe('S1');
      expect(res.body.data[0]).not.toHaveProperty('score');
      expect(res.body.data[0]).not.toHaveProperty('secret');
    });
  });

  describe('appends', () => {
    it('applies the fields and scope of the target for every relation type', async () => {
      const res = await list({ appends: ['person', 'badge', 'notes', 'courses'] });
      expect(res.status).toBe(200);
      const [first, second] = res.body.data;
      expect(first.person).toEqual({ id: 1, name: 'Dara' });
      expect(first.badge).toMatchObject({ code: 'B1' });
      expect(first.notes.map((item) => item.body)).toEqual(['open']);
      expect(first.courses.map((item) => item.title)).toEqual(['Maths']);
      expect(second.person).toBeNull();
      expect(second.badge).toBeNull();
      expect(second.notes).toEqual([]);
      expect(second.courses).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain('secret');
      expect(JSON.stringify(res.body)).not.toContain('Hidden');
    });

    it('applies them on get as well', async () => {
      const res = await agent.resource('students').get({ filterByTk: 2, appends: ['person'] });
      expect(res.status).toBe(200);
      expect(res.body.data.person).toBeNull();
    });

    it('applies them to nested relations', async () => {
      const res = await list({ appends: ['notes', 'notes.author'] });
      expect(res.status).toBe(200);
      expect(res.body.data[0].notes).toHaveLength(1);
      expect(res.body.data[0].notes[0].author).toEqual({ id: expect.anything(), name: 'Author' });
    });

    it('returns only the projected fields and no join keys', async () => {
      const res = await list({ appends: ['person'], fields: ['id', 'person.name'] });
      expect(res.status).toBe(200);
      const { allowedActions, ...row } = res.body.data[0];
      expect(row).toEqual({ id: 1, person: { name: 'Dara' } });
    });

    it('projects to-many relations without exposing their join keys', async () => {
      const res = await list({ appends: ['notes'], fields: ['id', 'notes.body'] });
      expect(res.body.data[0].notes).toEqual([{ body: 'open' }]);
    });

    it('rejects forbidden projected fields', async () => {
      expect((await list({ appends: ['person'], fields: ['id', 'person.secret'] })).status).toBe(403);
      expect((await list({ appends: ['person.secret'] })).status).toBe(403);
      expect((await list({ appends: ['notes.author'], fields: ['notes.author.secret'] })).status).toBe(403);
    });

    it('applies the scope to association resources', async () => {
      const res = await list({}, 'students/1/courses');
      expect(res.status).toBe(200);
      expect(res.body.data.map((item) => item.title)).toEqual(['Maths']);
    });
  });

  describe('filter and sort', () => {
    it.each([
      ['plain', { secret: 's1' }],
      ['operator', { secret: { $includes: 's' } }],
      ['nested in $and and $or', { $and: [{ $or: [{ code: 'S1' }, { secret: 's1' }] }] }],
      ['nested in $not', { $not: { secret: 's1' } }],
      ['dotted relation', { 'person.secret': 'p1' }],
      ['nested relation', { person: { secret: { $includes: 'p' } } }],
      ['foreign key of a to-many target', { 'notes.studentId': 1 }],
    ])('rejects an unreadable field: %s', async (_name, filter) => {
      expect((await list({ filter })).status).toBe(403);
    });

    it.each([
      ['column comparison', { code: { $col: 'secret' } }],
      ['unknown operator', { code: { $nope: 1 } }],
      ['unknown field', { ghost: 1 }],
    ])('rejects a malformed filter: %s', async (_name, filter) => {
      expect((await list({ filter })).status).toBe(400);
    });

    it('keeps working for readable fields', async () => {
      const res = await list({ filter: { $or: [{ code: 'S2' }, { 'person.name': 'Dara' }] } });
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
    });

    it('does not match hidden related records', async () => {
      const res = await list({ filter: { 'person.name': { $includes: 'Sok' } } });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    it('rejects sorting by unreadable fields', async () => {
      expect((await list({ sort: ['-secret'] })).status).toBe(403);
      expect((await list({ sort: ['person.secret'] })).status).toBe(403);
      expect((await list({ sort: ['person.name'] })).status).toBe(403);
      expect((await list({ sort: ['-score'] })).body.data[0].code).toBe('S2');
    });

    it('rejects conditions smuggled into filterByTk', async () => {
      const res = await agent.resource('students').get({ filterByTk: { secret: 's1' } });
      expect(res.status).toBe(403);
    });
  });

  it('does not restrict root', async () => {
    const root = await app
      .agent()
      .login(await app.db.getRepository('users').findOne({ filter: { 'roles.name': 'root' } }));
    const res = await root.resource('students').list({ sort: ['id'], appends: ['person'], pageSize: 1000 });
    expect(res.status).toBe(200);
    expect(res.body.data[1]).toMatchObject({ secret: 's2', person: { secret: 'p2' } });
  });

  it('reports the policies in roles:check', async () => {
    const res = await agent.get('/roles:check');
    expect(res.status).toBe(200);
    expect(res.body.data.actions['persons:view'].fields.sort()).toEqual(['id', 'name']);
    expect(res.body.data.resources).toContain('persons');
  });
});
