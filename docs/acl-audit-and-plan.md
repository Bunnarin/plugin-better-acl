# better-acl: audit of the built-in ACL and phased plan

Status: Phases 1 and 2 are implemented. Phases 3 and 4 are not started. All questions are answered.

- Audited: NocoBase 2.2.60, `main` at `ef59ffe99f`.
- Paths are relative to the repository root. `core/` means `packages/core/`; `plugin-acl/` means `packages/plugins/@nocobase/plugin-acl/`.
- **Observed** means a throwaway test ran it against in-memory SQLite with the stock ACL. **From code** means it was read, not run.

## 1. How the pieces connect

### 1.1 Three layers

| Layer | Owns | Does not own |
| --- | --- | --- |
| `core/acl` | In-memory `ACL`, `ACLRole`, `ACLResource`; `can()`; the allow list; fixed params; snippets; the Koa middleware | Database tables, users, "current role" |
| `plugin-acl` | `roles`, `rolesUsers`; resolving the current role; the root bypass; association checks; `roles:check`; role settings UI | Per-collection permission tables |
| `plugin-data-source-manager` | `dataSourcesRoles`, `dataSourcesRolesResources`, `...Actions`, `...Scopes`; loading them into each data source's ACL; the per-collection permission UI | Enforcement |

The third layer is easy to miss. `rolesResources*` in `plugin-acl` are legacy tables: `roles.resources` targets `dataSourcesRolesResources`. The scope and field pickers to be replaced live in `plugin-data-source-manager/src/client-v2/pages/permissions/`, not in `plugin-acl`.

### 1.2 Request path

The middleware is installed by **core**, not by the plugin (`core/server/src/main-data-source.ts:34`, `core/data-source-manager/src/data-source.ts`). Every data source has its own `ACL` instance.

```
auth
 -> setCurrentRole                  plugin-acl; sets ctx.state.currentRole(s)
 -> ACL.middleware()                core; computes ctx.permission.can
      -> allow-manager              sets permission.skip (root bypass, public actions)
      -> checkAssociationOperate    plugin-acl; add/set/remove/toggle
      -> core                       403, or merges filter/fields/whitelist/appends into action.params
      -> destroy count check        plugin-acl
 -> parseVariables, dataTemplate
 -> pre-action handlers             plugin-acl; checkChangesWithAssociation on create/update,
                                    checkQueryPermission on query
 -> action -> repository -> SQL
withACLMeta wraps the whole request and adds allowedActions to get/list responses
```

A handler registered for `resource:action` **replaces** the generic one for `action` (`core/resourcer/src/resourcer.ts:286`). Generic pre-action checks are therefore not a dependable enforcement point.

### 1.3 How a permission is decided (`core/acl/src/acl.ts:276`)

1. Unknown role: denied.
2. `root`: allowed with no params.
3. The role has an entry for the collection: only that entry counts; a missing action is denied.
4. Otherwise the role's general strategy or a snippet decides.

Several roles are merged permissively: filters are ORed, field lists are unioned, and one unrestricted role removes the restriction.

`can()` returns `{ filter, fields, whitelist, appends }`. The middleware, export, AI tools, file manager, charts and `allowedActions` all consume that result, directly or through the middleware. **It is the best single integration point.**

### 1.4 Association actions

`students.friends:add/set/remove/toggle` checks `update` on the source collection: the association is in the whitelist and the source record is in scope. It never checks the **target** record, then sets `permission.skip = true`.

### 1.5 Client/server split

The server enforces; the client only hides things.

- `roles:check` returns the merged role, and `plugin-data-source-manager` appends the other data sources to `meta`.
- v2 consumers: `core/client-v2/src/acl/ACLProvider.tsx` and `core/flow-engine/src/acl/Acl.tsx`. v1 has its own provider in `core/client`.
- Both understand only `actions`, `strategy`, `fields/whitelist/appends` and per-record `allowedActions` for view, update and destroy. New concepts (get vs list, associate, create scope) need a server contract and a client change, or buttons will show and then fail.

## 2. Current state of `plugin-better-acl`

It is an unmodified fork: source is identical to `plugin-acl`; only packaging files differ.

| Situation | Result | Basis |
| --- | --- | --- |
| Fresh install with both enabled | Crashes: `UNIQUE constraint failed: roles.title`; both seed the same roles | Observed |
| Fork enabled instead of the built-in | Boots and root can list roles, but `pm.get('acl')` and `pm.get('@nocobase/plugin-acl')` are both undefined | Observed |
| Settings snippet in the fork | Registers as `pm.@bunnarin/plugin-better-acl.roles`, which `pm.*` does **not** match because of the slash; a non-root admin loses role management | Observed (name and glob) |
| Migrations in the fork | Run again under a new namespace, including one that changes `member` defaults | From code |

Six bundled plugins import `@nocobase/plugin-acl` directly (users, departments, data-source-manager, data-visualization, mobile, ai). `plugin-ui-layout` looks it up by name.

## 3. Replacing or disabling the built-in ACL in production

### Do not disable `@nocobase/plugin-acl`

1. **It locks everyone out, root included** (from code). Core still installs the ACL middleware. Without `setCurrentRole`, every request is `anonymous`, and the root bypass is registered by the plugin too.
2. **It does not stay disabled** (from code). `acl` is in the preset's `builtIn` list. `updateOrCreatePlugins()` writes `enabled: true` on upgrade, and the Docker entrypoint starts with `--quickstart`, which runs an upgrade on each start.
3. Two copies would then be active, each registering its own hooks and handlers.

### Recommended: an overlay

Keep the built-in plugin enabled. Reduce `better-acl` to an extension that:

- declares `@nocobase/plugin-acl` and `@nocobase/plugin-data-source-manager` as peer dependencies, which also orders loading;
- wraps `acl.can` on each data source through `afterAddDataSource`, covering existing and future sources;
- adds its own tagged middleware for what `can()` cannot express (create scope, target scope, strict errors, page size);
- stores policy in its own tables, never the built-in ones;
- **delegates to the original `can()` when a role and collection have no better-acl policy**, so rollout is per collection;
- never touches the root path, and has a test proving root works with the plugin on, off, and with corrupt policy rows.

### `applicationPlugins` safety

- Only `better-acl`'s own row is ever changed. Local plugins are not rewritten on upgrade.
- Rollback without the UI: `yarn nocobase pm disable @bunnarin/plugin-better-acl`.
- If the app will not boot: set `enabled = false` on the row whose `packageName` is `@bunnarin/plugin-better-acl`, then restart.
- **Rollback fails open.** Disabling the overlay restores the built-in grants. Keep those grants minimal for collections that better-acl manages.
- `plugin-migration` truncates and bulk-inserts system tables without hooks, then reloads. New policy tables must be `dataCategory: 'system'` so they are copied and re-read on that reload.

### Before the first production enable

1. Back up the database and rehearse on a copy.
2. Confirm that a root login and CLI access both work.
3. Enable with zero policies and confirm behaviour is unchanged.
4. Add a policy for one low-risk collection and role, then widen.

## 4. Baseline gaps

Setup: role may view `students` (`id, title, person`); may view `persons` (`id, name`) only where `name = 'p1'`.

| # | Request | Result today | Phase |
| --- | --- | --- | --- |
| 1 | `students:list?appends=person` | Returns every field, including `secret`, for in-scope and out-of-scope persons | 1 |
| 2 | Same, for a role that gets **403** on `persons:list` | Still returns persons, including `secret` | 1 |
| 3 | `appends=person.secret` | Returns `secret` | 1 |
| 4 | `appends=person&fields=id,person.name` | `person.name` is dropped from `fields`; the whole person is returned | 1 |
| 5 | A removed field is still in the grant, and `fields` is omitted | 400 SQL error for the whole list | 1 |
| 6 | `filter` on an unpermitted field (`grade`) or on `person.secret` | Works, so hidden values can be guessed | 1 (**not in the requirements**) |
| 7 | `pageSize=100000` or `paginate=false` | Accepted | 1 |
| 8 | New field added to the collection | Added to every existing role grant, including create and update | 1 |
| 9 | Update a disallowed field | 200, nothing changed | 2 |
| 10 | Update an out-of-scope record | 200 with `[]` | 2 |
| 11 | Create outside the configured create scope | 200, created | 2 |
| 12 | Create, update or `add` linking an out-of-scope person | 200, linked | 2 |
| 13 | A user manager gives itself `admin` through `users:update` | 200 | 4 |
| 14 | A user manager gives someone **`root`** through `users.roles:add` | 200, and the user now has root | 4 |
| 15 | `update` with an array of values, or `bulkUpdate` from `plugin-action-bulk-api` | Core drops the scope, so any record can be changed. `bulkUpdate` also ignores the field list | 2 |

All rows were observed. Row 14 bypasses the `rolesUsers.beforeSave` guard that is meant to prevent it. It affects the stock product, so it is worth reporting privately upstream (`SECURITY.md`).

## 5. Technical constraints found

- **Appended rows cannot be scoped through `include.where` alone.** The eager loader applies it to hasOne, hasMany and array relations but ignores it for belongsTo and belongsToMany (`core/database/src/eager-loading/eager-loading-tree.ts:405`, `:462`). Plan: load, run one scoped key query per relation, then prune. No core patch.
- **Dot-path projection mostly exists.** The loader already adds join keys and strips them afterwards. The ACL merge is what breaks it, by dropping `person.name` and widening `person`. Normalising the request before the merge is enough.
- **`isForeignKey` has no typo variant in this repository**, but it is not reliable: no foreign-key field record was created when the relation was defined in the same `collections.create` call as its collection. Detection must also use the foreign keys of the association definitions.
- **Blocking a foreign key must not block its relation.** Writing `person` sets `personId` internally, so the check has to run on the client's input.
- **SQL `NOT` and nulls.** `NOT (status = 'closed')` also drops rows where `status` is null. Deny rules must compile to "deny is definitely true".
- **Linkage rules** are `{ key, title, enable, condition, actions }`, where the condition is a `FilterGroupType`. `transformFilter` in `core/utils` converts it to a server filter. The format and condition editor are reusable; the action executors are UI-only.

## 6. Ambiguities and conflicts

Each has a recommended default.

### Needed before Phase 1

| ID | Question | Recommended |
| --- | --- | --- |
| Q1 | Overlay, or full replacement? | Overlay (section 3) |
| Q2 | 200-row cap: what about `paginate=false`? 68 client files use it, and some send `pageSize=1000`. An error everywhere breaks parts of the UI | Cap only collections with a better-acl policy. There, treat `paginate=false` as an error only when more than the maximum would be returned |
| Q3 | Appended record exists but is out of scope: how to show it? | To-one: `null`; to-many: omit. Report the hidden paths in response `meta`, without ids or counts |
| Q4 | A requested field is not permitted: drop or error? Requirements say strict for writes only | Non-existent: drop. Exists but not permitted: drop, and list it in `meta` |
| Q5 | Also block `filter` and `sort` on unreadable fields (gap 6)? | Yes, 403 |
| Q6 | With `list` disabled, are `query` (charts), export and to-many appends blocked too? | Yes. `get` and to-one appends still work |

### Phase 1 decisions

- The plugin is an overlay on the built-in ACL plugin, not a replacement.
- `maxPageSize` has no limit by default.
- Related records out of scope are left out: `null` for a single relation, omitted from lists.
- Requesting an existing field that is not allowed is a 403. Fields that do not exist are ignored.
- Filtering or sorting by an unreadable field is a 403.
- Turning off `list` also blocks charts, aggregate queries, exports and to-many relations.
- Tests use SQLite.

### Needed before later phases

| ID | Phase | Question | Recommended |
| --- | --- | --- | --- |
| Q7 | 2 | Forms submit whole related objects. Is an extra nested field an error? | Reduce to its key when nested editing was not requested; otherwise error |
| Q8 | 2 | Bulk update or destroy with some targets out of scope? | Reject all, in one transaction |
| Q9 | 2 | `associate` needs update on the source **and** what on the target? | A separate associate/deassociate rule on the target, falling back to its `view` scope. Setting a to-one relation in create or update counts as associate |
| Q10 | 2 | Is an update that moves a record **out of** scope allowed? | No; check before and after |
| Q11 | 3 | Do deny rules cross roles in union mode? Today a second role only adds access | Yes. Assigning a role with denies can then reduce access |
| Q12 | 3 | Which wins: role general permissions, or the collection's default policy? | role+collection > inherited > collection default > role general |
| Q13 | 3 | Is `append`/`override` set per parent link, per collection, or per action? Can a child lift a parent's deny? | Per collection and action. `append` cannot lift a deny; `override` can |
| Q14 | 3 | Are menus, plugin permissions and snippets inherited too? | No, data permissions only |
| Q15 | 3 | No deny matches but no allow does either: which title is the error? | A matching deny's title; otherwise the titles of the unmet allow rules |
| Q16 | 4 | Does "the actor's permissions" mean the active role or all their roles? | The active role, or the union when union mode is active |
| Q17 | 4 | May an actor remove a role that is stronger than their own? | No |

### Decisions for Q11 to Q17

- **Q11:** a deny rule of any role applies to the user, so an extra role can reduce access.
- **Q12:** role and collection > inherited > collection default > role general permissions.
- **Q13:** `append`/`override` is set per collection and action. `append` cannot lift a deny; `override` can.
- **Q14:** menus, plugin permissions and snippets **are inherited too** (this differs from the recommendation above).
- **Q15:** a matching deny rule gives its message; otherwise the messages of the allow rules that were not met.
- **Q16:** the active role, or the union when union mode is active.
- **Q17:** an actor cannot remove a role that is stronger than their own.

Because of Q14, the escalation check in Phase 4 must compare inherited snippets and menus as well as data rules.

### Phase 2 decisions

- **Q7, forms:** forms must not fail because of data they send back unchanged. The user suggested recognising forms by the `Referer` header. Proposed instead, because the client controls that header: decide by content (see below).
- **Q8, bulk:** reject the whole request if any target is not allowed. The check belongs in the ACL, because the built-in `update` action already changes many records through `filter`, `forceUpdate` or an array of `values`, and `destroy` does so through `filter` or a list of keys.
- **Q9, relations:** `classes:update` with `students` and `classes/1/students:add` are the same operation and use the same `associate`/`deassociate` rules, which can allow or deny. Without such a rule, the target's read permission is the fallback. The source also needs `update`.
- **Q10, moving a record out of reach:** allowed. The condition of an update rule is checked on the record before the change only.
- **Rules replace scopes.** A Phase 1 `scope` becomes the condition of an allow rule. Lists still compile rules to a SQL filter, so paging and counts stay correct.

Form handling without `Referer`:

| Submitted | Result |
| --- | --- |
| Extra fields inside a related record, nested editing not requested | Reduced to the record key. Core ignores these fields already |
| A field without permission whose value equals the stored one | Ignored |
| A field without permission whose value differs | 403 |
| Nested editing requested with `updateAssociationValues` | Checked against the rules of the target collection |

### Conflict: "subset of permissions" is not computable for arbitrary filters

There is no general way to prove that one filter is contained in another. Recommended conservative test: every target allow must be unconditional for the actor or reference the same reusable rule, and every actor deny must also apply to the target. If it cannot be proven, refuse. Reusable rules with stable ids (Phase 2) make this practical, so Phase 4 depends on Phases 2 and 3.

Holders of `pm.*` can edit role definitions, so checking assignment alone is not enough. Phase 4 must cover edits to roles, policies, inheritance and the default role as well.

## 7. Phased plan

Each phase ships on its own, keeps earlier tests green, and ends with a review.

### Phase 1: read and query safety, appends

1. Convert the fork to an overlay: remove duplicated collections, migrations, seeds and UI; fix `package.json` (`defaultEnabled`, name, peer dependencies).
2. Policy table and a `can()` wrapper with delegation. Phase 1 policies hold field lists, a scope filter, `get`/`list` flags, `maxPageSize` and `allowNewFields` (default false).
3. Request normaliser: remove non-existent fields before SQL, split dot paths, check `filter`/`sort` paths.
4. `get`/`list` split and the page-size limit.
5. Recursive appends: target permission, fields and scope at each level, then pruning.
6. Foreign-key detection. Defaults are recorded here and enforced on writes in Phase 2.

**Unit tests:** field and dot-path normalisation; foreign-key detection by flag and by association; page-size parsing (string, 0, negative, array); delegation without a policy.
**Integration tests:** gaps 1 to 8; every relation type (belongsTo, hasOne, hasMany, belongsToMany, array); nested appends; an external data source; union roles; `allowedActions` still correct; root with the plugin on, off, and with corrupt rows; the built-in `plugin-acl` suite with the overlay enabled and no policies.

### Phase 2: rules, write and association checks, strict errors

The rule engine moves here from Phase 3, because write and relation permissions are now expressed as rules.

1. Rules table: title, collection, allow/deny, actions (`get`, `list`, `create`, `update`, `destroy`, `associate`, `deassociate`, `export`), condition, fields, message (defaults to the title), enabled. Many-to-many with roles, so a rule can be reused.
2. Compiler: `(any allow) AND NOT (any deny)`, null-safe, emitting the same params as Phase 1.
3. Phase 1 policies become rules. `maxPageSize` and `allowNewFields` are options of an allow rule, so there is one table.
4. `create` conditions are checked against the saved record inside the transaction; `update` and `destroy` conditions against the record before the change.
5. `associate`/`deassociate` for add, set, remove, toggle and relation values in create/update. `set` checks both added and removed records.
6. Form handling as decided for Q7, and a foreign-key write block on client input.
7. Bulk requests succeed or fail as a whole. Also cover `firstOrCreate`, `updateOrCreate`, `move` and import. Export the write check so plugins with their own actions, such as a bulk API, can call it.
8. Strict errors with a stable shape: `{ code, message, ruleId, fields }`. Create and update responses return only readable fields.

**Unit tests:** allow/deny truth table with nulls; message fallback; field violations including nested paths; `set` difference; error formatting.
**Integration tests:** gaps 9 to 12; one rule shared by two roles; a rule edit takes effect without a restart; both ways to relate records give the same result; unchanged form data is accepted and changed data is not; a rejected bulk request changes nothing; rollback after a failed create; workflows and internal repository calls unaffected; the Phase 1 suite expressed as rules.

### Phase 3: role inheritance and defaults

1. Collection default policy as fallback.
2. Inheritance graph with cycle rejection on save, and `append`/`override`.
3. Cache invalidation across cluster nodes for inheritance edits.

> **Done.** The converter from built-in scopes to rules was dropped at the user's request. The default policy and `append`/`override` are the rule options `isDefault` and `overridesInherited`.

**Unit tests:** diamond and cyclic graphs; both modes; precedence.
**Integration tests:** union roles with inherited denies; PostgreSQL as well as SQLite.

### Phase 4: escalation prevention, UI and configuration

1. A conservative subset check covering data policy, snippets, general permissions and routes.
2. Enforced on every path: `users:create/update` with roles, `users.roles` and `roles.users` add/set/remove/toggle, default-role changes, role, policy and inheritance edits, and department roles. `root` can never be assigned through the API.
3. UI: an "effective permissions" view, which now also contains the inheritance editor from Phase 3, and checks of the saved rules. The rule editor shipped with Phase 2, for both the v1 and v2 settings.
4. `roles:check` additions, so buttons match the server.

**Unit tests:** subset check, including "cannot prove, so refuse"; editor components.
**Integration tests:** gaps 13 and 14; each path above, self-edit and other-edit; equal permissions allowed; root unaffected; a UI pass with a restricted role.

> **Changed after Q9:** there are no `associate` and `deassociate` actions. Many-to-many links follow the `create` and `destroy` rules of the link collection.

> **Done.** Item 4 was already part of Phase 2. The checks run on the changed rows inside the transaction, not on the request, so new paths are covered as well.

## 8. Current limitations

**Reading**

- The AI data query tool gets the conditions, list permission and selected fields from `can()`, but its filter paths and the conditions of related collections are not checked.
- Exports with a column from a relation that has a condition are rejected, because the exporter loads its own rows.
- Sorting by a field of such a relation is rejected, because the order would reveal hidden values.
- Charts that use such a relation leave out rows whose related record is not visible.
- Tree collections with a condition are returned as a flat list, because the tree loader adds hidden records.
- Fields and conditions of several allow rules are combined separately when reading: a field allowed by one rule is readable on records allowed by another. Writes check each field against each record.
- A deny rule that names fields hides them on every record when reading, even if it has a condition.

**Writing**

- Array values on an association resource (`classes/1/students:create`) are rejected when the create rules have conditions, because core saves them in separate transactions.
- A bulk update cannot create related records whose create rules have conditions, because core drops the request there.
- An import only includes relation columns when any record of the related collection may be linked. Import conditions cannot depend on relations.
- Moving a record from one parent to another checks the new link, but not the removal from its old parent.
- Deny rules with a condition need a collection with a single key column. On a link collection without its own key, such a rule denies every record.
- Custom actions of other plugins that call a repository directly are not checked, unless they are ACL aliases of `create`, `update` or `destroy`.

**General**

- Collections of data sources that are not SQL databases are closed to a role with a rule on them.
- `$every` needs a single key column on the collection and on the related collection. Each condition with it looks at related records on its own: two of them do not have to be met by the same record. It is not available for the current role or for settings variables.
- The settings page shows a condition as JSON when the condition builder cannot show all of it.
- When a role inherits from several roles, permissions on a collection from one of them take precedence over general permissions from another.
- The list of custom request buttons for the current role does not include inherited roles; sending the request does.
- The escalation check does not compare custom request permissions, UI button visibility, AI employee access or whether new menus are shown automatically.
- For actors other than `root`, a write to the permission tables outside a transaction is refused. The core action `dataSources.roles:update` works this way, so the plugin runs its own version of it.
- When a change is refused, the built-in permissions in memory can hold it for a moment before they are restored.

## 9. Test environment

`sqlite3` is a dev dependency of the repository. Run the tests with in-memory SQLite as shown in the README. Never point them at `lms`: the test helpers drop tables.
