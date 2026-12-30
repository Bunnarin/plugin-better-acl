import type { MockServer } from '@nocobase/test';
import { createApp, createRole, createRule, createSchool, createUser } from './helpers';

/** The same action as in @bunnarin/plugin-action-bulk-api. */
function addBulkUpdate(app: MockServer) {
  app.acl.actionAlias.set('bulkUpdate', 'update');
  app.resourceManager.registerActionHandler('bulkUpdate', async (ctx, next) => {
    ctx.body = await ctx.db
      .getRepository(ctx.action.resourceName)
      .update({ ...ctx.action.params, context: ctx } as never);
    await next();
  });
}

describe('write rules', () => {
  let app: MockServer;
  let agent: any;

  const find = (collection: string, filterByTk: number, appends: string[] = []) =>
    app.db.getRepository(collection).findOne({ filterByTk, appends });
  const count = (collection: string) => app.db.getRepository(collection).count();
  const rule = (collectionName: string, values: Record<string, unknown>) =>
    createRule(app, 'teacher', { collectionName, ...values });
  const students = () => agent.resource('students');
  const FIELDS = ['code', 'score', 'person', 'notes', 'courses'];

  beforeEach(async () => {
    app = await createApp();
    await createSchool(app);
    await createRole(app, 'teacher');
    addBulkUpdate(app);
    agent = await createUser(app, ['teacher']);
    await rule('students', { actions: ['get', 'list'], fields: [...FIELDS] });
  });

  afterEach(() => app.destroy());

  it('allows nothing that the rules do not mention', async () => {
    expect((await students().create({ values: { code: 'S3' } })).status).toBe(403);
    expect((await students().update({ filterByTk: 1, values: { code: 'X' } })).status).toBe(403);
    expect((await students().destroy({ filterByTk: 1 })).status).toBe(403);
    expect(await count('students')).toBe(2);
  });

  describe('fields', () => {
    beforeEach(() => rule('students', { actions: ['create', 'update'], fields: ['code', 'score'] }));

    it('rejects fields that are not permitted and names them', async () => {
      const res = await students().update({ filterByTk: 1, values: { code: 'X', secret: 'new' } });
      expect(res.status).toBe(403);
      expect(res.body.errors[0]).toMatchObject({ code: 'FIELDS_NOT_ALLOWED', fields: ['secret'] });
      expect((await students().create({ values: { code: 'S3', secret: 'x' } })).status).toBe(403);
      expect((await find('students', 1)).get('code')).toBe('S1');
      expect(await count('students')).toBe(2);
    });

    it('ignores fields that do not exist', async () => {
      const res = await students().update({ filterByTk: 1, values: { code: 'X', ghost: 1 } });
      expect(res.status).toBe(200);
      expect((await find('students', 1)).get('code')).toBe('X');
    });

    it('accepts unchanged form data for readable fields only', async () => {
      const form = {
        id: 1,
        code: 'X',
        score: '10',
        person: { id: 1, name: 'Dara' },
        courses: [{ id: 1 }, { id: 2 }],
        notes: [{ body: 'open' }],
      };
      expect((await students().update({ filterByTk: 1, values: form })).status).toBe(200);
      const student = await find('students', 1, ['courses', 'notes']);
      expect(student.get('code')).toBe('X');
      expect(student.get('courses')).toHaveLength(2);
      expect(student.get('notes')).toHaveLength(2);
      expect((await students().update({ filterByTk: 1, values: { person: { id: 2 } } })).status).toBe(403);
      // Matching a hidden value must look the same as not matching it.
      expect((await students().update({ filterByTk: 1, values: { secret: 's1' } })).status).toBe(403);
      expect((await students().update({ filterByTk: 1, values: { secret: 'no' } })).status).toBe(403);
    });

    it('blocks foreign keys', async () => {
      expect((await students().update({ filterByTk: 1, values: { personId: 2 } })).status).toBe(403);
      expect((await students().create({ values: { code: 'S3', personId: 2 } })).status).toBe(403);
    });

    it('returns readable fields only', async () => {
      const res = await students().create({ values: { code: 'S3', score: 1 } });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ code: 'S3', score: 1 });
      expect(res.body.data).not.toHaveProperty('secret');
      expect(res.body.data).not.toHaveProperty('personId');
    });

    it('checks field rules against each record', async () => {
      await rule('students', {
        effect: 'deny',
        title: 'Scores are final',
        actions: ['update'],
        fields: ['score'],
        condition: { code: 'S1' },
      });
      const res = await students().update({ filterByTk: 1, values: { score: 11 } });
      expect(res.status).toBe(403);
      expect(res.body.errors[0]).toMatchObject({
        code: 'DENIED_BY_RULE',
        message: 'Scores are final',
        fields: ['score'],
        ruleId: expect.any(String),
      });
      expect((await students().update({ filterByTk: 1, values: { score: 10, code: 'S1b' } })).status).toBe(200);
      expect((await students().update({ filterByTk: 2, values: { score: 11 } })).status).toBe(200);
    });
  });

  describe('records', () => {
    beforeEach(async () => {
      await rule('students', {
        title: 'Only low scores',
        actions: ['create', 'update', 'destroy'],
        fields: ['code', 'score'],
        condition: { score: { $lt: 15 } },
      });
    });

    it('rejects records outside the condition with the title of the rule', async () => {
      const res = await students().update({ filterByTk: 2, values: { code: 'X' } });
      expect(res.status).toBe(403);
      expect(res.body.errors[0].message).toBe('Only low scores');
      expect((await students().destroy({ filterByTk: 2 })).status).toBe(403);
      expect((await students().update({ filterByTk: 99, values: { code: 'X' } })).status).toBe(403);
      expect((await students().destroy({ filterByTk: 1 })).status).toBe(200);
      expect(await count('students')).toBe(1);
    });

    it('lets an update move a record out of the condition', async () => {
      expect((await students().update({ filterByTk: 1, values: { score: 50 } })).status).toBe(200);
      expect((await students().update({ filterByTk: 1, values: { score: 10 } })).status).toBe(403);
    });

    it('rolls back a new record that does not match', async () => {
      const res = await students().create({ values: { code: 'S3', score: 50 } });
      expect(res.status).toBe(403);
      expect(res.body.errors[0].message).toBe('Only low scores');
      expect(await count('students')).toBe(2);
      expect((await students().create({ values: { code: 'S3', score: 5 } })).status).toBe(200);
      const many = await students().create({
        values: [
          { code: 'S4', score: 5 },
          { code: 'S5', score: 50 },
        ],
      });
      expect(many.status).toBe(403);
      expect(await count('students')).toBe(3);
    });

    it.each(['update', 'bulkUpdate'])('rejects a whole array when one record is not permitted: %s', async (action) => {
      // The update action requires a filter, which core then ignores for arrays.
      const run = (values) => students()[action]({ values, filter: { id: 1 } });
      expect(
        (
          await run([
            { id: 1, code: 'X1' },
            { id: 2, code: 'X2' },
          ])
        ).status,
      ).toBe(403);
      expect((await find('students', 1)).get('code')).toBe('S1');
      expect((await run([{ id: 1, secret: 'x' }])).status).toBe(403);
      expect((await run([{ id: 1, code: 'X1' }])).status).toBe(200);
      expect((await find('students', 1)).get('code')).toBe('X1');
    });

    it('limits one field further with a second allow rule', async () => {
      await app.db.getRepository('betterAclRules').destroy({ filter: { collectionName: 'students' } });
      await rule('students', { actions: ['get', 'list'], fields: ['code', 'score'] });
      await rule('students', { actions: ['update'], fields: ['score'] });
      await rule('students', { title: 'Code of S1 only', actions: ['update'], fields: ['code'], condition: { id: 1 } });
      expect((await students().update({ filterByTk: 2, values: { score: 12 } })).status).toBe(200);
      expect((await students().update({ filterByTk: 1, values: { score: 12, code: 'A' } })).status).toBe(200);
      expect((await students().update({ filterByTk: 2, values: { score: 13, code: 'B' } })).status).toBe(403);
      // A form sends the unchanged code as well.
      expect((await students().update({ filterByTk: 2, values: { score: 13, code: 'S2' } })).status).toBe(200);
    });

    it('rejects a bulk request by filter or keys as a whole', async () => {
      expect((await students().update({ filter: { id: { $gt: 0 } }, values: { code: 'X' } })).status).toBe(403);
      expect((await students().update({ forceUpdate: true, values: { code: 'X' } })).status).toBe(403);
      expect((await students().destroy({ filterByTk: [1, 2] })).status).toBe(403);
      expect((await students().destroy({ filter: { id: { $gt: 0 } } })).status).toBe(403);
      expect(await count('students')).toBe(2);
      expect((await students().update({ filter: { code: 'S1' }, values: { code: 'X' } })).status).toBe(200);
      expect((await students().update({ filter: { secret: 's1' }, values: { code: 'Y' } })).status).toBe(403);
      expect((await students().destroy({ filter: { code: 'none' } })).status).toBe(200);
      expect(await count('students')).toBe(2);
    });

    it('checks updateOrCreate and firstOrCreate', async () => {
      const save = (values, action = 'updateOrCreate') => students()[action]({ filterKeys: ['code'], values });
      expect((await save({ code: 'S1', score: 11 })).status).toBe(200);
      expect((await find('students', 1)).get('score')).toBe(11);
      expect((await save({ code: 'S2', score: 11 })).status).toBe(403);
      expect((await save({ code: 'S9', score: 99 })).status).toBe(403);
      expect((await save({ code: 'S9', secret: 'x' })).status).toBe(403);
      expect(await count('students')).toBe(2);
      const first = await save({ code: 'S2' }, 'firstOrCreate');
      expect(first.status).toBe(200);
      expect(first.body.data).not.toHaveProperty('secret');
      expect((await save({ code: 'S9', score: 1 }, 'firstOrCreate')).status).toBe(200);
      expect(await count('students')).toBe(3);
    });

    it('does not affect internal repository calls', async () => {
      await app.db.getRepository('students').create({ values: { code: 'S3', score: 99, secret: 'x' } });
      await app.db.getRepository('students').update({ filterByTk: 2, values: { secret: 'x' } });
      expect(await count('students')).toBe(3);
    });
  });

  describe('relations', () => {
    const link = (path: string, id: number, relation: string, action: string, values?: unknown) =>
      agent.resource(`${path}.${relation}`, id)[action]({ values });

    beforeEach(async () => {
      await rule('students', { actions: ['create', 'update'], fields: FIELDS });
      await rule('persons', { actions: ['get', 'list'], fields: ['name', 'secret'], condition: { name: 'Dara' } });
      await rule('notes', { actions: ['get', 'list'], fields: ['body'], condition: { body: 'open' } });
      await rule('courses', { actions: ['get', 'list'], fields: ['title'] });
    });

    it('links readable records when there is no rule for linking', async () => {
      await app.db.getRepository('students').create({ values: { code: 'S3' } });
      expect((await students().update({ filterByTk: 3, values: { person: { id: 2 } } })).status).toBe(403);
      expect((await students().update({ filterByTk: 3, values: { person: 2 } })).status).toBe(403);
      expect((await students().create({ values: { code: 'S4', person: { id: 2 } } })).status).toBe(403);
      expect((await students().update({ filterByTk: 3, values: { person: { id: 1 } } })).status).toBe(200);
      expect((await find('students', 3)).get('personId')).toBe(1);
    });

    it('controls many-to-many links with the rules of the link collection', async () => {
      await rule('enrolments', { title: 'Join Maths', actions: ['create'], fields: [], condition: { courseId: 1 } });
      await rule('enrolments', { title: 'Leave Hidden', actions: ['destroy'], condition: { courseId: 2 } });
      const join = [
        (id: number) => link('students', 2, 'courses', 'add', [id]),
        (id: number) => link('students', 2, 'courses', 'set', [id]),
        (id: number) => link('students', 2, 'courses', 'toggle', [id]),
        (id: number) => students().update({ filterByTk: 2, values: { courses: [{ id }] } }),
      ];
      for (const run of join) {
        const res = await run(2);
        expect(res.status).toBe(403);
        expect(res.body.errors[0].message).toBe('Join Maths');
      }
      expect((await find('students', 2, ['courses'])).get('courses')).toHaveLength(0);
      const leave = [
        () => link('students', 1, 'courses', 'remove', [1]),
        () => link('students', 1, 'courses', 'set', [2]),
        () => link('students', 1, 'courses', 'toggle', [1]),
        () => students().update({ filterByTk: 1, values: { courses: [2] } }),
        () => students().update({ filterByTk: 1, values: { courses: [] } }),
      ];
      for (const run of leave) {
        const res = await run();
        expect(res.status).toBe(403);
        expect(res.body.errors[0].message).toBe('Leave Hidden');
      }
      expect((await find('students', 1, ['courses'])).get('courses')).toHaveLength(2);
      expect((await join[0](1)).status).toBe(200);
      expect((await students().update({ filterByTk: 1, values: { courses: [{ id: 1 }] } })).status).toBe(200);
      expect((await find('students', 1, ['courses'])).get('courses')).toHaveLength(1);
      expect((await find('students', 2, ['courses'])).get('courses')).toHaveLength(1);
    });

    it('links freely when the link collection only has a deny rule that does not match', async () => {
      await rule('enrolments', { title: 'Closed', effect: 'deny', actions: ['create', 'destroy'] });
      expect((await link('students', 2, 'courses', 'add', [1])).body.errors[0].message).toBe('Closed');
      expect((await link('students', 1, 'courses', 'remove', [1])).body.errors[0].message).toBe('Closed');
      await createRule(app, 'teacher', { collectionName: 'enrolments', effect: 'deny', actions: ['update'] });
      await app.db.getRepository('betterAclRules').destroy({ filter: { title: 'Closed' } });
      expect((await link('students', 2, 'courses', 'add', [1])).status).toBe(200);
      expect((await link('students', 2, 'courses', 'remove', [1])).status).toBe(200);
    });

    it('applies deny rules on the foreign key of the related record', async () => {
      await rule('notes', { title: 'Keep notes', effect: 'deny', actions: ['update'], fields: ['studentId'] });
      expect((await link('students', 2, 'notes', 'add', [1])).body.errors[0].message).toBe('Keep notes');
      expect((await students().update({ filterByTk: 1, values: { notes: [] } })).status).toBe(403);
      expect((await students().update({ filterByTk: 1, values: { notes: [1], score: 11 } })).status).toBe(200);
    });

    it('needs permission for the relation field on the source', async () => {
      await rule('students', { effect: 'deny', title: 'Closed', actions: ['update'], fields: ['courses'] });
      expect((await link('students', 2, 'courses', 'add', [1])).body.errors[0].message).toBe('Closed');
      expect((await students().update({ filterByTk: 2, values: { courses: [1] } })).body.errors[0].message).toBe(
        'Closed',
      );
    });

    it('keeps related records that the user cannot see', async () => {
      // The second note is hidden, so a form shows and submits only the first.
      const shown = await students().get({ filterByTk: 1, appends: ['notes'] });
      expect(shown.body.data.notes).toHaveLength(1);
      const values = { code: 'X', notes: shown.body.data.notes, person: null };
      expect((await students().update({ filterByTk: 1, values: { ...values, person: { id: 1 } } })).status).toBe(200);
      expect((await students().update({ filterByTk: 2, values: { person: null } })).status).toBe(200);
      expect((await students().update({ filterByTk: 1, values: { notes: [] } })).status).toBe(200);
      const student = await find('students', 1, ['notes']);
      expect((student.get('notes') as { id: number }[]).map((item) => item.id)).toEqual([2]);
      expect((await find('students', 2, ['person'])).get('person')).toMatchObject({ name: 'Hidden Sok' });
      expect((await link('students', 1, 'notes', 'remove', [2])).status).toBe(403);
    });

    it('checks nested records against the rules of their own collection', async () => {
      const save = (person: unknown, updateAssociationValues = ['person']) =>
        students().update({ filterByTk: 1, updateAssociationValues, values: { person } });
      expect((await save({ id: 1, name: 'New' })).status).toBe(403);
      expect((await save({ id: 1, name: 'Dara' })).status).toBe(200);
      expect((await save({ name: 'New' })).status).toBe(403);
      // Without nested editing the name is only what the form displays.
      expect((await save({ id: 1, name: 'New' }, [])).status).toBe(200);
      expect((await find('persons', 1)).get('name')).toBe('Dara');

      await rule('persons', {
        title: 'Short names',
        actions: ['create', 'update'],
        fields: ['name'],
        condition: { name: { $notIncludes: 'Long' } },
      });
      expect((await save({ id: 1, name: 'New', secret: 'x' })).status).toBe(403);
      expect((await save({ id: 1, name: 'Dara', secret: 'p1' })).status).toBe(200);
      const persons = await count('persons');
      expect((await save({ name: 'Long name' })).status).toBe(403);
      expect(
        (
          await students().create({
            updateAssociationValues: ['person'],
            values: { code: 'S3', person: { name: 'Long name' } },
          })
        ).status,
      ).toBe(403);
      expect(await count('persons')).toBe(persons);
      expect(await count('students')).toBe(2);
      expect((await save({ name: 'Short' })).status).toBe(200);
      expect(await count('persons')).toBe(persons + 1);
    });

    it('checks new related records in a bulk update before it starts', async () => {
      await rule('persons', { actions: ['create'], fields: ['name'], condition: { name: { $ne: 'x' } } });
      const persons = await count('persons');
      const res = await students().bulkUpdate({
        updateAssociationValues: ['person'],
        values: [{ id: 1, person: { name: 'x' } }],
      });
      expect(res.status).toBe(400);
      expect(await count('persons')).toBe(persons);
    });

    it('checks records created through a relation', async () => {
      await rule('notes', {
        title: 'No spam',
        actions: ['create'],
        fields: ['body'],
        condition: { body: { $ne: 'spam' } },
      });
      await rule('courses', {
        title: 'No drafts',
        actions: ['create'],
        fields: ['title'],
        condition: { title: { $ne: 'draft' } },
      });
      const notes = await count('notes');
      const courses = await count('courses');
      expect((await link('students', 1, 'notes', 'create', { body: 'spam' })).status).toBe(403);
      expect((await link('students', 1, 'courses', 'create', { title: 'draft' })).status).toBe(403);
      expect(await count('notes')).toBe(notes);
      expect(await count('courses')).toBe(courses);
      expect((await link('students', 1, 'notes', 'create', { body: 'fine' })).status).toBe(200);
      expect((await link('students', 1, 'courses', 'create', { title: 'fine' })).status).toBe(200);
      await rule('enrolments', { title: 'Join S1', actions: ['create'], fields: [], condition: { studentId: 1 } });
      expect((await link('students', 2, 'courses', 'create', { title: 'other' })).status).toBe(403);
      expect((await link('students', 1, 'courses', 'create', { title: 'other' })).status).toBe(200);
      expect(await count('courses')).toBe(courses + 2);
      const create = (values) => students().create({ values: { code: 'S3', ...values } });
      expect((await create({ courses: [1] })).status).toBe(403);
      expect((await create({})).status).toBe(200);
      expect(await count('students')).toBe(3);
    });
  });
});

describe('without rules', () => {
  it('shows why array updates need the check: core ignores the built-in scope', async () => {
    const app = await createApp();
    addBulkUpdate(app);
    await createSchool(app);
    await createRole(app, 'clerk', []);
    const scope = await app.db.getRepository('dataSourcesRolesResourcesScopes').create({
      values: { key: 'low', name: 'low', resourceName: 'students', scope: { score: { $lt: 15 } } },
    });
    await app.db.getRepository('roles.resources', 'clerk').create({
      values: {
        name: 'students',
        usingActionsConfig: true,
        actions: [{ name: 'update', fields: ['id', 'code'], scope: scope.get('id') }],
      },
    });
    const agent = await createUser(app, ['clerk']);
    await agent.resource('students').update({ filterByTk: 2, values: { code: 'X' } });
    expect((await app.db.getRepository('students').findOne({ filterByTk: 2 })).get('code')).toBe('S2');
    await agent.resource('students').update({ filter: { id: 1 }, values: [{ id: 2, code: 'X' }] });
    expect((await app.db.getRepository('students').findOne({ filterByTk: 2 })).get('code')).toBe('X');
    await agent.resource('students').bulkUpdate({ values: [{ id: 2, secret: 'stolen' }] });
    expect((await app.db.getRepository('students').findOne({ filterByTk: 2 })).get('secret')).toBe('stolen');
    await app.destroy();
  });
});
