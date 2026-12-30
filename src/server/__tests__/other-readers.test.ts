import { SequelizeCollectionManager, SequelizeDataSource } from '@nocobase/data-source-manager';
import { mockDatabase, type MockServer } from '@nocobase/test';
import * as XLSX from 'xlsx';
import { createApp, createRole, createRule, createSchool, createUser, allowReading } from './helpers';

describe('other ways to read', () => {
  let app: MockServer;
  let agent: any;

  beforeAll(async () => {
    app = await createApp(['action-export', 'action-import', 'flow-engine', 'data-visualization']);
    app.resourceManager.registerActionHandler('exportAttachments', async (ctx, next) => {
      ctx.body = 'ok';
      await next();
    });
    await createSchool(app);
    await createRole(app, 'teacher');
    agent = await createUser(app, ['teacher']);
    await allowReading(app, 'teacher', 'students', { fields: ['code', 'person', 'courses'] });
    await allowReading(app, 'teacher', 'persons', { fields: ['name'], condition: { name: 'Dara' } });
    await allowReading(app, 'teacher', 'courses', { fields: ['title'] });
    await allowReading(app, 'teacher', 'badges', { fields: ['code'], list: false });
  });

  afterAll(() => app.destroy());

  const exportColumns = (resource: string, ...paths: string[][]) =>
    agent.resource(resource).export({
      title: 'x',
      values: { columns: paths.map((dataIndex) => ({ dataIndex, defaultTitle: dataIndex.join('.') })) },
    });

  it('checks export columns', async () => {
    expect((await exportColumns('students', ['code'])).status).toBe(200);
    expect((await exportColumns('students', ['courses', 'title'])).status).toBe(200);
    expect((await exportColumns('students', ['code'], ['secret'])).status).toBe(403);
    expect((await exportColumns('students', ['courses', 'secret'])).status).toBe(403);
    // Scoped relations cannot be exported.
    expect((await exportColumns('students', ['person', 'name'])).status).toBe(403);
    expect((await exportColumns('badges', ['code'])).status).toBe(403);
  });

  it('checks columns of actions that are aliases of export', async () => {
    const run = (field: string) =>
      agent.resource('students').exportAttachments({ values: { columns: [{ dataIndex: [field] }] } });
    expect((await run('code')).status).toBe(200);
    expect((await run('secret')).status).toBe(403);
  });

  const chart = (collection: string, field: string[], filter?: unknown) =>
    agent.resource('charts').queryData({
      values: {
        collection,
        dataSource: 'main',
        mode: 'builder',
        variableResolution: 'legacy-schema',
        measures: [{ field, aggregation: 'count', alias: 'n' }],
        ...(filter ? { filter } : {}),
      },
    });

  it('checks charts', async () => {
    const res = await chart('students', ['code']);
    expect(res.status).toBe(200);
    expect(Number(res.body.data[0].n)).toBe(2);
    expect((await chart('students', ['secret'])).status).toBe(403);
    expect((await chart('students', ['person', 'secret'])).status).toBe(403);
    expect((await chart('students', ['code'], { secret: { $eq: 's1' } })).status).toBe(403);
    expect((await chart('badges', ['code'])).status).toBeGreaterThanOrEqual(400);
  });

  it('applies deny rules to charts, exports and allowed actions', async () => {
    await createRule(app, 'teacher', { collectionName: 'courses', actions: ['update'], fields: ['title'] });
    const denials = [
      await createRule(app, 'teacher', {
        effect: 'deny',
        collectionName: 'courses',
        actions: ['list'],
        condition: { title: 'Hidden' },
      }),
      await createRule(app, 'teacher', {
        effect: 'deny',
        collectionName: 'courses',
        actions: ['update'],
        condition: { title: 'Maths' },
      }),
    ];
    const res = await chart('courses', ['title']);
    expect(Number(res.body.data[0].n)).toBe(1);
    const file = await exportColumns('courses', ['title'])
      .buffer()
      .parse((stream, done) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('end', () => done(null, Buffer.concat(chunks)));
      });
    const { Sheets, SheetNames } = XLSX.read(file.body);
    expect(XLSX.utils.sheet_to_json(Sheets[SheetNames[0]], { header: 1 }).flat()).toEqual(['title', 'Maths']);

    await denials[0].destroy();
    const list = await agent.get('/courses:list?sort=id').set('X-With-ACL-Meta', 'true');
    expect(list.body.meta.allowedActions.update).toEqual([2]);
  });

  it('checks imported records', async () => {
    const importNotes = (rows: string[][]) => {
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['body', 'secret'], ...rows]));
      const columns = ['body', 'secret'].map((name) => ({ dataIndex: [name], defaultTitle: name }));
      return agent
        .post('/notes:importXlsx')
        .field('columns', JSON.stringify(columns))
        .field('explain', '')
        .attach('file', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }), 'notes.xlsx');
    };
    const count = () => app.db.getRepository('notes').count();
    const before = await count();
    await createRule(app, 'teacher', { collectionName: 'notes', actions: ['list'], fields: ['body'] });
    expect((await importNotes([['fine', 'x']])).status).toBe(403);
    await createRule(app, 'teacher', {
      title: 'No spam',
      collectionName: 'notes',
      actions: ['create'],
      fields: ['body'],
      condition: { body: { $ne: 'spam' } },
    });
    expect(
      (
        await importNotes([
          ['fine', 'x'],
          ['spam', 'x'],
        ])
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(await count()).toBe(before);
    expect((await importNotes([['fine', 'x']])).status).toBe(200);
    const note = await app.db.getRepository('notes').findOne({ sort: ['-id'] });
    expect(note.toJSON()).toMatchObject({ body: 'fine', secret: null });
  });

  it('applies rules to external data sources', async () => {
    const database = mockDatabase();
    database.collection({
      name: 'books',
      fields: [
        { name: 'title', type: 'string' },
        { name: 'secret', type: 'string' },
      ],
    });
    await database.sync();
    await database.getRepository('books').create({ values: { title: 'T', secret: 'x' } });
    class ExternalDataSource extends SequelizeDataSource {
      createCollectionManager() {
        return new SequelizeCollectionManager({ database });
      }
      createDatabaseIntrospector() {
        return null as never;
      }
    }
    await app.dataSourceManager.add(
      new ExternalDataSource({ name: 'external', resourceManager: { prefix: app.resourceManager.options.prefix } }),
    );
    const external = app.dataSourceManager.get('external');
    external.acl.define({ role: 'teacher', strategy: { actions: ['view'] } });
    external.resourceManager.use(
      async (ctx, next) => {
        ctx.state.currentRole = 'teacher';
        ctx.state.currentRoles = ['teacher'];
        await next();
      },
      { before: 'acl' },
    );
    await allowReading(app, 'teacher', 'books', { dataSourceKey: 'external', fields: ['title'] });
    const res = await agent.set('x-data-source', 'external').resource('books').list();
    expect(res.status).toBe(200);
    expect(res.body.data[0].title).toBe('T');
    expect(res.body.data[0]).not.toHaveProperty('secret');
    expect(
      (
        await agent
          .set('x-data-source', 'external')
          .resource('books')
          .list({ fields: ['secret'] })
      ).status,
    ).toBe(403);
  });
});
