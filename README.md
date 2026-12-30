# Better access control

Adds reusable allow and deny rules on top of the built-in access control plugin. They cover reading, writing and linking records.

**Keep `@nocobase/plugin-acl` enabled.** This plugin extends it and does not replace it. The `root` role is never restricted.

## How it works

A rule belongs to one collection and can be used by many roles.

- A role **without an allow rule** on a collection keeps its built-in permissions, minus its deny rules.
- A role **with an allow rule** on a collection is governed by its rules alone. Actions that no rule allows are denied, including actions you did not think of. Disabling the rule does not bring the built-in permissions back; removing it does.
- A deny rule always wins, also over an allow rule of another role of the user.

Manage rules in the settings under **Users & Permissions > Permission rules**. The page is separate from **Roles & Permissions**, which still manages roles, menus, system permissions and the built-in permissions. It needs the `pm.better-acl.rules` permission. **Give that permission only to full administrators**, because its holders can write rules for their own role.

Rules can also be managed through the `betterAclRules` resource:

```http
POST /api/betterAclRules:create
{
  "title": "Teachers edit their own students",
  "collectionName": "students",
  "effect": "allow",
  "actions": ["get", "list", "update"],
  "condition": { "teacherId": "{{$user.id}}" },
  "fields": ["code", "score", "person"],
  "roles": ["teacher"]
}
```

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
| `maxPageSize` | `null` | Most records one list request may return. `null` means no limit |
| `allowNewFields` | `false` | Add new fields to an allow rule when they are created (main data source only). Foreign keys are never added |

A condition can have a variable on the left: a field of the current user (`{{$user.faculty.id}}`), the current role (`{{$nRole}}`) or an entry of "Variables and secrets" (`{{$env.NAME}}`). The same variables work on the right. If a variable no longer exists, an allow rule matches nothing and a deny rule blocks every record. This rule shows science students to users of faculty 1; a second rule can do the same for another faculty:

```json
{ "$and": [{ "{{$user.faculty.id}}": { "$eq": 1 } }, { "department": { "$eq": "science" } }] }
```

`list` is also required for charts, aggregate queries, exports and to-many relations. Exports need `export` as well.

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
