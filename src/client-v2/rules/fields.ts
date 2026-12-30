import type { Collection } from '@nocobase/flow-engine';

/** Foreign keys are found through the relations as well, because older ones lack the isForeignKey option. */
export function foreignKeysOf(collection: Collection): Set<string> {
  const keys = new Set<string>();
  for (const field of collection.getFields()) {
    if (field.options.isForeignKey) {
      keys.add(field.name);
    }
    if (['belongsTo', 'belongsToArray'].includes(field.type) && field.options.foreignKey) {
      keys.add(field.options.foreignKey);
    }
  }
  for (const other of collection.collectionManager.getCollections()) {
    for (const { type, options } of other.getFields()) {
      if (['hasOne', 'hasMany'].includes(type) && options.target === collection.name) {
        keys.add(options.foreignKey);
      }
      if (type === 'belongsToMany' && options.through === collection.name) {
        keys.add(options.foreignKey);
        keys.add(options.otherKey);
      }
    }
  }
  return keys;
}
