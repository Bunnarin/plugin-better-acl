import type { Model } from '@nocobase/database';
import { createMockServer, type MockServer } from '@nocobase/test';
import { INHERITANCE_COLLECTION, RULE_COLLECTION } from '../constants';
import type PluginBetterAclServer from '../plugin';

export const PLUGIN = '@bunnarin/plugin-better-acl';

export async function createApp(extraPlugins: string[] = []): Promise<MockServer> {
  // Test servers drop every table, so they must never run against a real database.
  if (process.env.DB_DIALECT !== 'sqlite') {
    throw new Error('Run these tests with DB_DIALECT=sqlite DB_STORAGE=:memory:');
  }
  return createMockServer({
    registerActions: true,
    acl: true,
    plugins: [
      'acl',
      'error-handler',
      'field-sort',
      'users',
      'ui-schema-storage',
      'data-source-main',
      'auth',
      'data-source-manager',
      'collection-tree',
      'system-settings',
      ...extraPlugins,
      PLUGIN,
    ],
  });
}

const text = (name: string) => ({ name, type: 'string' });

/** Dara (class A) and Sok (class B) are visible students; persons whose name starts with "Hidden" are out of scope. */
export async function createSchool(app: MockServer) {
  const { db } = app;
  const collections = db.getRepository('collections');
  await collections.create({
    context: {},
    values: { name: 'persons', fields: [text('name'), text('secret')] },
  });
  await collections.create({ context: {}, values: { name: 'courses', fields: [text('title'), text('secret')] } });
  await collections.create({
    context: {},
    values: {
      name: 'notes',
      fields: [text('body'), text('secret'), { name: 'author', type: 'belongsTo', target: 'persons' }],
    },
  });
  await collections.create({ context: {}, values: { name: 'badges', fields: [text('code'), text('secret')] } });
  await collections.create({
    context: {},
    values: {
      name: 'students',
      fields: [
        text('code'),
        text('secret'),
        { name: 'score', type: 'integer' },
        { name: 'person', type: 'belongsTo', target: 'persons', foreignKey: 'personId' },
        { name: 'badge', type: 'hasOne', target: 'badges', foreignKey: 'studentId' },
        { name: 'notes', type: 'hasMany', target: 'notes', foreignKey: 'studentId' },
        {
          name: 'courses',
          type: 'belongsToMany',
          target: 'courses',
          through: 'enrolments',
          foreignKey: 'studentId',
          otherKey: 'courseId',
        },
      ],
    },
  });
  await db.getRepository('students').create({
    values: [
      {
        code: 'S1',
        secret: 's1',
        score: 10,
        person: { name: 'Dara', secret: 'p1' },
        badge: { code: 'B1', secret: 'b1' },
        notes: [
          { body: 'open', secret: 'n1', author: { name: 'Author', secret: 'pa' } },
          { body: 'Hidden', secret: 'n2' },
        ],
        courses: [
          { title: 'Maths', secret: 'c1' },
          { title: 'Hidden', secret: 'c2' },
        ],
      },
      {
        code: 'S2',
        secret: 's2',
        score: 20,
        person: { name: 'Hidden Sok', secret: 'p2' },
        badge: { code: 'Hidden', secret: 'b2' },
      },
    ],
  });
}

export async function createUser(app: MockServer, roles: string[], roleMode = 'default') {
  const user = (await app.db.getRepository('users').create({ values: { roles } })) as Model;
  if (roleMode !== 'default') {
    await app.db.getRepository('systemSettings').update({ filter: { id: 1 }, values: { roleMode } });
  }
  return app.agent().login(user, roles.length > 1 ? '__union__' : undefined);
}

export function createRole(app: MockServer, name: string, actions = ['view', 'create', 'update', 'export']) {
  return app.db.getRepository('roles').create({ values: { name, title: name, strategy: { actions } } });
}

export function createRule(app: MockServer, roles: string | string[], values: Record<string, unknown>) {
  return app.db.getRepository(RULE_COLLECTION).create({
    values: { title: `${values.effect || 'allow'} ${values.actions}`, roles: [roles].flat(), ...values },
  });
}

export const inherit = (app: MockServer, roleName: string, parents: string[]) =>
  app.db
    .getRepository(INHERITANCE_COLLECTION)
    .updateOrCreate({ filterKeys: ['roleName'], values: { roleName, parents } });

/** Allows reading a collection, replacing the previous rule from this helper. */
export async function allowReading(
  app: MockServer,
  roleName: string,
  collectionName: string,
  { get = true, list = true, ...values }: Record<string, unknown> = {},
) {
  const title = `${roleName} reads ${collectionName}`;
  await app.db.getRepository(RULE_COLLECTION).destroy({ filter: { title } });
  const actions = [...(get ? ['get'] : []), ...(list ? ['list', 'export'] : [])];
  return createRule(app, roleName, { title, collectionName, actions, fields: [], ...values });
}

export const getPlugin = (app: MockServer) => app.pm.get(PLUGIN) as PluginBetterAclServer;
