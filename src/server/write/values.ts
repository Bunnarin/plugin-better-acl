import type { Collection, Model, RelationField } from '@nocobase/database';
import { isPlainObject } from '@nocobase/utils';
import { isEqual } from 'lodash';
import type { Association } from 'sequelize';
import type { AccessContext } from '../access-context';
import { isToMany } from '../access-context';
import { grantsField } from '../access';
import { badRequest } from '../errors';
import { relationsStoredIn } from '../foreign-keys';
import { authorizeFields, authorizeRecords, type RecordKey } from './authorize';
import type { CreatedRecords } from './created-records';
import { authorizeLinks, authorizeNewLinks } from './links';

export type Values = Record<string, unknown>;

const isObject = (value: unknown): value is Values => isPlainObject(value);
const isEmpty = (value: unknown) => value === null || value === undefined;
const toArray = (value: unknown) => (Array.isArray(value) ? value : [value]).filter((item) => !isEmpty(item));

function sameValue(stored: unknown, submitted: unknown) {
  if (isEmpty(stored) || isEmpty(submitted)) {
    return isEmpty(stored) && isEmpty(submitted);
  }
  const [a, b] = [stored, submitted].map((value) => JSON.parse(JSON.stringify(value)));
  // Databases return large and decimal numbers as text.
  return isEqual(a, b) || (typeof a !== 'object' && typeof b !== 'object' && String(a) === String(b));
}

export function relationKey(collection: Collection, name: string): string {
  const field = collection.getField(name) as RelationField;
  const association = collection.model.associations[name];
  return field.type === 'hasOne' ? association.target.primaryKeyAttribute : field.targetKey;
}

export const relatedKeys = (record: Model, name: string, key: string): RecordKey[] =>
  toArray(record.dataValues[name]).map((related: Model) => related.get(key) as RecordKey);

/** Checks submitted values and returns only what has to be written. */
export class ValueChecker {
  constructor(
    private context: AccessContext,
    private created: CreatedRecords,
    private updateAssociationValues: string[] = [],
  ) {}

  async create(collection: Collection, values: Values, path = ''): Promise<Values> {
    collection = this.childCollection(collection, values);
    const permission = this.context.resolver.permission(this.context.roles, collection, 'create');
    const result: Values = {};
    for (const [name, value] of Object.entries(values)) {
      // An empty value on a new record is the same as leaving the field out.
      const isBlank = isEmpty(value) || (Array.isArray(value) && !value.length);
      const isAllowed = permission.allows.some((grant) => grantsField(grant, collection, name));
      if (this.isKnown(collection, name) && (isAllowed || !isBlank)) {
        result[name] = value;
      }
    }
    const fields = Object.keys(result);
    // Report forbidden fields before looking at related records.
    authorizeFields(
      collection,
      permission,
      fields.filter((name) => !this.isIgnoredRelation(collection, name, result[name], path)),
    );
    await this.checkRelations(collection, result, [], path);
    this.created.expect(collection, Object.keys(result));
    return this.withCollection(result, values);
  }

  /** `records` hold the stored values when the request names its records, so that unchanged values can be ignored. */
  async update(collection: Collection, values: Values, records: Model[], compare: boolean, path = '') {
    collection = this.childCollection(collection, values);
    const access = this.context.access(collection, 'record');
    const { rawAttributes, primaryKeyAttribute } = collection.model;
    const keys = records.map((record) => String(record.get(primaryKeyAttribute)));
    // Forms send back what they loaded. Only readable values are compared, because a match would confirm a guess.
    const canCompare = compare && (await this.visibleKeys(collection, primaryKeyAttribute, keys)).size === keys.length;
    const result: Values = {};
    for (const [name, value] of Object.entries(values)) {
      if (!this.isKnown(collection, name)) {
        continue;
      }
      const unchanged =
        canCompare &&
        rawAttributes[name] &&
        access &&
        this.context.canReadField(collection, access, name) &&
        records.every((record) => sameValue(record.get(name), value));
      if (!unchanged) {
        result[name] = value;
      }
    }
    await this.checkRelations(collection, result, records, path);
    const fields = Object.keys(result);
    if (path && !fields.length) {
      // A form also sends the related records that were not edited.
      return result;
    }
    await authorizeRecords(this.context, collection, 'update', keys, { fields });
    return this.withCollection(result, values);
  }

  private isKnown(collection: Collection, name: string) {
    return Boolean(collection.model.rawAttributes[name] || collection.model.associations[name]);
  }

  private childCollection(collection: Collection, values: Values): Collection {
    const name = values.__collection;
    if (isEmpty(name) || name === collection.name) {
      return collection;
    }
    const child = this.context.db.getCollection(String(name));
    if (!child || !this.context.db.inheritanceMap.isParentNode(collection.name) || !this.isChild(collection, child)) {
      throw badRequest('Invalid collection "{{name}}"', { name });
    }
    return child;
  }

  private isChild(parent: Collection, child: Collection) {
    return this.context.db.inheritanceMap.getChildren(parent.name).has(child.name);
  }

  private withCollection(result: Values, values: Values): Values {
    return isEmpty(values.__collection) ? result : { ...result, __collection: values.__collection };
  }

  /** Related objects without a key change nothing unless nested editing was requested. */
  private isIgnoredRelation(collection: Collection, name: string, value: unknown, path: string) {
    if (!collection.model.associations[name] || this.updateAssociationValues.includes(path + name)) {
      return false;
    }
    const items = toArray(value);
    const key = relationKey(collection, name);
    return items.length > 0 && items.every((item) => isObject(item) && isEmpty(item[key]));
  }

  private async checkRelations(collection: Collection, values: Values, records: Model[], path: string) {
    const { associations, rawAttributes } = collection.model;
    const names = Object.keys(values).filter((name) => associations[name]);
    const current = await this.loadRelations(collection, records, [
      ...names,
      ...Object.keys(values).flatMap((name) => (rawAttributes[name] ? relationsStoredIn(collection, name) : [])),
    ]);
    for (const name of names) {
      if (this.isIgnoredRelation(collection, name, values[name], path)) {
        delete values[name];
        continue;
      }
      const next = await this.checkRelation(collection, name, values[name], current, path);
      if (next.changed || !records.length) {
        values[name] = next.value;
      } else {
        delete values[name];
      }
    }
    // Writing a permitted foreign key changes the relation just as well.
    for (const name of Object.keys(values).filter((item) => rawAttributes[item])) {
      for (const relation of relationsStoredIn(collection, name)) {
        const { hidden } = await this.checkLinks(collection, relation, toArray(values[name]) as RecordKey[], current);
        await authorizeRecords(this.context, this.target(collection.model.associations[relation]), 'link', hidden, {
          keyName: relationKey(collection, relation),
        });
      }
    }
  }

  async loadRelations(collection: Collection, records: Model[], names: string[]): Promise<Model[]> {
    if (!records.length || !names.length) {
      return [];
    }
    const { primaryKeyAttribute } = collection.model;
    return collection.repository.find({
      filter: { [primaryKeyAttribute]: { $in: records.map((record) => record.get(primaryKeyAttribute) as RecordKey) } },
      appends: [...new Set(names)],
    });
  }

  private target(association: Association) {
    return this.context.target(association);
  }

  /**
   * Checks which records are linked and unlinked. Returns the linked records that the user cannot see; a list that lacks
   * them was not meant to unlink them.
   */
  async checkLinks(collection: Collection, name: string, submitted: RecordKey[], current: Model[]) {
    const association = collection.model.associations[name];
    const target = this.target(association);
    const keyName = relationKey(collection, name);
    const next = new Set(submitted.map(String));
    const previous = current.map((record) => relatedKeys(record, name, keyName).map(String));
    const linked = new Set(previous.flat());
    const removed = [...linked].filter((key) => !next.has(key));
    let hidden: string[] = [];
    if (removed.length && (isToMany(association) || !next.size)) {
      const visible = await this.visibleKeys(target, keyName, removed);
      hidden = removed.filter((key) => !visible.has(key));
      if (hidden.length && current.length > 1) {
        // The records have different hidden relations, so one list of values cannot keep them all.
        await authorizeRecords(this.context, target, 'link', hidden, { keyName });
        hidden = [];
      }
    }
    const added = [...next].filter((key) => !previous.length || previous.some((keys) => !keys.includes(key)));
    const unlinked = removed.filter((key) => !hidden.includes(key));
    await authorizeLinks(this.context, this.created, {
      source: collection,
      name,
      records: current,
      keyName,
      added,
      removed: unlinked,
    });
    return { hidden, changed: added.length > 0 || unlinked.length > 0 };
  }

  private async visibleKeys(collection: Collection, keyName: string, keys: string[]) {
    const access = this.context.access(collection, 'record');
    if (!access) {
      return new Set<string>();
    }
    const scope = await this.context.scope(collection, access, 'record');
    const targets = { [keyName]: { $in: keys } };
    const records: Model[] = await collection.repository.find({ filter: scope ? { $and: [scope, targets] } : targets });
    return new Set(records.map((record) => String(record.get(keyName))));
  }

  private async checkRelation(collection: Collection, name: string, value: unknown, current: Model[], path: string) {
    const association = collection.model.associations[name];
    const target = this.target(association);
    const keyName = relationKey(collection, name);
    const nested = this.updateAssociationValues.includes(path + name);
    const items = toArray(value);
    const keys: RecordKey[] = [];
    for (const item of items) {
      const key = isObject(item) ? item[keyName] : item;
      if (!isEmpty(key)) {
        if (typeof key !== 'string' && typeof key !== 'number') {
          throw badRequest('Invalid value for "{{name}}"', { name: path + name });
        }
        keys.push(key);
      } else if (!nested) {
        // Leaving the item out would unlink it.
        throw badRequest('Every related record in "{{name}}" needs its key', { name: path + name });
      }
    }

    const existing: Model[] =
      nested && keys.length ? await target.repository.find({ filter: { [keyName]: { $in: keys } } }) : [];
    const stored = new Map(existing.map((record) => [String(record.get(keyName)), record]));
    const linkKeys = nested ? keys.filter((key) => stored.has(String(key))) : keys;
    const links = await this.checkLinks(collection, name, linkKeys, current);

    let written = false;
    const next: unknown[] = [];
    for (const item of items) {
      if (!nested || !isObject(item)) {
        next.push(isObject(item) ? item[keyName] : item);
        continue;
      }
      const record = stored.get(String(item[keyName]));
      const through = this.throughValues(association, item);
      if (record) {
        const changes = await this.update(target, item, [record], true, `${path}${name}.`);
        written = written || Object.keys(changes).length > 0 || Object.keys(through).length > 0;
        next.push({ ...changes, ...through, [keyName]: record.get(keyName) });
      } else {
        written = true;
        authorizeNewLinks(this.context, association, this.created);
        next.push({ ...(await this.create(target, item, `${path}${name}.`)), ...through });
      }
    }
    if (isToMany(association)) {
      return { value: [...next, ...links.hidden], changed: links.changed || written };
    }
    return { value: next[0] ?? null, changed: links.changed || written };
  }

  /** Values stored on the link between two records. */
  throughValues(association: Association, item: Values): Values {
    const model = (association as unknown as { through?: { model?: { name: string } } }).through?.model;
    if (!model || !isObject(item[model.name])) {
      return {};
    }
    const values = item[model.name] as Values;
    const collection = this.context.db.getCollectionByModelName(model.name);
    if (collection && this.context.resolver.isManaged(this.context.roles, collection.name)) {
      const permission = this.context.resolver.permission(this.context.roles, collection, 'create');
      authorizeFields(collection, permission, Object.keys(values));
      if (permission.denies.length || permission.allows.every((grant) => grant.condition)) {
        throw badRequest('"{{name}}" has conditional rules and must be edited directly', { name: collection.name });
      }
    }
    return { [model.name]: values };
  }
}
