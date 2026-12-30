import type { MockServer } from '@nocobase/test';
import type { Issue, IssueType } from '../checks';
import { RULE_COLLECTION } from '../constants';
import { createApp, createRole, createRule, createSchool, createUser, getPlugin, inherit } from './helpers';

describe('checks of the saved rules', () => {
  let app: MockServer;

  beforeAll(async () => {
    app = await createApp();
    await createSchool(app);
    for (const name of ['junior', 'senior', 'other']) {
      await createRole(app, name, []);
    }
    await createRole(app, 'admins', ['view', 'create', 'update', 'destroy', 'export']);
    await app.db.getRepository('roles').update({ filterByTk: 'admins', values: { snippets: ['pm.*'] } });
    await inherit(app, 'senior', ['junior']);
  });

  beforeEach(() => app.db.getRepository(RULE_COLLECTION).destroy({ truncate: true, individualHooks: true }));

  afterAll(() => app.destroy());

  const rule = (roles: string | string[], title: string, values = {}) =>
    createRule(app, roles, {
      title,
      collectionName: 'students',
      actions: ['get', 'list'],
      fields: ['code'],
      ...values,
    });
  const check = async (): Promise<Issue[]> => {
    const admin = await createUser(app, ['admins']);
    const { status, body } = await admin.resource('betterAclEffective').check();
    expect(status).toBe(200);
    return body.data;
  };
  const find = async (type: IssueType) =>
    (await check())
      .filter((issue) => issue.type === type)
      .map(({ rules, roles, actions, fields, detail }) => ({
        rules: rules.map(({ title }) => title),
        ...(roles.length && { roles }),
        ...(actions.length && { actions }),
        ...(fields.length && { fields }),
        ...(detail && { detail }),
      }));

  it('finds nothing in sensible rules, and is only for people who manage rules', async () => {
    await rule('junior', 'Read', { fields: ['code', 'secret'] });
    await rule('junior', 'Edit own', { actions: ['update'], condition: { code: 'S1' } });
    await rule('junior', 'Not S2', {
      effect: 'deny',
      actions: ['update', 'list'],
      condition: { code: 'S2' },
      fields: null,
    });
    // Taking something away from an inherited role is not a contradiction.
    await rule('senior', 'No secrets', { effect: 'deny', fields: ['secret'] });
    await rule('senior', 'Closed', { effect: 'deny', actions: ['update'], fields: null, enabled: false });
    expect(await check()).toEqual([]);
    const junior = await createUser(app, ['junior']);
    expect((await junior.resource('betterAclEffective').check()).status).toBe(403);
  });

  it('finds allow rules that a deny rule of the same role cancels', async () => {
    await rule('junior', 'Read', { fields: ['code', 'secret'] });
    await rule('junior', 'No secret', { effect: 'deny', fields: ['secret'] });
    expect(await find('shadowedFields')).toEqual([
      { rules: ['Read', 'No secret'], roles: ['junior'], actions: ['get', 'list'], fields: ['secret'] },
    ]);
    expect(await find('shadowedRule')).toEqual([]);
    await rule(['junior', 'other'], 'S1', { condition: { code: 'S1' } });
    await rule(['junior', 'other'], 'Not S1', {
      effect: 'deny',
      fields: null,
      actions: ['list'],
      condition: { code: 'S1' },
    });
    expect(await find('shadowedRule')).toEqual([
      { rules: ['S1', 'Not S1'], roles: ['junior', 'other'], actions: ['list'] },
    ]);
  });

  it('finds rules that add nothing', async () => {
    await rule('junior', 'Wide', { fields: ['code', 'score'] });
    await rule('senior', 'Narrow', { condition: { code: 'S1' } });
    await rule('senior', 'More', { fields: ['code', 'secret'] });
    expect(await find('redundantRule')).toEqual([{ rules: ['Narrow', 'More'], roles: ['senior'] }]);
    await rule('junior', 'Wide again', { fields: ['code', 'score'] });
    expect(await find('redundantRule')).toContainEqual({ rules: ['Wide again', 'Wide'], roles: ['junior'] });
    expect((await find('redundantRule')).filter(({ rules }) => rules[0] === 'Wide')).toEqual([]);
  });

  it('finds replacing rules that replace nothing', async () => {
    const values = { overridesInherited: true };
    await rule('junior', 'Base');
    await rule('senior', 'Same', values);
    await rule('other', 'Lonely', values);
    expect(await find('redundantOverride')).toEqual([{ rules: ['Same'], roles: ['senior'] }]);
    expect(await find('overrideWithoutParents')).toEqual([{ rules: ['Lonely'], roles: ['other'] }]);
    await rule('senior', 'More', { ...values, fields: ['score'] });
    expect(await find('redundantOverride')).toEqual([]);
  });

  // The role "senior" inherits these problems.
  it('finds relations that cannot be read or linked', async () => {
    await rule('junior', 'Read', { fields: ['code', 'person', 'notes'] });
    await rule('junior', 'Edit', { actions: ['update'], fields: ['code', 'person', 'courses'] });
    await rule('junior', 'One note', { collectionName: 'notes', actions: ['get'], fields: ['body'] });
    // A list needs permission to list, a single record does not.
    expect(await find('brokenRelations')).toEqual([
      { rules: ['Read'], roles: ['junior', 'senior'], fields: ['person', 'notes'] },
    ]);
    expect(await find('unlinkableRelations')).toEqual([
      { rules: ['Edit'], roles: ['junior', 'senior'], fields: ['person', 'courses'] },
    ]);
    await rule('junior', 'Persons', { collectionName: 'persons', actions: ['get'], fields: ['name'] });
    await rule('junior', 'Courses', { collectionName: 'courses', fields: ['title'] });
    expect(await find('brokenRelations')).toEqual([
      { rules: ['Read'], roles: ['junior', 'senior'], fields: ['notes'] },
    ]);
    expect(await find('unlinkableRelations')).toEqual([]);
    await rule('junior', 'Unlink only', { collectionName: 'enrolments', actions: ['destroy'], fields: null });
    expect(await find('missingCollection')).toEqual([]);
    expect(await find('unlinkableRelations')).toEqual([
      { rules: ['Edit'], roles: ['junior', 'senior'], fields: ['courses'] },
    ]);
  });

  it('finds what can be edited but not seen', async () => {
    await rule('junior', 'Edit', { actions: ['update', 'destroy'], fields: ['code', 'score'] });
    expect(await find('invisibleRecords')).toEqual([
      { rules: [], roles: ['junior', 'senior'], actions: ['update', 'destroy'] },
    ]);
    await rule('junior', 'Read');
    expect(await find('invisibleRecords')).toEqual([]);
    expect(await find('invisibleFields')).toEqual([
      { rules: ['Edit'], roles: ['junior', 'senior'], fields: ['score'] },
    ]);
  });

  it('finds required fields that cannot be set', async () => {
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: 'marks',
        fields: [
          { name: 'value', type: 'integer', allowNull: false },
          { name: 'kind', type: 'string', allowNull: false, defaultValue: 'exam' },
          { name: 'note', type: 'string' },
        ],
      },
    });
    const create = await rule('junior', 'Create', { collectionName: 'marks', actions: ['create'], fields: ['note'] });
    expect(await find('requiredFieldsMissing')).toEqual([
      { rules: ['Create'], roles: ['junior', 'senior'], fields: ['value'] },
    ]);
    await create.update({ fields: ['note', 'value'] });
    expect(await find('requiredFieldsMissing')).toEqual([]);
  });

  it('finds limits and exports that do not work together', async () => {
    await rule('junior', 'Export', { actions: ['export'] });
    expect(await find('exportWithoutList')).toEqual([{ rules: ['Export'], roles: ['junior', 'senior'] }]);
    await rule('junior', 'Ten', { maxPageSize: 10 });
    await rule('junior', 'Fifty', { fields: ['score'], maxPageSize: 50 });
    expect(await find('exportWithoutList')).toEqual([]);
    expect(await find('exportIgnoresPageSize')).toEqual([
      { rules: ['Export'], roles: ['junior', 'senior'], detail: '10' },
    ]);
    expect(await find('ignoredPageSize')).toEqual([{ rules: ['Fifty'], roles: ['junior', 'senior'], detail: '10' }]);
  });

  it('finds problems of a single rule', async () => {
    await rule([], 'Orphan');
    await rule('junior', 'Gone', { collectionName: 'nothing' });
    await rule('junior', 'Typo', {
      fields: ['code', 'cod'],
      condition: { $and: [{ person: { nam: 'x' } }, { 'notes.body': 'y' }] },
    });
    await rule('junior', 'Variable', { condition: { code: '{{$env.MISSING}}' } });
    await rule('junior', 'Key', { collectionName: 'badges', actions: ['create'], fields: ['studentId'] });
    await rule('junior', 'Known key', { actions: ['create'], fields: ['personId'] });
    await rule('other', 'Deny', { effect: 'deny', actions: ['list', 'destroy'], condition: { code: 'S1' } });
    expect(await find('noRoles')).toEqual([{ rules: ['Orphan'] }]);
    expect(await find('missingCollection')).toEqual([{ rules: ['Gone'] }]);
    expect(await find('missingFields')).toEqual([{ rules: ['Typo'], fields: ['cod'] }]);
    expect(await find('unknownConditionFields')).toEqual([{ rules: ['Typo'], fields: ['person.nam'] }]);
    expect(await find('brokenVariable')).toEqual([{ rules: ['Variable'], detail: expect.stringContaining('MISSING') }]);
    expect(await find('uncheckedForeignKeys')).toEqual([
      { rules: ['Key'], actions: ['create'], fields: ['studentId'] },
    ]);
    expect(await find('denyDeleteWithFields')).toEqual([{ rules: ['Deny'] }]);
    expect(await find('fieldsHiddenEverywhere')).toEqual([{ rules: ['Deny'], actions: ['list'], fields: ['code'] }]);
  });

  it('reports an invalid rule once, without what follows from it', async () => {
    await rule('junior', 'Read');
    const broken = await rule('junior', 'Broken');
    await app.db.getModel(RULE_COLLECTION).update({ effect: 'x' }, { where: { id: broken.get('id') }, hooks: false });
    await getPlugin(app).store.reload();
    const issues = await check();
    expect(issues.map(({ type, severity }) => [type, severity])).toEqual([['invalidRule', 'error']]);
  });

  it('finds roles that may assign roles but can assign none', async () => {
    const values = { collectionName: 'users', actions: ['update'], fields: ['nickname', 'roles'] };
    await rule('other', 'Users', values);
    // The role "admins" has permissions that "other" lacks, but the empty roles can be assigned.
    expect(await find('noAssignableRole')).toEqual([]);
    for (const name of ['junior', 'senior']) {
      await rule(name, `Read ${name}`);
    }
    expect(await find('noAssignableRole')).toEqual([{ rules: ['Users'], roles: ['other'] }]);
  });
});
