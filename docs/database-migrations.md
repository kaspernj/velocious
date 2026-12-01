# Database Migrations

Migrations default to the `pre-runtime` execution phase and can opt into
`post-publication`. Callers may select either declared set without changing
normal discovery, timestamp ordering, database targeting, package composition,
or ledger semantics. See [migration execution phases](migration-execution-phases.md).

Velocious migration helpers default new tables to UUID primary keys:

`npx velocious db:create` waits for database-creation DDL to finish. MS-SQL database creation can legitimately outlast node-mssql's ordinary request deadline while SQL Server initializes its data files, so that one administrative request runs without the driver deadline. Creating `schema_migrations` and subsequent migration or application queries retain the configured request timeout.

```js
await this.createTable("tasks", (table) => {
  table.string("name")
  table.references("project")
  table.timestamps()
})
```

The implicit `id` column and implicit `table.references(...)` column use the current database's `primaryKeyType`. When omitted, `primaryKeyType` defaults to `"uuid"`.

Set `primaryKeyType` on a database configuration to change the default for that database:

```js
export default new Configuration({
  database: {
    production: {
      default: {
        type: "mysql",
        primaryKeyType: "bigint"
      }
    }
  }
})
```

Explicit migration types still take precedence:

```js
await this.createTable("legacy_events", {id: {type: "bigint"}}, (table) => {
  table.references("task", {type: "bigint"})
  table.references("external_user", {type: "uuid"})
})
```

SQLite stores auto-increment primary keys through its special `INTEGER PRIMARY KEY` form even when a migration asks for `bigint`, while non-primary reference columns keep the configured `bigint` type. PostgreSQL emits `BIGSERIAL` for auto-increment `bigint` primary keys.

Features that need framework-owned tables, such as record auditing, should
still be declared through normal application migrations. See
[record auditing](auditing.md#schema) for the shared `audits` table layout.

## Which process migrates

Application migrations belong to the schema-owning process. `velocious server`,
the deploy migration task, and CLI migration commands own the schema; HTTP
worker threads do not. Each worker thread runs the application's
`initializeModels` hook against its own configuration lifecycle, so an app that
migrates from that hook would apply the pending set (and rewrite the structure
dump) once per worker — with the default worker count that multiplies every
migration check by the number of worker threads.

`Migrator#migrateFilesFromRequireContext` therefore skips the application
migration set when the configuration's process context is
`{type: "worker-handler"}`. The skip happens before connections are opened, so a
worker never applies migrations, and the skip is logged at debug level. Frontend
tenant migrations (`migrateRequireContextForDatabase`) are unaffected: tenant
SQLite databases migrate through their own captured handle.

Apps do not need to guard this themselves. If a hook wants to distinguish
processes for other schema-owning work, `initializeModels` receives both `type`
and the frozen framework-owned `processContext`:

```js
initializeModels: async ({configuration, processContext, type}) => {
  const ownsSchema = processContext?.type !== "worker-handler"

  if (ownsSchema) await migrate(configuration)
  await loadModels(configuration)
}
```

`processContext` is `{instanceId, type}` (see
[application process lifecycle](application-process-lifecycle.md)) and is the
same value `configuration.getApplicationProcessContext()` returns. Process types
are listed in [HTTP server](http-server.md#application-lifecycle-ownership).

## Frontend tenant databases

For a tenant-only SQLite identifier, run frontend migrations through the
immutable tenant handle rather than the ambient migrator:

```js
await tenantHandle.initialize({
  databaseIdentifier: "projectTenant",
  migrations: await loadFrontendMigrations(),
  schemaGeneration: appSchemaGeneration
})
```

Each captured physical database owns its own `schema_migrations` ledger. Matching
concurrent calls share one migration/readiness pass for that physical identity
and generation, while different tenants migrate independently. A failed tenant
does not affect another tenant's readiness and can retry safely. Changing the
generation rechecks the durable ledger and rebuilds model metadata without
reapplying recorded versions. See the [frontend tenant SQLite lifecycle](frontend-tenant-sqlite-lifecycle.md)
for the React hook and close/reopen contract.

`removeIndex(tableName, nameOrColumns, args)` drops an index by explicit name, or by deriving the same database-specific default name that `addIndex(...)` uses when passed columns:

```js
await this.addIndex("tasks", ["project_id", "position"], {unique: true})
await this.removeIndex("tasks", ["project_id", "position"])

await this.addIndex("tasks", ["slug"], {name: "index_tasks_slug_unique", unique: true})
await this.removeIndex("tasks", "index_tasks_slug_unique")
```

Use the columns form for indexes created by `addIndex(...)` without an explicit name so SQLite and the other drivers drop their own generated names correctly.

## Changing Tables with changeTable

`await migration.changeTable(tableName, {bulk}, callback)` applies several column, index, and reference changes to one table from a single recorded callback. Compatible operations combine into one bulk `ALTER TABLE` on MySQL, MariaDB, and PostgreSQL; SQLite and SQL Server execute the recorded operations sequentially against the real schema, so the same source reaches the same schema everywhere. Use `table.remove("column_a", "column_b")` and `table.removeIndex("index_name")` for reversals. See [change-table.md](change-table.md) for the full recorder API and batch semantics.

## Removing References and Foreign Keys

`await migration.removeReference(tableName, referenceName, args)` reverses an `addReference(...)` change. It awaits each step: removes foreign keys on the reference column, removes the exact generated single-column non-primary index (whether unique or non-unique), then removes the column. It does not remove composite or unrelated indexes. The two-argument form remains valid; `columnName` and `indexName` override the derived column and generated index when needed.

For example, a UUID reference with a foreign key can be added and removed in a reversible migration:

```js
export default class AddTaskProjectReference extends Migration {
  async up() {
    await this.addReference("tasks", "project", {foreignKey: true, type: "uuid"})
  }

  async down() {
    await this.removeReference("tasks", "project")
  }
}
```

`await migration.removeForeignKey(tableName, referenceName, {columnName})` removes only matching foreign-key constraints and leaves the column and indexes in place. The column normally derives as `<underscored_reference>_id`; use `columnName` when the schema uses a custom name:

```js
await this.addIndex("articles", ["writer_id"], {name: "index_articles_on_writer_id"})
await this.addForeignKey("articles", "author", {
  columnName: "writer_id",
  referencedTableName: "writers"
})

await this.removeForeignKey("articles", "author", {columnName: "writer_id"})
// `writer_id` and `index_articles_on_writer_id` remain.
```

Both helpers reject unknown options and discover constraints from real table metadata rather than requiring a constraint-name argument. `removeForeignKey` fails clearly when the table or matching foreign key is absent; `removeReference` tolerates a reference column with no foreign key. On SQLite, schema rebuilds preserve unrelated foreign keys and indexes while omitting removed-column indexes. MySQL/MariaDB remove the foreign key before its supporting index and column; PostgreSQL and MSSQL use the introspected constraint name.

## Guarding schema changes in rerunnable migrations

A migration that must be rerunnable — for example a data backfill or repair that may run against a partially-patched schema — can guard each change with the schema-inspection helpers so it stays idempotent:

* `tableExists(tableName)` — whether a table exists.
* `columnExists(tableName, columnName)` — whether a column exists.
* `indexExists(tableName, indexName)` — whether a named index exists. A missing table resolves to `false` rather than throwing, so it is safe to call before the table has been created.

```js
if (!await this.indexExists("tasks", "index_tasks_slug_unique")) {
  await this.addIndex("tasks", ["slug"], {name: "index_tasks_slug_unique", unique: true})
}
```

Prefer a plain forward migration when the schema state is known — reach for these guards only when a migration genuinely needs to be rerunnable, so real schema drift still fails loudly instead of being silently skipped.

## Datetime Storage

Velocious stores persisted `Date` values as UTC instants. Runtime-local timezone and `timezoneOffsetMinutes` are not applied when records are inserted, updated, queried, or read back from storage.

External datetime strings are normalized before storage:

- Strings with a timezone suffix, such as `2026-06-12T14:30:00+02:00`, are parsed as that exact instant and stored in UTC.
- Timezone-less datetime strings, such as `2026-06-12 12:30:00`, are interpreted in the active request/configured timezone when one is available, then stored in UTC. Without a request/configured timezone they are treated as UTC.

Frontend-model HTTP requests include the browser timezone automatically when the browser can resolve one, or the timezone configured with `FrontendModelBase.configureTransport({timeZone})`. Frontend-model `create`/`update` values and `where`/`findBy` datetime filters use the same parsing rule, so filtering with the same timezone-less datetime string that created a row matches the stored UTC instant.

SQLite stores new datetime rows with an explicit `Z` suffix. Legacy SQLite rows written by older Velocious versions may contain timezone-less local wall-clock strings. Use `migrateLegacyLocalDateTimesToUtcStorage(...)` in a migration to rewrite those rows:

```js
await this.migrateLegacyLocalDateTimesToUtcStorage({
  tables: ["ticket_scans"],
  columnsByTable: {
    ticket_scans: ["scanned_at", "valid_from", "valid_until"]
  },
  legacyLocalOffsetMinutes: new Date().getTimezoneOffset()
})
```

`legacyLocalOffsetMinutes` uses JavaScript's `Date#getTimezoneOffset()` sign convention: minutes to add to local wall-clock time to get UTC. Omit it to parse legacy values in the runtime's current local timezone, including that timezone's daylight-saving rules for each date.

## Structure Snapshots and the Migration Ledger

`db:schema:dump` generates `db/structure-<identifier>.sql` files from the current database state. Each file contains the full DDL for tables, indexes, views, and triggers, followed by `INSERT INTO schema_migrations (version) VALUES (...)` for every applied migration version. MySQL and MariaDB dumps place same-schema referenced base tables before their dependent tables. The migration ledger is embedded directly in the checked-in snapshot.

For a tenant-only identifier, `db:schema:dump --tenant <identifier>` and `db:schema:load --tenant <identifier>` resolve exactly one tenant through its provider and use the same `structure-<identifier>.sql` name. They never fall back to the template/default database or iterate, drop, or reset tenants. See [tenant-selected database generation](tenant-selected-database-generation.md) for the selection and failure contract.

When a fresh database is created from a structure file via `db:schema:load`, those insert rows repopulate the `schema_migrations` table so the loaded database knows exactly which migrations have already been applied. Subsequent `db:migrate` calls see those versions and skip them.

Without the embedded ledger rows, loading a structure dump would produce a database with all the post-migration tables but an empty `schema_migrations` table. The next `db:migrate` would then attempt to re-run every migration, causing duplicate-table errors or migration-version conflicts against the already-present schema.

For this reason checked-in structure files are expected to contain `schema_migrations` row data as part of their normal output. The migration ledger rows serve as the authoritative record of which migrations the snapshot represents, and should be committed to version control alongside the DDL.

### Loading a structure dump programmatically

`db:schema:load` delegates to `StructureSqlLoader`, which is reusable for provisioning a database from a structure dump outside the CLI — for example creating a tenant or test database:

```js
import StructureSqlLoader from "velocious/build/src/database/structure-sql-loader.js"

await new StructureSqlLoader().load({db, structureSql})
```

`load({db, structureSql})` splits the dump into statements, disables foreign keys around the load (so tables can be created regardless of the order they reference each other), and runs the whole dump in a **single round-trip** when the driver offers a multi-statement batch — SQLite's native `exec`, or MySQL when the connection is configured with `multipleStatements: true` — falling back to per-statement execution otherwise. Loading a structure dump this way is much faster than creating or altering tables one at a time, so it is the preferred way to materialize a schema for a tenant or test database.

MySQL multi-statement batching is **opt-in** — ordinary queries otherwise reject stacked statements — so enable it on the database whose schema you load from dumps:

```js
database: {
  test: {
    default: {driver: MysqlDriver, type: "mysql", multipleStatements: true /* ... */}
  }
}
```

### Baselining a Ledger Out of Band

When a provisioning path advances a database's schema without running migrations — cloning table structure between databases (`SchemaCloner`), or loading a captured structure dump into a fresh tenant or test database — the target's `schema_migrations` ledger must be told those versions are already applied. Otherwise the next `db:migrate` re-runs every migration against a schema that already has them. `MigrationsLedger` owns that record:

```js
import MigrationsLedger from "velocious/build/src/database/migrations-ledger.js"

// Copy the source's applied set into a target whose schema was advanced out of band.
await MigrationsLedger.baselineFromDatabase({sourceDb, targetDb})

// Or record an explicit version list on one database.
await MigrationsLedger.markApplied(db, ["20260101000000", "20260102000000"])
```

Both are idempotent: already-recorded versions are skipped and only the newly recorded versions are returned.

`markApplied` writes the missing versions through `db#insertMultiple`, so a baseline costs a handful of round trips — one read of the existing ledger plus multi-row `INSERT ... VALUES` statements chunked by `maxRowsPerInsert` (default 500) and `maxInsertSqlBytes` (default 1 MiB) — instead of one `INSERT` per version. That matters on the out-of-band provisioning paths, which baseline an application's whole migration history into **every** fresh tenant database: at ~280 applied versions per tenant, one `INSERT` per version is ~280 round trips per provisioned database. `recordVersion` remains the single-version path used by the migrator's per-migration hot loop, where a targeted existence check keeps each step cheap.
