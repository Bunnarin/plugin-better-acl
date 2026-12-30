import type { Collection } from '@nocobase/database';

/** Relations of this collection that store their link in the given attribute. */
export function relationsStoredIn(collection: Collection, attribute: string): string[] {
  return Object.entries(collection.model.associations)
    .filter(
      ([, association]) =>
        ['BelongsTo', 'BelongsToArray'].includes(association.associationType) && association.foreignKey === attribute,
    )
    .map(([name]) => name);
}

/** Whether a many-to-many relation stores its links in this collection. */
export function storesLinks(collection: Collection): boolean {
  return [...collection.db.collections.values()].some((other) =>
    Object.values(other.model.associations).some((association) => {
      const { through } = association as { through?: { model: { name: string } } };
      return association.associationType === 'BelongsToMany' && through?.model.name === collection.model.name;
    }),
  );
}

/**
 * The isForeignKey option is missing on keys that were created together with their collection, so association
 * definitions on both sides of the relation are checked as well.
 */
export function isForeignKeyField(collection: Collection, name: string): boolean {
  if (collection.getField(name)?.options?.isForeignKey === true) {
    return true;
  }
  if (relationsStoredIn(collection, name).length) {
    return true;
  }
  for (const other of collection.db.collections.values()) {
    for (const field of other.fields.values()) {
      const { type, target, through, foreignKey, otherKey } = field.options;
      if (['hasOne', 'hasMany'].includes(type) && target === collection.name && foreignKey === name) {
        return true;
      }
      if (type === 'belongsToMany' && through === collection.name && [foreignKey, otherKey].includes(name)) {
        return true;
      }
    }
  }
  return false;
}
