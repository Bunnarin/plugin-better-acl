import type { Context, Next } from '@nocobase/actions';
import { BelongsToManyRepository, type Collection, type Model, Repository } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { AccessContext, isToMany } from '../access-context';
import { type AccessResolver, recordKeys } from '../access';
import { badRequest, forbidden } from '../errors';
import { relationsStoredIn } from '../foreign-keys';
import { guardFilter } from '../read/filter-guard';
import { planRead } from '../read/read-plan';
import { checkRecordKey, filterPaths, getRoles, isRequestAllowed, throwHttp } from '../request';
import type { Filter } from '../rule-store';
import { authorizeRecords, type RecordKey } from './authorize';
import { CreatedRecords, watchCreatedRecords } from './created-records';
import { authorizeLinks, authorizeNewLinks, linkCollection } from './links';
import { relatedKeys, relationKey, ValueChecker, type Values } from './values';

const RECORD_ACTIONS = ['create', 'update', 'destroy', 'firstOrCreate', 'updateOrCreate', 'importXlsx'];
const LINK_ACTIONS = ['add', 'set', 'remove', 'toggle'];
// Some actions pass all parameters on to the repository. These would turn off the hooks that check new records.
const REPOSITORY_OPTIONS = ['hooks', 'individualHooks', 'validate', 'sideEffects', 'silent', 'transaction', 'context'];

type Repo = Repository;

const isObject = (value: unknown): value is Values => isPlainObject(value);
const toArray = (value: unknown) =>
  (Array.isArray(value) ? value : [value]).filter((item) => item !== null && item !== undefined);

/** Every collection that the submitted values can reach. */
function valueTargets(context: AccessContext, collection: Collection, values: unknown): string[] {
  return toArray(values)
    .filter(isObject)
    .flatMap((item) =>
      Object.entries(item).flatMap(([name, value]) => {
        const relations = collection.model.associations[name] ? [name] : relationsStoredIn(collection, name);
        return relations.flatMap((relation) => {
          const target = context.target(collection.model.associations[relation]);
          const links = linkCollection(context, collection.model.associations[relation]);
          return [
            ...(links ? [links.name] : []),
            ...(target ? [target.name, ...valueTargets(context, target, value)] : []),
          ];
        });
      }),
    );
}

function filterTargets(context: AccessContext, root: Collection, filter: unknown): string[] {
  return filterPaths(filter).flatMap((path) => {
    const names: string[] = [];
    let collection: Collection | undefined = root;
    for (const segment of path) {
      const association = collection?.model.associations[segment];
      if (!association) {
        break;
      }
      collection = context.target(association);
      names.push(collection?.name);
    }
    return names;
  });
}

class WriteRequest {
  readonly created: CreatedRecords;
  private values: ValueChecker;
  private params: Record<string, unknown>;

  constructor(
    private context: AccessContext,
    private collection: Collection,
    private repository: Repo,
  ) {
    this.params = context.ctx.action.params;
    this.created = new CreatedRecords(context);
    this.values = new ValueChecker(
      context,
      this.created,
      toArray(this.params.updateAssociationValues).flatMap((item) => String(item).split(',')),
    );
  }

  /** Returns false when nothing is left to do. */
  async check(action: string): Promise<boolean> {
    for (const name of REPOSITORY_OPTIONS) {
      delete this.params[name];
    }
    if (this.params.targetCollection && this.params.targetCollection !== this.collection.name) {
      const child = this.context.db.getCollection(String(this.params.targetCollection));
      if (!child || !this.context.db.inheritanceMap.getChildren(this.collection.name).has(child.name)) {
        throw badRequest('Invalid collection "{{name}}"', { name: this.params.targetCollection });
      }
      this.collection = child;
    }
    await this.checkSource(action);
    switch (action) {
      case 'create':
        await this.create();
        break;
      case 'importXlsx':
        this.created.immediate = true;
        this.created.expect(this.collection, []);
        break;
      case 'update':
        return this.update();
      case 'destroy':
        return this.destroy();
      case 'move':
        await this.move();
        break;
      default:
        await this.findOrCreate(action);
    }
    this.watch();
    return true;
  }

  private watch() {
    if (this.created.pending) {
      watchCreatedRecords(this.context.ctx, this.context.db, this.collection, this.created);
    }
  }

  /** `classes/1/students:create` links the new record to the class, like `students:create` with a class does. */
  private async checkSource(action: string) {
    const { resourceName, sourceId } = this.context.ctx.action;
    const [sourceName, relation] = resourceName.split('.');
    const source = relation && this.context.db.getCollection(sourceName);
    if (!source) {
      return;
    }
    const { sourceKey } = source.getField(relation) as unknown as { sourceKey: string };
    const isNew = ['create', 'importXlsx', 'firstOrCreate', 'updateOrCreate'].includes(action);
    if (isNew) {
      await authorizeRecords(this.context, source, 'link', [sourceId as RecordKey], { keyName: sourceKey });
      authorizeNewLinks(this.context, source.model.associations[relation], this.created);
      return;
    }
    const access = this.context.access(source, 'record');
    const scope = access && (await this.context.scope(source, access, 'record'));
    const target: Filter = { [sourceKey]: sourceId };
    if (!access || !(await source.repository.count({ filter: scope ? { $and: [scope, target] } : target }))) {
      throw forbidden(resourceName);
    }
  }

  private async create() {
    const { values } = this.params;
    if (!Array.isArray(values)) {
      this.params.values = await this.values.create(this.collection, (values as Values) || {});
    } else {
      const next: Values[] = [];
      for (const item of values) {
        next.push(await this.values.create(this.collection, item as Values));
      }
      this.params.values = next;
    }
    const isRelation = this.context.ctx.action.resourceName.includes('.');
    if (isRelation && Array.isArray(values) && values.length > 1 && this.created.pending) {
      // Core creates these in separate transactions, so a rejected record could not undo the others.
      throw badRequest('Records with conditional rules must be created one at a time here');
    }
    // This repository reports nothing after it has saved the relations of a new record.
    this.created.immediate = (this.repository as unknown) instanceof BelongsToManyRepository;
  }

  private async update() {
    const { values } = this.params;
    if (Array.isArray(values)) {
      const { primaryKeyAttribute } = this.collection.model;
      const next: Values[] = [];
      for (const item of values as Values[]) {
        const key = item?.[primaryKeyAttribute] as RecordKey;
        const records = await this.namedRecords(key);
        const changes = await this.values.update(this.collection, item, records, true);
        next.push({ ...changes, [primaryKeyAttribute]: key });
      }
      if (this.created.pending) {
        // Core drops the request context here, so new related records could not be checked.
        throw badRequest('Related records with conditional rules cannot be created in a bulk update');
      }
      this.params.values = next;
      return next.length > 0 || this.finish([]);
    }
    const { records, named } = await this.targets();
    this.params.values = await this.values.update(this.collection, (values as Values) || {}, records, named);
    this.watch();
    return this.limitTo(records, []);
  }

  private async destroy() {
    const { records } = await this.targets();
    await authorizeRecords(this.context, this.collection, 'destroy', this.keysOf(records));
    return this.limitTo(records, 0);
  }

  private async move() {
    const { sourceId, targetScope } = this.params;
    const values: Values = {};
    for (const [name, value] of Object.entries((targetScope as Values) || {})) {
      values[relationsStoredIn(this.collection, name)[0] ?? name] = value;
    }
    const records = await this.namedRecords(sourceId as RecordKey);
    await this.values.update(this.collection, values, records, true);
  }

  private async findOrCreate(action: string) {
    const { ctx } = this.context;
    const values = (this.params.values as Values) || {};
    const filterKeys = toArray(this.params.filterKeys).map(String);
    const filter = Repository.valuesToFilter(values, filterKeys);
    const access = this.context.access(this.collection, 'record');
    if (!access) {
      throw forbidden(this.collection.name);
    }
    await guardFilter(this.context, this.collection, access, filter);
    const record: Model | null = await this.repository.findOne({ filter, context: ctx });
    if (!record) {
      this.params.values = await this.values.create(this.collection, values);
    } else if (action === 'updateOrCreate') {
      const changes = await this.values.update(this.collection, values, [record], true);
      // The action looks the record up again with these values.
      this.params.values = { ...changes, ...Object.fromEntries(filterKeys.map((key) => [key, values[key]])) };
    } else {
      const readAccess = this.context.access(this.collection, 'get');
      if (!readAccess) {
        throw forbidden(this.collection.name);
      }
      const { fields } = await planRead(this.context, this.collection, readAccess, this.params);
      this.params.fields = fields ?? Object.keys(this.collection.model.rawAttributes);
      delete this.params.appends;
      delete this.params.except;
    }
  }

  private keysOf(records: Model[]) {
    return records.map((record) => record.get(this.collection.model.primaryKeyAttribute) as RecordKey);
  }

  /** Records named by key must all exist. An unknown key gets the same answer as one that is not permitted. */
  private async namedRecords(filterByTk: unknown): Promise<Model[]> {
    checkRecordKey(this.collection, filterByTk);
    const keys = toArray(filterByTk);
    const found = keys.length ? await this.repository.find({ filterByTk: filterByTk as RecordKey }) : [];
    const records = toArray(found) as Model[];
    if (!keys.length || records.length !== new Set(keys.map((key) => JSON.stringify(key))).size) {
      throw forbidden(this.collection.name);
    }
    return records;
  }

  private async targets(): Promise<{ records: Model[]; named: boolean }> {
    const { filterByTk } = this.params;
    const isSingle = this.context.ctx.action.resourceName.includes('.') && !('add' in this.repository);
    const filter = isObject(this.params.filter) && Object.keys(this.params.filter).length ? this.params.filter : null;
    if (isSingle) {
      const record = await this.repository.findOne({});
      if (!record) {
        throw forbidden(this.collection.name);
      }
      return { records: [record], named: true };
    }
    if (filterByTk !== undefined && filterByTk !== null && !filter) {
      return { records: await this.namedRecords(filterByTk), named: true };
    }
    if (!filter && !this.params.forceUpdate) {
      throw badRequest('A record key or a filter is required');
    }
    // A filter selects from the records that the user can see.
    const access = this.context.access(this.collection, 'list');
    if (!access) {
      throw forbidden(this.collection.name);
    }
    checkRecordKey(this.collection, filterByTk);
    const scope = await this.context.scope(this.collection, access, 'list');
    const guarded = await guardFilter(this.context, this.collection, access, filter);
    const records = await this.repository.find({
      ...(filterByTk ? { filterByTk: filterByTk as RecordKey } : {}),
      filter: { $and: [guarded, scope].filter(Boolean) as Filter[] },
    });
    return { records, named: Boolean(filterByTk) };
  }

  /** The action must touch exactly the records that were checked. */
  private limitTo(records: Model[], emptyResult: unknown) {
    if (!records.length) {
      return this.finish(emptyResult);
    }
    if (this.params.filter || this.params.forceUpdate) {
      this.params.filter = { [this.collection.model.primaryKeyAttribute]: { $in: this.keysOf(records) } };
    }
    return true;
  }

  private finish(result: unknown) {
    this.context.ctx.body = result;
    this.context.ctx.status = 200;
    return false;
  }
}

/** Adding or removing related records changes the source and links the target. */
async function checkLinkRequest(context: AccessContext, created: CreatedRecords) {
  const { ctx } = context;
  const { resourceName, actionName, sourceId, params } = ctx.action;
  const [sourceName, name] = resourceName.split('.');
  const source = context.db.getCollection(sourceName);
  const association = source?.model.associations[name];
  if (!association) {
    throw badRequest('Invalid collection "{{name}}"', { name: resourceName });
  }
  const { sourceKey } = source.getField(name) as unknown as { sourceKey: string };
  await authorizeRecords(context, source, 'update', [sourceId as RecordKey], { fields: [name], keyName: sourceKey });

  let submitted: unknown = params.filterByTk || params.filterByTks || params.values;
  if (isObject(submitted) && 'tk' in submitted) {
    submitted = submitted.tk;
  }
  if (typeof submitted === 'string' && actionName !== 'toggle') {
    submitted = submitted.split(',');
  }
  const checker = new ValueChecker(context, created);
  const target = context.target(association);
  // Items can be a key, or a key with the values to store on the link.
  const items = toArray(submitted);
  const keys = items.map((item) => (Array.isArray(item) ? item[0] : item));
  if (keys.some((key) => typeof key !== 'string' && typeof key !== 'number')) {
    throw badRequest('Invalid value for "{{name}}"', { name });
  }
  for (const item of items) {
    const through = (association as unknown as { through?: { model?: { name: string } } }).through?.model;
    if (Array.isArray(item) && through) {
      checker.throughValues(association, { [through.name]: item[1] });
    }
  }

  const keyName = relationKey(source, name);
  const records: Model[] = await source.repository.find({
    filter: { [sourceKey]: sourceId as string },
    appends: [name],
  });
  const current = relatedKeys(records[0], name, keyName).map(String);
  if (actionName === 'set') {
    const { hidden } = await checker.checkLinks(source, name, keys, records);
    if (hidden.length && !isToMany(association)) {
      await authorizeRecords(context, target, 'link', hidden, { keyName });
    } else {
      items.push(...hidden);
    }
  } else {
    const isRemoval = (key: RecordKey) =>
      actionName === 'remove' || (actionName === 'toggle' && current.includes(String(key)));
    const removed = !isToMany(association) && actionName === 'remove' ? current : keys.filter(isRemoval);
    const added = keys.filter((key) => !isRemoval(key) && !current.includes(String(key)));
    await authorizeLinks(context, created, { source, name, records, keyName, added, removed });
  }
  delete params.filterByTk;
  delete params.filterByTks;
  params.values = isToMany(association) && actionName !== 'toggle' ? items : items[0] ?? null;
}

/** Responses contain only what the user may read. Without read access that is the record key. */
async function limitResponse(context: AccessContext, collection: Collection, body: unknown): Promise<unknown> {
  if (Array.isArray(body)) {
    const items: unknown[] = [];
    for (const item of body) {
      items.push(await limitResponse(context, collection, item));
    }
    return items;
  }
  const record = body as Model;
  if (!record?.dataValues || !collection.model.primaryKeyAttribute) {
    return body;
  }
  const { primaryKeyAttribute, rawAttributes } = collection.model;
  const access = context.access(collection, 'record');
  const scope = access && (await context.scope(collection, access, 'record'));
  const target = { [primaryKeyAttribute]: record.get(primaryKeyAttribute) as RecordKey };
  const isVisible =
    access && (!scope || (await collection.repository.count({ filter: { $and: [scope, target] } })) > 0);
  // A copy, because workflows and other listeners may still use the record.
  return Object.fromEntries(
    Object.entries(record.toJSON()).filter(([name]) =>
      isVisible
        ? rawAttributes[name] && context.canReadField(collection, access, name)
        : recordKeys(collection).includes(name),
    ),
  );
}

/** Runs before the built-in association check, which would mark the request as allowed. */
export function createWriteGuard(resolver: AccessResolver) {
  return async function betterAclWriteGuard(ctx: Context, next: Next) {
    const { actionName, resourceName } = ctx.action;
    const { db } = resolver;
    const roles = getRoles(ctx);
    const action = actionName === 'move' ? 'move' : resolver.dataSource.acl.resolveActionAlias(actionName);
    const isLink = resourceName.includes('.') && LINK_ACTIONS.includes(actionName);
    // To work out the allowed actions of listed records, NocoBase runs these middlewares without a request.
    const isLookup = !ctx.req;
    if (
      !db ||
      isLookup ||
      roles.includes('root') ||
      !(isLink || action === 'move' || RECORD_ACTIONS.includes(action))
    ) {
      return next();
    }
    const collection = db.getCollection(ctx.permission?.resourceName || resourceName);
    if (!collection) {
      return next();
    }
    const context = new AccessContext(ctx, resolver, roles, db);
    const { params } = ctx.action;
    const [sourceName, relation] = resourceName.split('.');
    const links = linkCollection(context, db.getCollection(sourceName)?.model.associations[relation]);
    const involved = [
      sourceName,
      collection.name,
      ...(links ? [links.name] : []),
      ...(params.targetCollection ? [String(params.targetCollection)] : []),
      ...toArray(params.values)
        .filter(isObject)
        .flatMap((item) => (item.__collection ? [String(item.__collection)] : [])),
      ...valueTargets(context, collection, params.values),
      ...valueTargets(context, collection, params.targetScope),
      ...filterTargets(context, collection, params.filter),
    ];
    if (!involved.some((name) => resolver.isManaged(roles, name)) || (await isRequestAllowed(ctx, resolver))) {
      return next();
    }
    try {
      let created = new CreatedRecords(context);
      if (isLink) {
        await checkLinkRequest(context, created);
        if (created.pending) {
          watchCreatedRecords(ctx, db, collection, created);
        }
      } else {
        const request = new WriteRequest(context, collection, ctx.getCurrentRepository() as Repo);
        if (!(await request.check(action))) {
          return;
        }
        created = request.created;
      }
      // Errors from here on include those of new records, which are checked while they are saved.
      await created.run(next);
    } catch (error) {
      throwHttp(ctx, error);
    }
    if (!isLink && !['destroy', 'move', 'importXlsx'].includes(action)) {
      ctx.body = await limitResponse(context, collection, ctx.body);
    }
  };
}
