import { AsyncLocalStorage } from 'async_hooks';
import type { Context } from '@nocobase/actions';
import type { Collection, Database, Model, Transaction } from '@nocobase/database';
import type { AccessContext } from '../access-context';
import { recordFilter } from '../access';
import { isForeignKeyField } from '../foreign-keys';
import { authorizePermission, authorizeRecords, type RecordKey } from './authorize';

interface HookOptions {
  context?: Context;
  transaction?: Transaction;
}

interface Expected {
  collection: Collection;
  fields: Set<string>;
  created: RecordKey[];
}

/**
 * A rule for new records can depend on values that only exist once the record is saved, such as defaults and relations.
 * New records are therefore checked inside the transaction that creates them, and a failure rolls everything back.
 */
export class CreatedRecords {
  private expected = new Map<string, Expected>();
  private links = new Map<string, Collection>();
  /** Set when no event follows the creation of relations. Records are then checked as soon as they are inserted. */
  immediate = false;

  constructor(private context: AccessContext) {}

  get pending() {
    return this.expected.size + this.links.size > 0;
  }

  expect(collection: Collection, fields: string[]) {
    const permission = this.context.resolver.permission(this.context.roles, collection, 'create');
    if (recordFilter(collection, permission, fields) === null) {
      return;
    }
    const entry = this.expected.get(collection.name) || { collection, fields: new Set<string>(), created: [] };
    fields.forEach((field) => entry.fields.add(field));
    this.expected.set(collection.name, entry);
  }

  /** The next records in this link collection are created by the request and must meet its rules. */
  expectLinks(links: Collection) {
    this.links.set(links.name, links);
  }

  async addLinks(instances: Model[], transaction?: Transaction) {
    const links = this.links.get(instances[0]?.constructor.name);
    if (!links) {
      return;
    }
    const permission = this.context.resolver.linkRecordPermission(this.context.roles, links, 'create');
    const { primaryKeyAttributes, rawAttributes } = links.model;
    // Link records often have no key of their own, so they are identified by all of their columns that are references.
    const names = primaryKeyAttributes.length
      ? primaryKeyAttributes
      : Object.keys(rawAttributes).filter((name) => isForeignKeyField(links, name));
    for (const instance of instances) {
      const [first, ...rest] = names;
      await authorizePermission(this.context, links, permission, [instance.get(first) as RecordKey], {
        keyName: first,
        within: Object.fromEntries(rest.map((name) => [name, instance.get(name)])),
        transaction,
      });
    }
  }

  /** Core does not pass the request on when it creates links, so they are recognised by the call they come from. */
  async run(next: () => Promise<unknown>) {
    try {
      await linkRequests.run({ records: this }, next);
    } finally {
      // Work that outlives the request, such as a workflow, keeps the storage but is not restricted.
      this.links.clear();
    }
  }

  async add(instances: Model[], transaction?: Transaction) {
    for (const instance of instances) {
      const collection = this.context.db.getCollection(instance.constructor.name);
      const entry = collection && this.expected.get(collection.name);
      entry?.created.push(instance.get(collection.model.primaryKeyAttribute) as RecordKey);
    }
    if (this.immediate) {
      await this.check(transaction);
    }
  }

  async check(transaction?: Transaction) {
    for (const entry of this.expected.values()) {
      const keys = entry.created.splice(0);
      if (keys.length) {
        await authorizeRecords(this.context, entry.collection, 'create', keys, {
          fields: [...entry.fields],
          transaction,
        });
      }
    }
  }
}

const linkRequests = new AsyncLocalStorage<{ records: CreatedRecords }>();
const requests = new WeakMap<object, CreatedRecords>();
const watched = new WeakMap<Database, Set<string>>();

export function watchCreatedRecords(ctx: Context, db: Database, rootCollection: Collection, records: CreatedRecords) {
  requests.set(ctx, records);
  let collections = watched.get(db);
  if (!collections) {
    collections = new Set();
    watched.set(db, collections);
    db.on(
      'afterCreate',
      (instance: Model, options: HookOptions) =>
        options?.context && requests.get(options.context)?.add([instance], options.transaction),
    );
    db.on(
      'afterBulkCreate',
      (instances: Model[], options: HookOptions) =>
        options?.context && requests.get(options.context)?.add(instances, options.transaction),
    );
    db.on(
      'afterBulkCreate',
      (instances: Model[], options: HookOptions) =>
        linkRequests.getStore()?.records.addLinks(instances, options?.transaction),
    );
  }
  if (!collections.has(rootCollection.name)) {
    collections.add(rootCollection.name);
    const check = (_instance: Model, options: HookOptions) =>
      options?.context && requests.get(options.context)?.check(options.transaction);
    db.on(`${rootCollection.name}.afterCreateWithAssociations`, check);
    db.on(`${rootCollection.name}.afterUpdateWithAssociations`, check);
  }
}
