# Better access control

Adds reusable allow and deny rules on top of the built-in access control plugin. They cover reading, writing and linking records.

**Keep `@nocobase/plugin-acl` enabled.** This plugin extends it and does not replace it. The `root` role is never restricted.

## How it works

A rule belongs to one collection and can be used by many roles.

- A role **without an allow rule** on a collection keeps its built-in permissions, minus its deny rules.
- A role **with an allow rule** on a collection is governed by its rules alone. Actions that no rule allows are denied, including actions you did not think of. Disabling the rule does not bring the built-in permissions back; removing it does.
- A deny rule always wins, also over an allow rule of another role of the user.

Manage rules in the settings under **Users & Permissions > Permission rules**. The page is separate from **Roles & Permissions**, which still manages roles, menus, system permissions and the built-in permissions. It needs the `pm.better-acl.rules` permission. Its holders can only change roles within their own permissions, see [Escalation prevention](#escalation-prevention).

| Option | Default | Meaning |
| --- | --- | --- |
| `title` | required | Shown when the rule blocks a request, unless `message` is set |
| `effect` | `allow` | `allow` or `deny` |
| `actions` | required | Any of `get`, `list`, `create`, `update`, `destroy`, `export` |
| `condition` | `null` | Filter for the records the rule applies to. `null` means all records. It can also test variables, see below |
| `fields` | `null` | Allow rules must list the permitted fields and relations. On a deny rule, `null` denies the whole record |
| `message` | `null` | Error message. The page only offers it for deny rules |
| `enabled` | `true` | |
| `dataSourceKey` | `main` | Data source of the collection |
| `maxPageSize` | `null` | Most records one list request returns, also when it asks for more or for all of them. `null` means no limit |
| `isDefault` | `false` | Makes it a rule of the collection: it applies to every role without its own or inherited permissions there. The page sets this when no role is selected. It is not derived from an empty `roles`, so a rule whose last role is deleted applies to nobody |
| `overridesInherited` | `false` | For its actions, the roles of the rule inherit nothing on the collection |
| `allowNewFields` | `false` | Add new fields to an allow rule when they are created (main data source only). Foreign keys are never added |

A condition can have a variable on the left: a field of the current user (`{{$user.faculty.id}}`), the current role (`{{$nRole}}`) or an entry of "Variables and secrets" (`{{$env.NAME}}`). The same variables work on the right. If a variable no longer exists, an allow rule matches nothing and a deny rule blocks every record. This rule shows science students to users of faculty 1; a second rule can do the same for another faculty:

```json
{ "$and": [{ "{{$user.faculty.id}}": { "$eq": 1 } }, { "department": { "$eq": "science" } }] }
```

A condition on related records holds as soon as **one** of them matches. Add `"$every": true` next to the operator, or choose "All" in front of the field on the page, to require that **all** of them match. This condition limits a rule to users who have no role above admin:

```json
{ "roles": { "higherThanAdmin": { "$isFalsy": true, "$every": true } } }
```

A record without related records meets such a condition. Add a "is not empty" condition on the relation to leave it out.

`list` is also required for charts, aggregate queries, exports and to-many relations. Exports need `export` as well.

## Duplicating a role

Select a role under **Effective permissions** and choose **Duplicate role**. The copy gets the same built-in permissions in every data source, rules, inherited roles, menus, button permissions and other links that plugins store for roles.

- Not copied: the users and departments of the role, being the default role, and links from the roles to your own collections.
- Rules are not doubled. The new role is added to the rules of the original, so editing such a rule changes both roles.
- A condition that names the original role ("Current role is ...") does not match the copy.
- It needs the permission to manage roles, and only someone who has all permissions of the original can copy it. `root` cannot be copied.

## Uploaded files

A file link (`/files/...`) leads to the address of the file itself (`/storage/uploads/...`), which NocoBase opens for every signed-in user. This plugin applies the rules of the file collection there too: a user needs "View one record" or list access to the file's record.

- If several records use the same file, the user must have access to all of them.
- Attachment fields (the `attachments` collection), files without a record and storages marked as public are not restricted.
- It covers the local storage under `storage/uploads`, served by NocoBase itself or by the nginx and Caddy configurations that NocoBase generates. A proxy that serves the files on its own must send the address as `X-Original-URI` when it asks `auth:checkLegacyFileAccess`. Without it, every file is refused.
- With `LEGACY_LOCAL_STORAGE_PUBLIC_ACCESS=true`, nothing is checked.
- Each request looks up the file name in the file collections, so add an index on `filename` if they are very large.

## Inheritance and defaults

**Effective permissions** on the rules page chooses which roles a role inherits from, also over several levels. A role inherits rules, built-in permissions, menus and plugin permissions. Circles and the `root` role are rejected.

For each role and collection, the first of these that exists counts:

1. Its own and inherited allow rules, and individual built-in permissions on the collection
2. The default rules of the collection
3. General built-in permissions, its own and inherited

- A rule **adds** to what the role inherits. Inherited deny rules still apply.
- A rule with "Replace inherited permissions" cuts off everything inherited on the collection for its actions, including deny rules. The deny rule still applies to a user who also has the other role directly.
- Menus and plugin permissions can only be added to, not taken away from an heir.
- Default rules never allow anything to visitors who are not signed in.
- "Current role" in a condition means the role of the user, not the ones it inherits from.
- If the saved inheritance is damaged, all access is denied for every role except `root`.

After updating the plugin, run `yarn nocobase upgrade`. **Until the new table and columns exist, access is denied for every role except `root`.**

## Escalation prevention

Nobody except `root` can assign, remove or change a role that has more permissions than their own active role (or their combined roles in union mode). This covers user and role forms, relation actions, nested records, imports, departments, built-in permissions, rules and inheritance. The request fails with `ROLE_ESCALATION` and names a missing permission.

- A role that is changed must be within the permissions of the user **before and after** the change. This also applies to their own role.
- Deleting a user counts as removing their roles.
- `root` can never be assigned, not even by `root`.
- Compared are actions, fields, conditions, deny rules, page size limits, plugin permissions, visible menus and the general permissions for new collections.
- Conditions count as equal only when the role's condition literally contains the user's own. In doubt the request is refused. Sharing one rule between roles avoids this. Conditions on the current role are never treated as equal.
- This holds for each data source. After adding an external data source, `root` has to give the administrators' role permissions there before they can pass them on.
- Someone who reduces their own role cannot widen it again.
- Everyone may assign the default role, because new users get it anyway.
- Workflows and other server code are not restricted.

Some plugin permissions amount to full control, for example the plugin manager and workflows. A user who has them can work around these checks.

**Effective permissions** on the rules page shows what a role may do in the end and where it comes from. A tree shows all roles, with the roles that inherit from a role below it. Select a role there to see its permissions, edit its description and choose the roles it inherits from.

## Checks

The rules page checks the saved rules when it opens and after each change, and lists possible problems above the rules. Nothing is changed or blocked.

- **Errors:** invalid rules, missing collections, conditions with missing fields or variables.
- **Contradictions:** an allow rule that a deny rule of the same role always cancels, completely or for some fields. A deny rule that only covers some of the records is normal use and is not reported.
- **No effect:** rules that another one already covers, replacing rules that change nothing, rules without roles, limits that a lower one overrides, deny rules on deleting that name fields.
- **Relations:** relations that the role can see or edit without access to the related records.
- **Forms:** fields or records that can be edited but not seen, required fields that cannot be set on creation.
- **Surprises:** exports without list access or beyond the page size, field denials that hide the field on every record, foreign keys that are written without a check, roles that may assign roles but have too few permissions to assign any.

Conditions are only compared literally, as for escalation. Two conditions that mean the same but are written differently are not recognised, so an empty list is no proof that the rules are right. Built-in permissions are only checked where rules depend on them.

## Reading

- Fields that do not exist are ignored. Existing fields that are not allowed return 403, also in filters and sorting.
- Related records use the rules of their own collection. Hidden ones are `null` for a single relation and left out of a list.
- `fields: ["id", "person.name"]` returns only those fields. Join keys are not returned.

## Writing

- A field that is not allowed returns 403, unless its value is unchanged. Forms can therefore send back what they loaded.
- Foreign keys are blocked unless a rule names them. Use the relation field instead.
- `update` and `destroy` conditions are checked on the record before the change. `create` conditions are checked on the saved record, and a failure rolls it back.
- Bulk requests succeed or fail as a whole. A filter selects only from the records the user can see.
- Linking and unlinking need `update` on the source with the relation field, and a related record that the user can read. `classes:update` and `classes/1/students:add` follow the same rules. The rules of the collection that stores the link apply as well:
  - Many-to-many: a rule on the link collection, for example `student_class`. `create` controls linking and `destroy` controls unlinking. Its conditions can use the fields of the link record. A role without an allow rule there may link freely, minus its deny rules.
  - One-to-many: deny rules on `update` for the foreign key or relation field of the related record.
- To limit one field further, leave it out of the general rule and add a second allow rule for that field with its own condition.
- Related records that the user cannot see stay linked when a form saves the list without them.

Errors have the form `{ "code", "message", "ruleId", "fields" }`.

## Failure behaviour

- An invalid rule denies everything on its collection for its roles.
- If the rules cannot be loaded, all access to collections is denied for every role except `root`.
- **Disabling this plugin restores the built-in permissions**, which may be wider. Check them before you disable it.

See [docs/acl-audit-and-plan.md](docs/acl-audit-and-plan.md) for the design, limitations and later phases.

## Tests

Test servers drop tables, so use in-memory SQLite and never a real database:

```bash
TEST_ENV=server-side NODE_ENV=test DB_DIALECT=sqlite DB_STORAGE=:memory: \
  node --no-node-snapshot node_modules/vitest/vitest.mjs --run packages/plugins/@bunnarin/plugin-better-acl/src/server
```
