import type { Collection } from '@nocobase/database';
import type { Filter } from '../rule-store';
import { forbidden } from '../errors';
import { guardFilter, prefixFilter } from './filter-guard';
import type { AccessContext } from '../access-context';

interface Selection {
  field?: string | string[];
  alias?: string;
}

export interface AggregateQuery {
  measures?: Selection[];
  dimensions?: Selection[];
  orders?: Selection[];
  filter?: unknown;
}

export const selectionPath = (selection: Selection): string[] =>
  (Array.isArray(selection.field) ? selection.field : String(selection.field ?? '').split('.')).filter(Boolean);

/** Checks a chart or aggregate query and returns its filter, narrowed to the related records in scope. */
export async function guardAggregateQuery(
  context: AccessContext,
  collection: Collection,
  query: AggregateQuery,
): Promise<Filter | undefined> {
  const access = context.access(collection, 'list');
  if (!access) {
    throw forbidden(collection.name);
  }
  const selections = [...(query.measures || []), ...(query.dimensions || [])];
  const aliases = new Set(selections.map((item) => item.alias).filter(Boolean));
  const orders = (query.orders || []).filter((item) => !aliases.has(selectionPath(item).join('.')));
  const scopes = new Map<string, Filter>();
  for (const selection of [...selections, ...orders]) {
    const path = selectionPath(selection);
    if (path.length) {
      for (const relation of await context.checkPath(collection, access, path)) {
        scopes.set(relation.path, prefixFilter(relation.filter, relation.path));
      }
    }
  }
  const filter = await guardFilter(context, collection, access, query.filter);
  const parts = [filter, ...scopes.values()].filter((part): part is Filter =>
    Boolean(part && Object.keys(part).length),
  );
  return parts.length > 1 ? { $and: parts } : parts[0] ?? filter;
}
