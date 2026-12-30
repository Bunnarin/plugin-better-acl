import type { Model } from '@nocobase/database';
import type { AccessContext } from '../access-context';
import type { RelationPlan } from './read-plan';

const related = (record: Model, name: string): Model[] => {
  const value = record.dataValues[name];
  return (Array.isArray(value) ? value : [value]).filter(Boolean);
};

function setRelated(record: Model, name: string, value: Model | Model[] | null) {
  record.dataValues[name] = value;
  record[name] = value;
}

/**
 * Removes related records that are out of scope: null for a single relation, left out of a list. The loader ignores
 * conditions on belongsTo and belongsToMany relations, so this cannot be done in the main query.
 */
export async function pruneRelations(context: AccessContext, records: Model[], relations: RelationPlan[]) {
  for (const relation of relations) {
    const { name, collection, scope } = relation;
    const primaryKey = collection.model.primaryKeyAttribute;
    const parents = records.filter((record) => record.dataValues[name]);
    const seen = new Set<Model>(parents);
    // Relations loaded with `recursively` hold further records of the same relation.
    if (collection.model.associations[name] === relation.association) {
      for (const parent of seen) {
        related(parent, name).forEach((child) => child.dataValues[name] && seen.add(child));
      }
    }
    const owners = [...seen];
    const children = owners.flatMap((owner) => related(owner, name));
    if (!children.length) {
      continue;
    }

    if (scope) {
      const ids = [...new Set(children.map((child) => child.dataValues[primaryKey]))];
      const visible = await collection.repository.find({
        fields: [primaryKey],
        filter: { $and: [scope, { [primaryKey]: { $in: ids } }] },
        context: context.ctx,
      });
      const visibleIds = new Set(visible.map((record: Model) => String(record.get(primaryKey))));
      for (const owner of owners) {
        const kept = related(owner, name).filter((child) => visibleIds.has(String(child.dataValues[primaryKey])));
        setRelated(owner, name, Array.isArray(owner.dataValues[name]) ? kept : kept[0] ?? null);
      }
    }

    const remaining = [...new Set(owners.flatMap((owner) => related(owner, name)))];
    await pruneRelations(context, remaining, relation.children);
    for (const child of remaining) {
      for (const key of relation.internal) {
        delete child.dataValues[key];
      }
    }
  }
}
