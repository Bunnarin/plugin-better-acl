import type { MockServer } from '@nocobase/test';
import { createApp, createRole, createRule, createSchool } from './helpers';

describe('conditions on variables', () => {
  let app: MockServer;

  const login = async (roles: string[], facultyId?: number) => {
    const user = await app.db.getRepository('users').create({ values: { roles, faculty: facultyId } });
    return app.agent().login(user);
  };
  const codes = async (agent) => {
    const res = await agent.resource('students').list({ sort: ['id'] });
    return res.status === 200 ? res.body.data.map(({ code }) => code) : res.status;
  };
  const allow = (condition: object, values = {}) =>
    createRule(app, 'teacher', {
      collectionName: 'students',
      actions: ['list'],
      fields: ['code'],
      condition,
      ...values,
    });

  beforeEach(async () => {
    app = await createApp();
    await createSchool(app);
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: 'faculties',
        fields: [
          { name: 'id', type: 'bigInt', primaryKey: true, autoIncrement: true },
          { name: 'name', type: 'string' },
        ],
      },
    });
    await app.db.getRepository('collections.fields', 'users').create({
      context: {},
      values: { name: 'faculty', type: 'belongsTo', target: 'faculties', foreignKey: 'facultyId' },
    });
    await app.db.getRepository('faculties').create({ values: [{ name: 'Science' }, { name: 'Arts' }] });
    await createRole(app, 'teacher');
  });

  afterEach(() => app.destroy());

  it('shows different records depending on the user', async () => {
    await allow({ $and: [{ '{{$user.faculty.id}}': { $eq: 1 } }, { code: { $eq: 'S1' } }] });
    await allow({ '{{$user.faculty.name}}': { $includes: 'Art' }, code: 'S2' });
    expect(await codes(await login(['teacher'], 1))).toEqual(['S1']);
    expect(await codes(await login(['teacher'], 2))).toEqual(['S2']);
    expect(await codes(await login(['teacher']))).toEqual([]);
  });

  it('works inside "or", with variables on both sides and with empty values', async () => {
    await allow({ $or: [{ '{{$user.faculty.id}}': { $empty: true } }, { code: 'S1' }] });
    expect(await codes(await login(['teacher'], 1))).toEqual(['S1']);
    expect(await codes(await login(['teacher']))).toEqual(['S1', 'S2']);
    await allow({ '{{$user.facultyId}}': { $eq: '{{$user.faculty.id}}' } });
    expect(await codes(await login(['teacher'], 1))).toEqual(['S1', 'S2']);
  });

  it('works in deny rules and for writes', async () => {
    const rule = { collectionName: 'students', effect: 'deny', actions: ['list', 'create'], title: 'Not for Arts' };
    await createRule(app, 'teacher', { ...rule, condition: { '{{$user.faculty.id}}': { $eq: 2 }, code: 'S1' } });
    const science = await login(['teacher'], 1);
    const arts = await login(['teacher'], 2);
    expect(await codes(science)).toEqual(['S1', 'S2']);
    expect(await codes(arts)).toEqual(['S2']);
    const create = (agent) => agent.resource('students').create({ values: { code: 'S1' } });
    expect((await create(arts)).body.errors[0].message).toBe('Not for Arts');
    expect((await create(science)).status).toBe(200);
    expect(await app.db.getRepository('students').count()).toBe(3);
  });

  it('tests the current role', async () => {
    await createRole(app, 'assistant');
    await allow({ '{{$nRole}}': { $eq: 'teacher' }, code: 'S1' }, { roles: ['teacher', 'assistant'] });
    await allow({ '{{$nRole}}': { $in: ['assistant'] }, code: 'S2' }, { roles: ['teacher', 'assistant'] });
    expect(await codes(await login(['teacher']))).toEqual(['S1']);
    expect(await codes(await login(['assistant']))).toEqual(['S2']);
  });

  it('tests variables and secrets, on both sides', async () => {
    app.environment.setVariable('CAMPUS', 'North');
    app.environment.setVariable('FIRST', 'S1', { isSecret: true });
    await allow({ '{{$env.CAMPUS}}': { $eq: 'North' }, code: { $eq: '{{$env.FIRST}}' } });
    const agent = await login(['teacher']);
    expect(await codes(agent)).toEqual(['S1']);
    app.environment.setVariable('CAMPUS', 'South');
    expect(await codes(agent)).toEqual([]);
    app.environment.setVariable('CAMPUS', 'North');
    app.environment.removeVariable('FIRST');
    expect(await codes(agent)).toEqual([]);
    app.environment.setVariable('FIRST', 'S1');
    await allow({});
    await allow({ code: '{{$env.FIRST}}' }, { effect: 'deny', fields: null });
    expect(await codes(agent)).toEqual(['S2']);
    app.environment.removeVariable('FIRST');
    expect(await codes(agent)).toEqual([]);
  });

  it('fails closed when the user field does not exist', async () => {
    const agent = await login(['teacher'], 1);
    await allow({ $or: [{ '{{$user.gone}}': { $eq: 1 } }] });
    expect(await codes(agent)).toEqual([]);
    await allow({});
    expect(await codes(agent)).toEqual(['S1', 'S2']);
    await allow({ '{{$user.gone}}': { $ne: 1 } }, { effect: 'deny', fields: null });
    expect(await codes(agent)).toEqual([]);
  });

  it('cannot be faked in a request filter', async () => {
    await allow({ code: 'S1' });
    const agent = await login(['teacher'], 1);
    const res = await agent.resource('students').list({ filter: { id: { $variableCondition: 'x' } } });
    expect(res.status).toBe(400);
  });
});
