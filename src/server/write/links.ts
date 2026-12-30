import type { Collection, Model } from '@nocobase/database';
import type { Association } from 'sequelize';
import type { AccessContext } from '../access-context';
import { recordFilter } from '../access';
import { relationsStoredIn } from '../foreign-keys';
import { authorizeFields, authorizePermission, authorizeRecords, type RecordKey } from './authorize';
import type { CreatedRecords } from './created-records';

type ManyToMany = Association & {
  sourceKey: string;
  otherKey: string;
  through: { model: { name: string } };
};

/** The collection that stores the links of a many-to-many relation. */
export function linkCollection(context: AccessContext, association?: Association): Collection | undefined {
  return association?.associationType === 'BelongsToMany'
    ? context.db.getCollectionByModelName((association as ManyToMany).through.model.name)
    : undefined;
}

/** Adding a link creates a record in the link collection. Its conditions are checked once that record exists. */
export function authorizeNewLinks(context: AccessContext, association: Association, created: CreatedRecords) {
  const links = linkCollection(context, association);
  if (!links || !context.resolver.isManaged(context.roles, links.name)) {
    return;
  }
  const permission = context.resolver.linkRecordPermission(context.roles, links, 'create');
  authorizeFields(links, permission, []);
  if (recordFilter(links, permission) !== null) {
    created.expectLinks(links);
  }
}

interface LinkChange {
  source: Collection;
  name: string;
  /** The source records with their current values. Empty when they are new. */
  records: Model[];
  /** Attribute of the related records that the keys refer to. */
  keyName: string;
  added: RecordKey[];
  removed: RecordKey[];
}

/**
 * The related records must be readable, and the rules of the collection that stores the link apply: creating and deleting
 * for a link collection, and deny rules on editing for a foreign key in the related record.
 */
export async function authorizeLinks(
  context: AccessContext,
  created: CreatedRecords,
  { source, name, records, keyName, added, removed }: LinkChange,
) {
  const association = source.model.associations[name];
  const target = context.target(association);
  const changed = [...added, ...removed];
  if (!changed.length) {
    return;
  }
  await authorizeRecords(context, target, 'link', changed, { keyName });

  const { foreignKey } = association;
  if (association.associationType === 'HasMany' || association.associationType === 'HasOne') {
    const permission = context.resolver.permission(context.roles, target, 'update');
    // The permission to edit the relation field on the source allows the change, so only deny rules matter here.
    const allows = [{ role: '', condition: null, fields: null, maxPageSize: null, anyField: true }];
    const fields = [foreignKey, ...relationsStoredIn(target, foreignKey)];
    if (permission.denies.length) {
      await authorizePermission(context, target, { allows, denies: permission.denies }, changed, { fields, keyName });
    }
    return;
  }

  const links = linkCollection(context, association);
  if (!links || !context.resolver.isManaged(context.roles, links.name)) {
    return;
  }
  if (added.length) {
    authorizeNewLinks(context, association, created);
  }
  if (removed.length) {
    const { sourceKey, otherKey } = association as ManyToMany;
    const permission = context.resolver.linkRecordPermission(context.roles, links, 'destroy');
    await authorizePermission(context, links, permission, removed, {
      keyName: otherKey,
      within: { [foreignKey]: { $in: records.map((record) => record.get(sourceKey) as RecordKey) } },
    });
  }
}
