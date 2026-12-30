import type { BelongsToManyRepository } from '@nocobase/database';
import type { UiSchemaRepository } from '@nocobase/plugin-ui-schema-storage';
import type { MockServer } from '@nocobase/test';
import { INHERITANCE_COLLECTION, RULE_COLLECTION } from '../constants';
import { createApp, createRole, createRule, createSchool, createUser, getPlugin, inherit } from './helpers';

describe('inheritance and defaults', () => {
  let app: MockServer;
  type Agent = Awaited<ReturnType<typeof createUser>>;

  beforeEach(async () => {
    app = await createApp();
    await createSchool(app);
    await createRole(app, 'junior', []);
    await createRole(app, 'senior', []);
    await inherit(app, 'senior', ['junior']);
  });

  afterEach(() => app.destroy());

  const list = async (agent: Agent, collection = 'students') => {
    const res = await agent.resource(collection).list({ sort: ['id'] });
    return res.status === 200 ? res.body.data : res.status;
  };
  const codes = async (agent: Agent) => {
    const rows = await list(agent);
    return Array.isArray(rows) ? rows.map(({ code }) => code) : rows;
  };
  const rule = (roles: string[], values = {}) =>
    createRule(app, roles, { collectionName: 'students', actions: ['list'], fields: ['code'], ...values });

  it('adds to inherited rules, over several levels and paths', async () => {
    for (const name of ['left', 'right']) {
      await createRole(app, name, []);
      await inherit(app, name, ['junior']);
    }
    await inherit(app, 'senior', ['left', 'right']);
    await rule(['junior'], { condition: { code: 'S1' } });
    const senior = await createUser(app, ['senior']);
    expect(await codes(senior)).toEqual(['S1']);
    await rule(['senior'], { condition: { code: 'S2' }, fields: ['code', 'score'] });
    expect(await codes(senior)).toEqual(['S1', 'S2']);
    const junior = await createUser(app, ['junior']);
    expect(await codes(junior)).toEqual(['S1']);
    expect((await list(junior))[0]).not.toHaveProperty('score');
  });

  it('inherits deny rules, which only a replacing rule lifts, for its own actions', async () => {
    await rule(['junior'], { actions: ['get', 'list'] });
    await rule(['junior'], { effect: 'deny', actions: ['get', 'list'], condition: { code: 'S1' }, fields: null });
    const senior = await createUser(app, ['senior']);
    expect(await codes(senior)).toEqual(['S2']);
    const own = await rule(['senior']);
    expect(await codes(senior)).toEqual(['S2']);
    await own.update({ overridesInherited: true });
    expect(await codes(senior)).toEqual(['S1', 'S2']);
    expect((await senior.resource('students').get({ filterByTk: 1 })).body.data).toBeFalsy();
    expect((await senior.resource('students').get({ filterByTk: 2 })).body.data.code).toBe('S2');
    // The replacement does not help someone who also has the other role itself.
    expect(await codes(await createUser(app, ['senior', 'junior'], 'allow-use-union'))).toEqual(['S2']);
  });

  it('applies inherited rules to writing', async () => {
    await rule(['junior'], { actions: ['get', 'list', 'update'], condition: { code: { $in: ['S1', 'new'] } } });
    const senior = await createUser(app, ['senior']);
    const update = async (filterByTk: number, values: object) =>
      (await senior.resource('students').update({ filterByTk, values })).status;
    expect(await update(2, { code: 'x' })).toBe(403);
    expect(await update(1, { score: 99 })).toBe(403);
    expect(await update(1, { code: 'new' })).toBe(200);
  });

  it('uses the first level that exists: own and inherited, default, general', async () => {
    await createRole(app, 'general', ['view']);
    await createRole(app, 'child', ['view']);
    await rule(['junior'], { condition: { code: 'S1' } });
    const [general, child, junior] = [
      await createUser(app, ['general']),
      await createUser(app, ['child']),
      await createUser(app, ['junior']),
    ];
    expect(await codes(general)).toEqual(['S1', 'S2']);
    const byDefault = await rule([], { isDefault: true, condition: { code: 'S2' } });
    expect(await codes(general)).toEqual(['S2']);
    expect(await codes(junior)).toEqual(['S1']);
    expect(await codes(child)).toEqual(['S2']);
    await inherit(app, 'child', ['junior']);
    expect(await codes(child)).toEqual(['S1']);
    // Visitors get nothing from a default.
    expect(app.acl.can({ role: 'anonymous', resource: 'students', action: 'list' })).toBeNull();
    expect(app.acl.can({ role: 'general', resource: 'students', action: 'list' })).toBeTruthy();
    await byDefault.update({ effect: 'deny', fields: null });
    expect(await codes(general)).toEqual(['S1']);
    expect(await codes(child)).toEqual(['S1']);
  });

  it('puts individual built-in permissions above defaults and general permissions', async () => {
    await createRole(app, 'general', ['view']);
    await inherit(app, 'general', ['junior']);
    await app.db.getRepository('roles.resources', 'junior').create({
      values: { name: 'persons', usingActionsConfig: true, actions: [{ name: 'view', fields: ['name'] }] },
    });
    const general = await createUser(app, ['general']);
    expect((await list(general, 'persons'))[0]).not.toHaveProperty('secret');
    expect((await list(general, 'badges'))[0]).toHaveProperty('secret');
    const check = (await general.resource('roles').check()).body.data;
    expect(check.actions['persons:view'].fields).toEqual(expect.arrayContaining(['name']));
    expect(check.actions['persons:view'].fields).not.toContain('secret');
    await createRule(app, [], { collectionName: 'persons', actions: ['list'], fields: ['secret'], isDefault: true });
    expect((await list(general, 'persons'))[0]).toHaveProperty('name');
    expect((await list(await createUser(app, ['senior']), 'persons'))[0]).not.toHaveProperty('secret');
  });

  it('inherits general permissions, plugin permissions and menus', async () => {
    await createRole(app, 'office', ['view']);
    const roles = app.db.getRepository('roles');
    await roles.update({ filterByTk: 'office', values: { snippets: ['pm.better-acl.rules'] } });
    await app.db.getRepository<UiSchemaRepository>('uiSchemas').insert({ 'x-uid': 'menu1', name: 'menu1' });
    await app.db.getRepository<BelongsToManyRepository>('roles.menuUiSchemas', 'office').add('menu1');
    const senior = await createUser(app, ['senior']);
    expect(await codes(senior)).toBe(403);
    expect(await list(senior, RULE_COLLECTION)).toBe(403);
    await inherit(app, 'junior', ['office']);
    expect(await codes(senior)).toEqual(['S1', 'S2']);
    expect(await list(senior, RULE_COLLECTION)).toEqual([]);
    const { data } = (await senior.resource('roles').check()).body;
    expect(data.role).toBe('senior');
    expect(data.snippets).toContain('pm.better-acl.rules');
    expect(data.allowMenuItemIds).toEqual(['menu1']);
  });

  it('does not count inherited roles as the current role', async () => {
    await rule(['junior'], { condition: { '{{$nRole}}': { $eq: 'junior' } } });
    expect(await codes(await createUser(app, ['junior']))).toEqual(['S1', 'S2']);
    expect(await codes(await createUser(app, ['senior']))).toEqual([]);
  });

  it('rejects circles, root and unknown roles, and forgets deleted roles', async () => {
    await expect(inherit(app, 'junior', ['senior'])).rejects.toThrow();
    await expect(inherit(app, 'junior', ['root'])).rejects.toThrow();
    await expect(inherit(app, 'junior', ['nobody'])).rejects.toThrow();
    const { store } = getPlugin(app);
    expect(store.expand(['senior'])).toEqual(['senior', 'junior']);
    await app.db.getRepository('roles').destroy({ filterByTk: 'junior' });
    expect(store.expand(['senior'])).toEqual(['senior']);
    await app.db.getRepository('roles').destroy({ filterByTk: 'senior' });
    expect(await app.db.getRepository(INHERITANCE_COLLECTION).count()).toBe(0);
  });

  it('denies everything when the inheritance is damaged', async () => {
    await rule(['junior']);
    const senior = await createUser(app, ['senior']);
    expect(await codes(senior)).toEqual(['S1', 'S2']);
    await app.db.getModel(INHERITANCE_COLLECTION).update({ parents: 'x' }, { where: {}, hooks: false });
    await getPlugin(app).store.reload();
    expect(await codes(senior)).toBe(403);
  });
});
