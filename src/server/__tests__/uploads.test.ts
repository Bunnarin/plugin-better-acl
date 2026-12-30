import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { createMockServer, type MockServer } from '@nocobase/test';
import { allowReading, createRole, createRule, createUser, PLUGIN } from './helpers';

describe('uploaded files', () => {
  let app: MockServer;
  let folder: string;
  const saved = { storage: process.env.STORAGE_PATH, api: process.env.API_BASE_PATH };

  beforeAll(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'better-acl-'));
    process.env.STORAGE_PATH = folder;
    process.env.API_BASE_PATH = '/api';
    if (process.env.DB_DIALECT !== 'sqlite') {
      throw new Error('Run these tests with DB_DIALECT=sqlite DB_STORAGE=:memory:');
    }
    app = await createMockServer({
      registerActions: true,
      acl: true,
      resourcer: { prefix: '/api' },
      plugins: [
        'acl',
        'error-handler',
        'field-sort',
        'users',
        'ui-schema-storage',
        'data-source-main',
        'auth',
        'data-source-manager',
        'file-manager',
        'system-settings',
        PLUGIN,
      ],
    });
    const text = ['title', 'filename', 'extname', 'mimetype', 'path', 'url'].map((name) => ({ name, type: 'string' }));
    await app.db.getRepository('collections').create({
      context: {},
      values: {
        name: 'docs',
        template: 'file',
        fields: [
          { name: 'id', type: 'bigInt', autoIncrement: true, primaryKey: true, allowNull: false },
          ...text,
          { name: 'storage', type: 'belongsTo', target: 'storages', foreignKey: 'storageId' },
        ],
      },
    });
    const storage = await app.db.getRepository('storages').findOne({ filter: { type: 'local' } });
    const storageId = storage.get('id');
    await mkdir(path.join(folder, 'uploads', 'sub'), { recursive: true });
    for (const name of ['open.txt', 'secret.txt', 'sub/my file.txt', 'attached.txt', 'unknown.txt']) {
      await writeFile(path.join(folder, 'uploads', name), name);
    }
    await app.db.getRepository('docs').create({
      values: [
        { title: 'open', filename: 'open.txt', path: '', storageId },
        { title: 'secret', filename: 'secret.txt', path: null, storageId },
        { title: 'secret', filename: 'my file.txt', path: '/sub/', storageId },
      ],
    });
    await app.db.getRepository('attachments').create({
      values: ['attached.txt', 'secret.txt'].map((filename) => ({ title: 'a', filename, path: '', storageId })),
    });
    for (const role of ['none', 'reader', 'some', 'denied']) {
      await createRole(app, role, role === 'denied' ? ['view'] : []);
    }
    await allowReading(app, 'reader', 'docs', { fields: ['title'] });
    await allowReading(app, 'some', 'docs', { fields: ['title'], condition: { title: 'open' } });
    await createRule(app, 'denied', {
      collectionName: 'docs',
      effect: 'deny',
      actions: ['get', 'list'],
      condition: { title: 'secret' },
    });
  }, 120000);

  afterAll(async () => {
    await app?.destroy();
    for (const [key, value] of [
      ['STORAGE_PATH', saved.storage],
      ['API_BASE_PATH', saved.api],
    ]) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(folder, { recursive: true, force: true });
  });

  const FILES = ['open.txt', 'secret.txt', 'sub/my%20file.txt', 'attached.txt', 'unknown.txt'];
  const statuses = async (agent: any) => {
    const result = [];
    for (const file of FILES) {
      result.push((await agent.get(`/storage/uploads/${file}`)).status);
    }
    return result;
  };

  it('applies the rules of the file collection to the file itself', async () => {
    expect(await statuses(await createUser(app, ['none']))).toEqual([403, 403, 403, 200, 200]);
    expect(await statuses(await createUser(app, ['reader']))).toEqual([200, 200, 200, 200, 200]);
    expect(await statuses(await createUser(app, ['some']))).toEqual([200, 403, 403, 200, 200]);
    expect(await statuses(await createUser(app, ['denied']))).toEqual([200, 403, 403, 200, 200]);
    const root = await app.db.getRepository('users').findOne({ filter: { 'roles.name': 'root' } });
    expect(await statuses(await app.agent().login(root))).toEqual([200, 200, 200, 200, 200]);
    expect(await statuses(app.agent())).toEqual([401, 401, 401, 401, 401]);
  });

  it('is not misled by other spellings of the address', async () => {
    const agent = await createUser(app, ['some']);
    for (const url of ['//secret.txt', '/%73ecret.txt', '/sub/%2e%2e/secret.txt', '/secret.txt?x=open.txt']) {
      expect([url, (await agent.get(`/storage/uploads${url}`)).status]).toEqual([url, 403]);
    }
    expect(
      (await agent.get('/storage/uploads/secret.txt').set('X-Original-URI', '/storage/uploads/open.txt')).status,
    ).toBe(403);
    if (process.platform === 'win32') {
      expect((await agent.get('/storage/uploads/SECRET.TXT')).status).toBe(403);
    }
  });

  it('answers web servers that serve the file themselves', async () => {
    const agent = await createUser(app, ['some']);
    const ask = async (headers: Record<string, string>) =>
      (await agent.get('/api/auth:checkLegacyFileAccess').set(headers)).status;
    expect(await ask({ 'X-Original-URI': '/storage/uploads/open.txt?a=1' })).toBe(204);
    expect(await ask({ 'X-Original-URI': '/storage/uploads/secret.txt' })).toBe(403);
    expect(await ask({ 'X-Forwarded-Uri': '/open.txt' })).toBe(204);
    expect(await ask({ 'X-Forwarded-Uri': '/secret.txt' })).toBe(403);
    expect(await ask({ 'X-Forwarded-Uri': '/secret.txt', 'X-Original-URI': '/storage/uploads/open.txt' })).toBe(403);
    expect(await ask({ 'X-Original-URI': '/other/open.txt' })).toBe(403);
    expect(await ask({})).toBe(403);
  });
});
