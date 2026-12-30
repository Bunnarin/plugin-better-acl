import type { Collection } from '@nocobase/database';
import type { Association } from 'sequelize';
import type { Filter } from '../rule-store';
import type { ReadAccess } from '../access';
import { recordKeys } from '../access';
import { forbidden } from '../errors';
import type { AccessContext } from '../access-context';

/** A loaded relation whose response must be limited to the records in scope. */
export interface RelationPlan {
  name: string;
  association: Association;
  collection: Collection;
  scope: Filter | null;
  /** Attributes loaded for internal use only. */
  internal: string[];
  children: RelationPlan[];
}

export interface ReadPlan {
  fields?: string[];
  appends: string[];
  relations: RelationPlan[];
}

interface RelationRequest {
  whole: boolean;
  /** Named in `fields`; these narrow a whole relation. */
  projected: Set<string>;
  /** Named in `appends`. */
  appended: Set<string>;
  options: string;
  children: Map<string, RelationRequest>;
}

const newRequest = (): RelationRequest => ({
  whole: false,
  projected: new Set(),
  appended: new Set(),
  options: '',
  children: new Map(),
});

export function toList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const items = typeof value === 'string' ? value.split(',') : Object.values(value as object);
  return items.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** Names of all relation targets a path goes through. Unknown segments end the walk. */
export function relationTargets(context: AccessContext, root: Collection, path: string[]): string[] {
  const names: string[] = [];
  let collection = root;
  for (const segment of path) {
    const association = collection?.model.associations[segment];
    if (!association) {
      break;
    }
    collection = context.target(association);
    if (!collection) {
      break;
    }
    names.push(collection.name);
  }
  return names;
}

function addPath(
  context: AccessContext,
  root: Collection,
  requests: Map<string, RelationRequest>,
  raw: string,
  source: 'projected' | 'appended',
) {
  const optionsStart = raw.indexOf('(');
  const path = (optionsStart === -1 ? raw : raw.slice(0, optionsStart)).split('.');
  const options = optionsStart === -1 ? '' : raw.slice(optionsStart);
  let collection = root;
  let level = requests;
  let request: RelationRequest | undefined;
  for (const segment of path) {
    const association = collection.model.associations[segment];
    if (!association) {
      // Removed fields are ignored. They must not reach the database.
      if (request && collection.model.rawAttributes[segment]) {
        request[source].add(segment);
      }
      return;
    }
    request = level.get(segment) ?? newRequest();
    request.options = request.options || options;
    level.set(segment, request);
    level = request.children;
    collection = context.target(association);
    if (!collection) {
      return;
    }
  }
  if (request) {
    request.whole = true;
  }
}

function selectable(collection: Collection, access: ReadAccess): string[] | null {
  return access.fields && [...access.fields].filter((name) => collection.model.rawAttributes[name]);
}

async function planRelations(
  context: AccessContext,
  source: Collection,
  sourceAccess: ReadAccess,
  requests: Map<string, RelationRequest>,
  except: string[],
  prefix = '',
): Promise<{ appends: string[]; relations: RelationPlan[] }> {
  const appends: string[] = [];
  const relations: RelationPlan[] = [];
  for (const [name, request] of requests) {
    const path = `${prefix}${name}`;
    if (except.includes(path)) {
      continue;
    }
    const association = source.model.associations[name];
    if (!context.canReadField(source, sourceAccess, name)) {
      throw forbidden(path);
    }
    const { collection, access, mode } = context.relationAccess(association, path);
    const named = request.projected.size || !request.whole ? [...request.projected, ...request.appended] : null;
    const denied = named?.find((field) => !context.canReadField(collection, access, field));
    if (denied) {
      throw forbidden(`${path}.${denied}`);
    }
    for (const [key, value] of new URLSearchParams(request.options.replace(/^\(|\)$/g, ''))) {
      if (/^sort\b/.test(key)) {
        for (const item of toList(value) ?? []) {
          await context.checkPath(collection, access, item.replace(/^-/, '').split('.'));
        }
      }
    }

    const isExcluded = (field: string) => except.includes(`${path}.${field}`);
    const hasExclusion = except.some((item) => item.startsWith(`${path}.`));
    let attributes = named ?? selectable(collection, access);
    if (!attributes && hasExclusion) {
      attributes = Object.keys(collection.model.rawAttributes);
    }
    attributes = attributes && [...new Set(attributes)].filter((field) => !isExcluded(field));
    const keys = recordKeys(collection);
    const internal = attributes ? keys.filter((key) => !attributes?.includes(key)) : [];

    const nested = await planRelations(context, collection, access, request.children, except, `${path}.`);
    appends.push(
      ...(attributes
        ? [...attributes, ...internal].map((field) => `${path}.${field}${request.options}`)
        : [`${path}${request.options}`]),
      ...nested.appends,
    );
    const scope = await context.scope(collection, access, mode);
    if (scope && !collection.model.primaryKeyAttribute) {
      throw forbidden(path);
    }
    relations.push({ name, association, collection, scope, internal, children: nested.relations });
  }
  return { appends, relations };
}

/** Turns the requested fields and appends into exactly what the roles may read. */
export async function planRead(
  context: AccessContext,
  collection: Collection,
  access: ReadAccess,
  params: { fields?: unknown; appends?: unknown; except?: unknown },
): Promise<ReadPlan> {
  const requested = toList(params.fields);
  const except = toList(params.except) ?? [];
  const requests = new Map<string, RelationRequest>();
  let fields: string[] | null;
  if (requested) {
    const named: string[] = [];
    for (const field of requested) {
      if (collection.model.associations[field.split(/[.(]/)[0]]) {
        addPath(context, collection, requests, field, 'projected');
      } else if (collection.model.rawAttributes[field]) {
        if (!context.canReadField(collection, access, field)) {
          throw forbidden(field);
        }
        named.push(field);
      }
    }
    fields = named;
  } else {
    fields = selectable(collection, access);
    if (!fields && except.length) {
      fields = Object.keys(collection.model.rawAttributes);
    }
  }
  for (const append of toList(params.appends) ?? []) {
    addPath(context, collection, requests, append, 'appended');
  }
  const planned = await planRelations(context, collection, access, requests, except);
  if (fields) {
    fields = fields.filter((field) => !except.includes(field));
    // An empty list would select nothing and break the query.
    fields = fields.length ? fields : recordKeys(collection);
  }
  return { ...planned, fields: fields ?? undefined };
}
