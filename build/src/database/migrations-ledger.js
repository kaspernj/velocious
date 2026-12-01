// @ts-check
import { digg } from "diggerize";
import TableData from "./table-data/index.js";
const TABLE_NAME = "schema_migrations";
/** SQL Server "There is already an object named ..." — raised when two sessions race to create the same table. */
const MSSQL_OBJECT_ALREADY_EXISTS_ERROR_NUMBER = 2714;
/** SQL Server deadlock victim — raised when concurrent sessions deadlock on the same catalog reads. */
const MSSQL_DEADLOCK_VICTIM_ERROR_NUMBER = 1205;
/**
 * Single owner of the `schema_migrations` ledger shape and the only place that reads
 * or writes applied migration versions for a database connection. The migrator uses
 * it to record versions as it runs migrations; provisioning / schema-clone paths use
 * `markApplied` / `baselineFromDatabase` to record versions as applied WITHOUT
 * re-running them (the Rails `schema:load` / Flyway `baseline` idea). That keeps the
 * ledger honest when a database's schema was advanced out of band — e.g. by cloning
 * table structure between databases — so the migrator does not later re-run a
 * migration whose schema object already exists.
 */
export default class MigrationsLedger {
    /**
     * The ledger table name.
     * @returns {string} - Ledger table name.
     */
    static tableName() {
        return TABLE_NAME;
    }
    /**
     * Whether the ledger table exists on the given database.
     * @param {import("./drivers/base.js").default} db - Database whose migration ledger is inspected.
     * @returns {Promise<boolean>} - Whether the ledger table exists.
     */
    static async tableExists(db) {
        const table = await db.getTableByName(TABLE_NAME, { throwError: false });
        return Boolean(table);
    }
    /**
     * Whether the error means a concurrent session already created the ledger table.
     *
     * Several processes bootstrap the same database at the same time (for example every
     * CI test shard), and the MSSQL `IF NOT EXISTS (...) BEGIN CREATE TABLE ... END` guard
     * is NOT atomic: two sessions can both evaluate the check as false and then both
     * create, so the loser is rejected. Walks the wrapped-error cause chain because
     * `db.query` re-wraps the driver's `RequestError` in a plain `Error`, and matches the
     * stable numeric error number instead of the localized message text.
     * @param {unknown} error - Error thrown while creating the ledger table.
     * @returns {boolean} - True if the table was created by a concurrent session.
     */
    static isConcurrentCreationError(error) {
        let current = error;
        while (current instanceof Error) {
            const errorNumber = /** @type {{number?: unknown}} */ (current).number;
            if (typeof errorNumber === "number" && errorNumber === MSSQL_OBJECT_ALREADY_EXISTS_ERROR_NUMBER)
                return true;
            current = current.cause;
        }
        return false;
    }
    /**
     * Whether the error is a transient deadlock that should be retried.
     *
     * Concurrent boots also deadlock on the `INFORMATION_SCHEMA` metadata scan that
     * `getTableByName` performs on SQL Server; the victim transaction rolled back cleanly,
     * so retrying it is safe. Matched by numeric error number, never by message text.
     * @param {unknown} error - Error thrown while inspecting or creating the ledger table.
     * @returns {boolean} - True if the error is a retryable deadlock.
     */
    static isDeadlockError(error) {
        let current = error;
        while (current instanceof Error) {
            const errorNumber = /** @type {{number?: unknown}} */ (current).number;
            if (typeof errorNumber === "number" && errorNumber === MSSQL_DEADLOCK_VICTIM_ERROR_NUMBER)
                return true;
            current = current.cause;
        }
        return false;
    }
    /**
     * Creates the ledger table if it does not exist. This is the single definition of
     * the `schema_migrations` table shape.
     *
     * Safe under concurrency: a session that loses the create race (or deadlocks on the
     * catalog read) converges on the existing table instead of failing its caller. That
     * matters because this runs on every boot of a database configured for migrations
     * (see `Migrator#createMigrationsTableForDatabase` and
     * `migrateRequireContextForDatabase`), so a crash here takes down a whole test shard
     * or deployment over a table that provably already exists.
     * @param {import("./drivers/base.js").default} db - Database that should contain the ledger table.
     * @param {{maxAttempts?: number}} [args] - Retry budget for transient catalog deadlocks.
     * @returns {Promise<void>}
     */
    static async ensureTable(db, { maxAttempts = 3 } = {}) {
        let attempt = 0;
        while (true) {
            attempt++;
            try {
                if (await MigrationsLedger.tableExists(db))
                    return;
                const tableData = new TableData(TABLE_NAME, { ifNotExists: true });
                tableData.string("version", { null: false, primaryKey: true });
                for (const sql of await db.createTableSql(tableData)) {
                    await db.query(sql);
                }
                db.clearSchemaCache();
                return;
            }
            catch (error) {
                if (MigrationsLedger.isConcurrentCreationError(error)) {
                    // Another session created the ledger between our check and our create. The
                    // table exists with exactly this shape, so the goal state is already reached.
                    db.clearSchemaCache();
                    return;
                }
                if (MigrationsLedger.isDeadlockError(error) && attempt < maxAttempts) {
                    db.clearSchemaCache();
                    continue;
                }
                throw error;
            }
        }
    }
    /**
     * Every applied migration version recorded in the ledger.
     * @param {import("./drivers/base.js").default} db - Database whose applied versions are loaded.
     * @returns {Promise<string[]>} - Applied migration versions.
     */
    static async appliedVersions(db) {
        const rows = await db.select(TABLE_NAME);
        return rows.map((row) => `${digg(row, "version")}`);
    }
    /**
     * Whether the given version is recorded as applied.
     * @param {import("./drivers/base.js").default} db - Database whose ledger is queried.
     * @param {string} version - Migration version to look up.
     * @returns {Promise<boolean>} - Whether the migration version is applied.
     */
    static async hasVersion(db, version) {
        const rows = await db.newQuery()
            .from(TABLE_NAME)
            .where({ version })
            .results();
        return rows.length > 0;
    }
    /**
     * Records a single version as applied. The targeted existence check keeps the
     * migrator's per-migration hot path cheap (no full-table load per migration).
     * @param {import("./drivers/base.js").default} db - Database whose ledger receives the version.
     * @param {string} version - Migration version to record as applied.
     * @returns {Promise<void>}
     */
    static async recordVersion(db, version) {
        if (await MigrationsLedger.hasVersion(db, version))
            return;
        await db.insert({ tableName: TABLE_NAME, data: { version } });
    }
    /**
     * Removes a version from the ledger (used when migrating down).
     * @param {import("./drivers/base.js").default} db - Database whose ledger loses the version.
     * @param {string} version - Migration version to mark as unapplied.
     * @returns {Promise<void>}
     */
    static async removeVersion(db, version) {
        await db.delete({ tableName: TABLE_NAME, conditions: { version } });
    }
    /**
     * Baselines a database's ledger: records each version as applied without running
     * its migration. Idempotent — already-recorded versions are skipped. Ensures the
     * ledger table exists first, then loads the existing set once for the whole batch.
     *
     * The versions that are still missing are written through `db#insertMultiple`, so a
     * baseline costs a handful of round trips instead of one INSERT per version:
     * `insertMultiple` builds multi-row `INSERT ... VALUES` statements bounded by
     * `maxRowsPerInsert` / `maxInsertSqlBytes`. That matters on the out-of-band
     * provisioning paths (`baselineFromDatabase` via `SchemaCloner`), which baseline a
     * whole application's migration history into every fresh tenant database — one
     * INSERT per version there means hundreds of round trips per provisioned database.
     * @param {import("./drivers/base.js").default} db - Database whose ledger should be baselined.
     * @param {string[]} versions - Migration versions to record without running them.
     * @returns {Promise<string[]>} The versions that were newly recorded.
     */
    static async markApplied(db, versions) {
        await MigrationsLedger.ensureTable(db);
        const existing = new Set(await MigrationsLedger.appliedVersions(db));
        const recorded = [];
        for (const version of versions) {
            const normalizedVersion = `${version}`;
            if (existing.has(normalizedVersion))
                continue;
            existing.add(normalizedVersion);
            recorded.push(normalizedVersion);
        }
        if (recorded.length > 0) {
            await db.insertMultiple(TABLE_NAME, ["version"], recorded.map((version) => [version]));
        }
        return recorded;
    }
    /**
     * Baselines `targetDb` to match the applied versions of `sourceDb`. Use when a
     * provisioning path advanced `targetDb`'s schema to match `sourceDb` out of band
     * (e.g. cloning table structure between databases): the migrations are, by
     * construction, already applied on the target, so record them without re-running.
     * @param {{sourceDb: import("./drivers/base.js").default, targetDb: import("./drivers/base.js").default}} args - Source ledger and target database to baseline.
     * @returns {Promise<string[]>} The versions that were newly recorded on the target.
     */
    static async baselineFromDatabase({ sourceDb, targetDb }) {
        const sourceVersions = await MigrationsLedger.appliedVersions(sourceDb);
        return await MigrationsLedger.markApplied(targetDb, sourceVersions);
    }
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWlncmF0aW9ucy1sZWRnZXIuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi8uLi8uLi9zcmMvZGF0YWJhc2UvbWlncmF0aW9ucy1sZWRnZXIuanMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6IkFBQUEsWUFBWTtBQUVaLE9BQU8sRUFBQyxJQUFJLEVBQUMsTUFBTSxXQUFXLENBQUE7QUFDOUIsT0FBTyxTQUFTLE1BQU0sdUJBQXVCLENBQUE7QUFFN0MsTUFBTSxVQUFVLEdBQUcsbUJBQW1CLENBQUE7QUFDdEMsa0hBQWtIO0FBQ2xILE1BQU0sd0NBQXdDLEdBQUcsSUFBSSxDQUFBO0FBQ3JELHVHQUF1RztBQUN2RyxNQUFNLGtDQUFrQyxHQUFHLElBQUksQ0FBQTtBQUcvQzs7Ozs7Ozs7O0dBU0c7QUFDSCxNQUFNLENBQUMsT0FBTyxPQUFPLGdCQUFnQjtJQUNuQzs7O09BR0c7SUFDSCxNQUFNLENBQUMsU0FBUztRQUNkLE9BQU8sVUFBVSxDQUFBO0lBQ25CLENBQUM7SUFFRDs7OztPQUlHO0lBQ0gsTUFBTSxDQUFDLEtBQUssQ0FBQyxXQUFXLENBQUMsRUFBRTtRQUN6QixNQUFNLEtBQUssR0FBRyxNQUFNLEVBQUUsQ0FBQyxjQUFjLENBQUMsVUFBVSxFQUFFLEVBQUMsVUFBVSxFQUFFLEtBQUssRUFBQyxDQUFDLENBQUE7UUFFdEUsT0FBTyxPQUFPLENBQUMsS0FBSyxDQUFDLENBQUE7SUFDdkIsQ0FBQztJQUVEOzs7Ozs7Ozs7OztPQVdHO0lBQ0gsTUFBTSxDQUFDLHlCQUF5QixDQUFDLEtBQUs7UUFDcEMsSUFBSSxPQUFPLEdBQUcsS0FBSyxDQUFBO1FBRW5CLE9BQU8sT0FBTyxZQUFZLEtBQUssRUFBRSxDQUFDO1lBQ2hDLE1BQU0sV0FBVyxHQUFHLGlDQUFpQyxDQUFDLENBQUMsT0FBTyxDQUFDLENBQUMsTUFBTSxDQUFBO1lBRXRFLElBQUksT0FBTyxXQUFXLEtBQUssUUFBUSxJQUFJLFdBQVcsS0FBSyx3Q0FBd0M7Z0JBQUUsT0FBTyxJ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LGlCQUFpQixDQUFDLENBQUE7UUFDbEMsQ0FBQztRQUVELElBQUksUUFBUSxDQUFDLE1BQU0sR0FBRyxDQUFDLEVBQUUsQ0FBQztZQUN4QixNQUFNLEVBQUUsQ0FBQyxjQUFjLENBQUMsVUFBVSxFQUFFLENBQUMsU0FBUyxDQUFDLEVBQUUsUUFBUSxDQUFDLEdBQUcsQ0FBQyxDQUFDLE9BQU8sRUFBRSxFQUFFLENBQUMsQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLENBQUE7UUFDeEYsQ0FBQztRQUVELE9BQU8sUUFBUSxDQUFBO0lBQ2pCLENBQUM7SUFFRDs7Ozs7OztPQU9HO0lBQ0gsTUFBTSxDQUFDLEtBQUssQ0FBQyxvQkFBb0IsQ0FBQyxFQUFDLFFBQVEsRUFBRSxRQUFRLEVBQUM7UUFDcEQsTUFBTSxjQUFjLEdBQUcsTUFBTSxnQkFBZ0IsQ0FBQyxlQUFlLENBQUMsUUFBUSxDQUFDLENBQUE7UUFFdkUsT0FBTyxNQUFNLGdCQUFnQixDQUFDLFdBQVcsQ0FBQyxRQUFRLEVBQUUsY0FBYyxDQUFDLENBQUE7SUFDckUsQ0FBQztDQUNGIiwic291cmNlc0NvbnRlbnQiOlsiLy8gQHRzLWNoZWNrXG5cbmltcG9ydCB7ZGlnZ30gZnJvbSBcImRpZ2dlcml6ZVwiXG5pbXBvcnQgVGFibGVEYXRhIGZyb20gXCIuL3RhYmxlLWRhdGEvaW5kZXguanNcIlxuXG5jb25zdCBUQUJMRV9OQU1FID0gXCJzY2hlbWFfbWlncmF0aW9uc1wiXG4vKiogU1FMIFNlcnZlciBcIlRoZXJlIGlzIGFscmVhZHkgYW4gb2JqZWN0IG5hbWVkIC4uLlwiIOKAlCByYWlzZWQgd2hlbiB0d28gc2Vzc2lvbnMgcmFjZSB0byBjcmVhdGUgdGhlIHNhbWUgdGFibGUuICovXG5jb25zdCBNU1NRTF9PQkpFQ1RfQUxSRUFEWV9FWElTVFNfRVJST1JfTlVNQkVSID0gMjcxNFxuLyoqIFNRTCBTZXJ2ZXIgZGVhZGxvY2sgdmljdGltIOKAlCByYWlzZWQgd2hlbiBjb25jdXJyZW50IHNlc3Npb25zIGRlYWRsb2NrIG9uIHRoZSBzYW1lIGNhdGFsb2cgcmVhZHMuICovXG5jb25zdCBNU1NRTF9ERUFETE9DS19WSUNUSU1fRVJST1JfTlVNQkVSID0gMTIwNVxuXG5cbi8qKlxuICogU2luZ2xlIG93bmVyIG9mIHRoZSBgc2NoZW1hX21pZ3JhdGlvbnNgIGxlZGdlciBzaGFwZSBhbmQgdGhlIG9ubHkgcGxhY2UgdGhhdCByZWFkc1xuICogb3Igd3JpdGVzIGFwcGxpZWQgbWlncmF0aW9uIHZlcnNpb25zIGZvciBhIGRhdGFiYXNlIGNvbm5lY3Rpb24uIFRoZSBtaWdyYXRvciB1c2VzXG4gKiBpdCB0byByZWNvcmQgdmVyc2lvbnMgYXMgaXQgcnVucyBtaWdyYXRpb25zOyBwcm92aXNpb25pbmcgLyBzY2hlbWEtY2xvbmUgcGF0aHMgdXNlXG4gKiBgbWFya0FwcGxpZWRgIC8gYGJhc2VsaW5lRnJvbURhdGFiYXNlYCB0byByZWNvcmQgdmVyc2lvbnMgYXMgYXBwbGllZCBXSVRIT1VUXG4gKiByZS1ydW5uaW5nIHRoZW0gKHRoZSBSYWlscyBgc2NoZW1hOmxvYWRgIC8gRmx5d2F5IGBiYXNlbGluZWAgaWRlYSkuIFRoYXQga2VlcHMgdGhlXG4gKiBsZWRnZXIgaG9uZXN0IHdoZW4gYSBkYXRhYmFzZSdzIHNjaGVtYSB3YXMgYWR2YW5jZWQgb3V0IG9mIGJhbmQg4oCUIGUuZy4gYnkgY2xvbmluZ1xuICogdGFibGUgc3RydWN0dXJlIGJldHdlZW4gZGF0YWJhc2VzIOKAlCBzbyB0aGUgbWlncmF0b3IgZG9lcyBub3QgbGF0ZXIgcmUtcnVuIGFcbiAqIG1pZ3JhdGlvbiB3aG9zZSBzY2hlbWEgb2JqZWN0IGFscmVhZHkgZXhpc3RzLlxuICovXG5leHBvcnQgZGVmYXVsdCBjbGFzcyBNaWdyYXRpb25zTGVkZ2VyIHtcbiAgLyoqXG4gICAqIFRoZSBsZWRnZXIgdGFibGUgbmFtZS5cbiAgICogQHJldHVybnMge3N0cmluZ30gLSBMZWRnZXIgdGFibGUgbmFtZS5cbiAgICovXG4gIHN0YXRpYyB0YWJsZU5hbWUoKSB7XG4gICAgcmV0dXJuIFRBQkxFX05BTUVcbiAgfVxuXG4gIC8qKlxuICAgKiBXaGV0aGVyIHRoZSBsZWRnZXIgdGFibGUgZXhpc3RzIG9uIHRoZSBnaXZlbiBkYXRhYmFzZS5cbiAgICogQHBhcmFtIHtpbXBvcnQoXCIuL2RyaXZlcnMvYmFzZS5qc1wiKS5kZWZhdWx0fSBkYiAtIERhdGFiYXNlIHdob3NlIG1pZ3JhdGlvbiBsZWRnZXIgaXMgaW5zcGVjdGVkLlxuICAgKiBAcmV0dXJucyB7UHJvbWlzZTxib29sZWFuPn0gLSBXaGV0aGVyIHRoZSBsZWRnZXIgdGFibGUgZXhpc3RzLlxuICAgKi9cbiAgc3RhdGljIGFzeW5jIHRhYmxlRXhpc3RzKGRiKSB7XG4gICAgY29uc3QgdGFibGUgPSBhd2FpdCBkYi5nZXRUYWJsZUJ5TmFtZShUQUJMRV9OQU1FLCB7dGhyb3dFcnJvcjogZmFsc2V9KVxuXG4gICAgcmV0dXJuIEJvb2xlYW4odGFibGUpXG4gIH1cblxuICAvKipcbiAgICogV2hldGhlciB0aGUgZXJyb3IgbWVhbnMgYSBjb25jdXJyZW50IHNlc3Npb24gYWxyZWFkeSBjcmVhdGVkIHRoZSBsZWRnZXIgdGFibGUuXG4gICAqXG4gICAqIFNldmVyYWwgcHJvY2Vzc2VzIGJvb3RzdHJhcCB0aGUgc2FtZSBkYXRhYmFzZSBhdCB0aGUgc2FtZSB0aW1lIChmb3IgZXhhbXBsZSBldmVyeVxuICAgKiBDSSB0ZXN0IHNoYXJkKSwgYW5kIHRoZSBNU1NRTCBgSUYgTk9UIEVYSVNUUyAoLi4uKSBCRUdJTiBDUkVBVEUgVEFCTEUgLi4uIEVORGAgZ3VhcmRcbiAgICogaXMgTk9UIGF0b21pYzogdHdvIHNlc3Npb25zIGNhbiBib3RoIGV2YWx1YXRlIHRoZSBjaGVjayBhcyBmYWxzZSBhbmQgdGhlbiBib3RoXG4gICAqIGNyZWF0ZSwgc28gdGhlIGxvc2VyIGlzIHJlamVjdGVkLiBXYWxrcyB0aGUgd3JhcHBlZC1lcnJvciBjYXVzZSBjaGFpbiBiZWNhdXNlXG4gICAqIGBkYi5xdWVyeWAgcmUtd3JhcHMgdGhlIGRyaXZlcidzIGBSZXF1ZXN0RXJyb3JgIGluIGEgcGxhaW4gYEVycm9yYCwgYW5kIG1hdGNoZXMgdGhlXG4gICAqIHN0YWJsZSBudW1lcmljIGVycm9yIG51bWJlciBpbnN0ZWFkIG9mIHRoZSBsb2NhbGl6ZWQgbWVzc2FnZSB0ZXh0LlxuICAgKiBAcGFyYW0ge3Vua25vd259IGVycm9yIC0gRXJyb3IgdGhyb3duIHdoaWxlIGNyZWF0aW5nIHRoZSBsZWRnZXIgdGFibGUuXG4gICAqIEByZXR1cm5zIHtib29sZWFufSAtIFRydWUgaWYgdGhlIHRhYmxlIHdhcyBjcmVhdGVkIGJ5IGEgY29uY3VycmVudCBzZXNzaW9uLlxuICAgKi9cbiAgc3RhdGljIGlzQ29uY3VycmVudENyZWF0aW9uRXJyb3IoZXJyb3IpIHtcbiAgICBsZXQgY3VycmVudCA9IGVycm9yXG5cbiAgICB3aGlsZSAoY3VycmVudCBpbnN0YW5jZW9mIEVycm9yKSB7XG4gICAgICBjb25zdCBlcnJvck51bWJlciA9IC8qKiBAdHlwZSB7e251bWJlcj86IHVua25vd259fSAqLyAoY3VycmVudCkubnVtYmVyXG5cbiAgICAgIGlmICh0eXBlb2YgZXJyb3JOdW1iZXIgPT09IFwibnVtYmVyXCIgJiYgZXJyb3JOdW1iZXIgPT09IE1TU1FMX09CSkVDVF9BTFJFQURZX0VYSVNUU19FUlJPUl9OVU1CRVIpIHJldHVybiB0cnVlXG5cbiAgICAgIGN1cnJlbnQgPSBjdXJyZW50LmNhdXNlXG4gICAgfVxuXG4gICAgcmV0dXJuIGZhbHNlXG4gIH1cblxuICAvKipcbiAgICogV2hldGhlciB0aGUgZXJyb3IgaXMgYSB0cmFuc2llbnQgZGVhZGxvY2sgdGhhdCBzaG91bGQgYmUgcmV0cmllZC5cbiAgICpcbiAgICogQ29uY3VycmVudCBib290cyBhbHNvIGRlYWRsb2NrIG9uIHRoZSBgSU5GT1JNQVRJT05fU0NIRU1BYCBtZXRhZGF0YSBzY2FuIHRoYXRcbiAgICogYGdldFRhYmxlQnlOYW1lYCBwZXJmb3JtcyBvbiBTUUwgU2VydmVyOyB0aGUgdmljdGltIHRyYW5zYWN0aW9uIHJvbGxlZCBiYWNrIGNsZWFubHksXG4gICAqIHNvIHJldHJ5aW5nIGl0IGlzIHNhZmUuIE1hdGNoZWQgYnkgbnVtZXJpYyBlcnJvciBudW1iZXIsIG5ldmVyIGJ5IG1lc3NhZ2UgdGV4dC5cbiAgICogQHBhcmFtIHt1bmtub3dufSBlcnJvciAtIEVycm9yIHRocm93biB3aGlsZSBpbnNwZWN0aW5nIG9yIGNyZWF0aW5nIHRoZSBsZWRnZXIgdGFibGUuXG4gICAqIEByZXR1cm5zIHtib29sZWFufSAtIFRydWUgaWYgdGhlIGVycm9yIGlzIGEgcmV0cnlhYmxlIGRlYWRsb2NrLlxuICAgKi9cbiAgc3RhdGljIGlzRGVhZGxvY2tFcnJvcihlcnJvcikge1xuICAgIGxldCBjdXJyZW50ID0gZXJyb3JcblxuICAgIHdoaWxlIChjdXJyZW50IGluc3RhbmNlb2YgRXJyb3IpIHtcbiAgICAgIGNvbnN0IGVycm9yTnVtYmVyID0gLyoqIEB0eXBlIHt7bnVtYmVyPzogdW5rbm93bn19ICovIChjdXJyZW50KS5udW1iZXJcblxuICAgICAgaWYgKHR5cGVvZiBlcnJvck51bWJlciA9PT0gXCJudW1iZXJcIiAmJiBlcnJvck51bWJlciA9PT0gTVNTUUxfREVBRExPQ0tfVklDVElNX0VSUk9SX05VTUJFUikgcmV0dXJuIHRydWVcblxuICAgICAgY3VycmVudCA9IGN1cnJlbnQuY2F1c2VcbiAgICB9XG5cbiAgICByZXR1cm4gZmFsc2VcbiAgfVxuXG4gIC8qKlxuICAgKiBDcmVhdGVzIHRoZSBsZWRnZXIgdGFibGUgaWYgaXQgZG9lcyBub3QgZXhpc3QuIFRoaXMgaXMgdGhlIHNpbmdsZSBkZWZpbml0aW9uIG9mXG4gICAqIHRoZSBgc2NoZW1hX21pZ3JhdGlvbnNgIHRhYmxlIHNoYXBlLlxuICAgKlxuICAgKiBTYWZlIHVuZGVyIGNvbmN1cnJlbmN5OiBhIHNlc3Npb24gdGhhdCBsb3NlcyB0aGUgY3JlYXRlIHJhY2UgKG9yIGRlYWRsb2NrcyBvbiB0aGVcbiAgICogY2F0YWxvZyByZWFkKSBjb252ZXJnZXMgb24gdGhlIGV4aXN0aW5nIHRhYmxlIGluc3RlYWQgb2YgZmFpbGluZyBpdHMgY2FsbGVyLiBUaGF0XG4gICAqIG1hdHRlcnMgYmVjYXVzZSB0aGlzIHJ1bnMgb24gZXZlcnkgYm9vdCBvZiBhIGRhdGFiYXNlIGNvbmZpZ3VyZWQgZm9yIG1pZ3JhdGlvbnNcbiAgICogKHNlZSBgTWlncmF0b3IjY3JlYXRlTWlncmF0aW9uc1RhYmxlRm9yRGF0YWJhc2VgIGFuZFxuICAgKiBgbWlncmF0ZVJlcXVpcmVDb250ZXh0Rm9yRGF0YWJhc2VgKSwgc28gYSBjcmFzaCBoZXJlIHRha2VzIGRvd24gYSB3aG9sZSB0ZXN0IHNoYXJkXG4gICAqIG9yIGRlcGxveW1lbnQgb3ZlciBhIHRhYmxlIHRoYXQgcHJvdmFibHkgYWxyZWFkeSBleGlzdHMuXG4gICAqIEBwYXJhbSB7aW1wb3J0KFwiLi9kcml2ZXJzL2Jhc2UuanNcIikuZGVmYXVsdH0gZGIgLSBEYXRhYmFzZSB0aGF0IHNob3VsZCBjb250YWluIHRoZSBsZWRnZXIgdGFibGUuXG4gICAqIEBwYXJhbSB7e21heEF0dGVtcHRzPzogbnVtYmVyfX0gW2FyZ3NdIC0gUmV0cnkgYnVkZ2V0IGZvciB0cmFuc2llbnQgY2F0YWxvZyBkZWFkbG9ja3MuXG4gICAqIEByZXR1cm5zIHtQcm9taXNlPHZvaWQ+fVxuICAgKi9cbiAgc3RhdGljIGFzeW5jIGVuc3VyZVRhYmxlKGRiLCB7bWF4QXR0ZW1wdHMgPSAzfSA9IHt9KSB7XG4gICAgbGV0IGF0dGVtcHQgPSAwXG5cbiAgICB3aGlsZSAodHJ1ZSkge1xuICAgICAgYXR0ZW1wdCsrXG5cbiAgICAgIHRyeSB7XG4gICAgICAgIGlmIChhd2FpdCBNaWdyYXRpb25zTGVkZ2VyLnRhYmxlRXhpc3RzKGRiKSkgcmV0dXJuXG5cbiAgICAgICAgY29uc3QgdGFibGVEYXRhID0gbmV3IFRhYmxlRGF0YShUQUJMRV9OQU1FLCB7aWZOb3RFeGlzdHM6IHRydWV9KVxuXG4gICAgICAgIHRhYmxlRGF0YS5zdHJpbmcoXCJ2ZXJzaW9uXCIsIHtudWxsOiBmYWxzZSwgcHJpbWFyeUtleTogdHJ1ZX0pXG5cbiAgICAgICAgZm9yIChjb25zdCBzcWwgb2YgYXdhaXQgZGIuY3JlYXRlVGFibGVTcWwodGFibGVEYXRhKSkge1xuICAgICAgICAgIGF3YWl0IGRiLnF1ZXJ5KHNxbClcbiAgICAgICAgfVxuXG4gICAgICAgIGRiLmNsZWFyU2NoZW1hQ2FjaGUoKVxuXG4gICAgICAgIHJldHVyblxuICAgICAgfSBjYXRjaCAoZXJyb3IpIHtcbiAgICAgICAgaWYgKE1pZ3JhdGlvbnNMZWRnZXIuaXNDb25jdXJyZW50Q3JlYXRpb25FcnJvcihlcnJvcikpIHtcbiAgICAgICAgICAvLyBBbm90aGVyIHNlc3Npb24gY3JlYXRlZCB0aGUgbGVkZ2VyIGJldHdlZW4gb3VyIGNoZWNrIGFuZCBvdXIgY3JlYXRlLiBUaGVcbiAgICAgICAgICAvLyB0YWJsZSBleGlzdHMgd2l0aCBleGFjdGx5IHRoaXMgc2hhcGUsIHNvIHRoZSBnb2FsIHN0YXRlIGlzIGFscmVhZHkgcmVhY2hlZC5cbiAgICAgICAgICBkYi5jbGVhclNjaGVtYUNhY2hlKClcblxuICAgICAgICAgIHJldHVyblxuICAgICAgICB9XG5cbiAgICAgICAgaWYgKE1pZ3JhdGlvbnNMZWRnZXIuaXNEZWFkbG9ja0Vycm9yKGVycm9yKSAmJiBhdHRlbXB0IDwgbWF4QXR0ZW1wdHMpIHtcbiAgICAgICAgICBkYi5jbGVhclNjaGVtYUNhY2hlKClcblxuICAgICAgICAgIGNvbnRpbnVlXG4gICAgICAgIH1cblxuICAgICAgICB0aHJvdyBlcnJvclxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIC8qKlxuICAgKiBFdmVyeSBhcHBsaWVkIG1pZ3JhdGlvbiB2ZXJzaW9uIHJlY29yZGVkIGluIHRoZSBsZWRnZXIuXG4gICAqIEBwYXJhbSB7aW1wb3J0KFwiLi9kcml2ZXJzL2Jhc2UuanNcIikuZGVmYXVsdH0gZGIgLSBEYXRhYmFzZSB3aG9zZSBhcHBsaWVkIHZlcnNpb25zIGFyZSBsb2FkZWQuXG4gICAqIEByZXR1cm5zIHtQcm9taXNlPHN0cmluZ1tdPn0gLSBBcHBsaWVkIG1pZ3JhdGlvbiB2ZXJzaW9ucy5cbiAgICovXG4gIHN0YXRpYyBhc3luYyBhcHBsaWVkVmVyc2lvbnMoZGIpIHtcbiAgICBjb25zdCByb3dzID0gYXdhaXQgZGIuc2VsZWN0KFRBQkxFX05BTUUpXG5cbiAgICByZXR1cm4gcm93cy5tYXAoKHJvdykgPT4gYCR7ZGlnZyhyb3csIFwidmVyc2lvblwiKX1gKVxuICB9XG5cbiAgLyoqXG4gICAqIFdoZXRoZXIgdGhlIGdpdmVuIHZlcnNpb24gaXMgcmVjb3JkZWQgYXMgYXBwbGllZC5cbiAgICogQHBhcmFtIHtpbXBvcnQoXCIuL2RyaXZlcnMvYmFzZS5qc1wiKS5kZWZhdWx0fSBkYiAtIERhdGFiYXNlIHdob3NlIGxlZGdlciBpcyBxdWVyaWVkLlxuICAgKiBAcGFyYW0ge3N0cmluZ30gdmVyc2lvbiAtIE1pZ3JhdGlvbiB2ZXJzaW9uIHRvIGxvb2sgdXAuXG4gICAqIEByZXR1cm5zIHtQcm9taXNlPGJvb2xlYW4+fSAtIFdoZXRoZXIgdGhlIG1pZ3JhdGlvbiB2ZXJzaW9uIGlzIGFwcGxpZWQuXG4gICAqL1xuICBzdGF0aWMgYXN5bmMgaGFzVmVyc2lvbihkYiwgdmVyc2lvbikge1xuICAgIGNvbnN0IHJvd3MgPSBhd2FpdCBkYi5uZXdRdWVyeSgpXG4gICAgICAuZnJvbShUQUJMRV9OQU1FKVxuICAgICAgLndoZXJlKHt2ZXJzaW9ufSlcbiAgICAgIC5yZXN1bHRzKClcblxuICAgIHJldHVybiByb3dzLmxlbmd0aCA+IDBcbiAgfVxuXG4gIC8qKlxuICAgKiBSZWNvcmRzIGEgc2luZ2xlIHZlcnNpb24gYXMgYXBwbGllZC4gVGhlIHRhcmdldGVkIGV4aXN0ZW5jZSBjaGVjayBrZWVwcyB0aGVcbiAgICogbWlncmF0b3IncyBwZXItbWlncmF0aW9uIGhvdCBwYXRoIGNoZWFwIChubyBmdWxsLXRhYmxlIGxvYWQgcGVyIG1pZ3JhdGlvbikuXG4gICAqIEBwYXJhbSB7aW1wb3J0KFwiLi9kcml2ZXJzL2Jhc2UuanNcIikuZGVmYXVsdH0gZGIgLSBEYXRhYmFzZSB3aG9zZSBsZWRnZXIgcmVjZWl2ZXMgdGhlIHZlcnNpb24uXG4gICAqIEBwYXJhbSB7c3RyaW5nfSB2ZXJzaW9uIC0gTWlncmF0aW9uIHZlcnNpb24gdG8gcmVjb3JkIGFzIGFwcGxpZWQuXG4gICAqIEByZXR1cm5zIHtQcm9taXNlPHZvaWQ+fVxuICAgKi9cbiAgc3RhdGljIGFzeW5jIHJlY29yZFZlcnNpb24oZGIsIHZlcnNpb24pIHtcbiAgICBpZiAoYXdhaXQgTWlncmF0aW9uc0xlZGdlci5oYXNWZXJzaW9uKGRiLCB2ZXJzaW9uKSkgcmV0dXJuXG5cbiAgICBhd2FpdCBkYi5pbnNlcnQoe3RhYmxlTmFtZTogVEFCTEVfTkFNRSwgZGF0YToge3ZlcnNpb259fSlcbiAgfVxuXG4gIC8qKlxuICAgKiBSZW1vdmVzIGEgdmVyc2lvbiBmcm9tIHRoZSBsZWRnZXIgKHVzZWQgd2hlbiBtaWdyYXRpbmcgZG93bikuXG4gICAqIEBwYXJhbSB7aW1wb3J0KFwiLi9kcml2ZXJzL2Jhc2UuanNcIikuZGVmYXVsdH0gZGIgLSBEYXRhYmFzZSB3aG9zZSBsZWRnZXIgbG9zZXMgdGhlIHZlcnNpb24uXG4gICAqIEBwYXJhbSB7c3RyaW5nfSB2ZXJzaW9uIC0gTWlncmF0aW9uIHZlcnNpb24gdG8gbWFyayBhcyB1bmFwcGxpZWQuXG4gICAqIEByZXR1cm5zIHtQcm9taXNlPHZvaWQ+fVxuICAgKi9cbiAgc3RhdGljIGFzeW5jIHJlbW92ZVZlcnNpb24oZGIsIHZlcnNpb24pIHtcbiAgICBhd2FpdCBkYi5kZWxldGUoe3RhYmxlTmFtZTogVEFCTEVfTkFNRSwgY29uZGl0aW9uczoge3ZlcnNpb259fSlcbiAgfVxuXG4gIC8qKlxuICAgKiBCYXNlbGluZXMgYSBkYXRhYmFzZSdzIGxlZGdlcjogcmVjb3JkcyBlYWNoIHZlcnNpb24gYXMgYXBwbGllZCB3aXRob3V0IHJ1bm5pbmdcbiAgICogaXRzIG1pZ3JhdGlvbi4gSWRlbXBvdGVudCDigJQgYWxyZWFkeS1yZWNvcmRlZCB2ZXJzaW9ucyBhcmUgc2tpcHBlZC4gRW5zdXJlcyB0aGVcbiAgICogbGVkZ2VyIHRhYmxlIGV4aXN0cyBmaXJzdCwgdGhlbiBsb2FkcyB0aGUgZXhpc3Rpbmcgc2V0IG9uY2UgZm9yIHRoZSB3aG9sZSBiYXRjaC5cbiAgICpcbiAgICogVGhlIHZlcnNpb25zIHRoYXQgYXJlIHN0aWxsIG1pc3NpbmcgYXJlIHdyaXR0ZW4gdGhyb3VnaCBgZGIjaW5zZXJ0TXVsdGlwbGVgLCBzbyBhXG4gICAqIGJhc2VsaW5lIGNvc3RzIGEgaGFuZGZ1bCBvZiByb3VuZCB0cmlwcyBpbnN0ZWFkIG9mIG9uZSBJTlNFUlQgcGVyIHZlcnNpb246XG4gICAqIGBpbnNlcnRNdWx0aXBsZWAgYnVpbGRzIG11bHRpLXJvdyBgSU5TRVJUIC4uLiBWQUxVRVNgIHN0YXRlbWVudHMgYm91bmRlZCBieVxuICAgKiBgbWF4Um93c1Blckluc2VydGAgLyBgbWF4SW5zZXJ0U3FsQnl0ZXNgLiBUaGF0IG1hdHRlcnMgb24gdGhlIG91dC1vZi1iYW5kXG4gICAqIHByb3Zpc2lvbmluZyBwYXRocyAoYGJhc2VsaW5lRnJvbURhdGFiYXNlYCB2aWEgYFNjaGVtYUNsb25lcmApLCB3aGljaCBiYXNlbGluZSBhXG4gICAqIHdob2xlIGFwcGxpY2F0aW9uJ3MgbWlncmF0aW9uIGhpc3RvcnkgaW50byBldmVyeSBmcmVzaCB0ZW5hbnQgZGF0YWJhc2Ug4oCUIG9uZVxuICAgKiBJTlNFUlQgcGVyIHZlcnNpb24gdGhlcmUgbWVhbnMgaHVuZHJlZHMgb2Ygcm91bmQgdHJpcHMgcGVyIHByb3Zpc2lvbmVkIGRhdGFiYXNlLlxuICAgKiBAcGFyYW0ge2ltcG9ydChcIi4vZHJpdmVycy9iYXNlLmpzXCIpLmRlZmF1bHR9IGRiIC0gRGF0YWJhc2Ugd2hvc2UgbGVkZ2VyIHNob3VsZCBiZSBiYXNlbGluZWQuXG4gICAqIEBwYXJhbSB7c3RyaW5nW119IHZlcnNpb25zIC0gTWlncmF0aW9uIHZlcnNpb25zIHRvIHJlY29yZCB3aXRob3V0IHJ1bm5pbmcgdGhlbS5cbiAgICogQHJldHVybnMge1Byb21pc2U8c3RyaW5nW10+fSBUaGUgdmVyc2lvbnMgdGhhdCB3ZXJlIG5ld2x5IHJlY29yZGVkLlxuICAgKi9cbiAgc3RhdGljIGFzeW5jIG1hcmtBcHBsaWVkKGRiLCB2ZXJzaW9ucykge1xuICAgIGF3YWl0IE1pZ3JhdGlvbnNMZWRnZXIuZW5zdXJlVGFibGUoZGIpXG5cbiAgICBjb25zdCBleGlzdGluZyA9IG5ldyBTZXQoYXdhaXQgTWlncmF0aW9uc0xlZGdlci5hcHBsaWVkVmVyc2lvbnMoZGIpKVxuICAgIGNvbnN0IHJlY29yZGVkID0gW11cblxuICAgIGZvciAoY29uc3QgdmVyc2lvbiBvZiB2ZXJzaW9ucykge1xuICAgICAgY29uc3Qgbm9ybWFsaXplZFZlcnNpb24gPSBgJHt2ZXJzaW9ufWBcblxuICAgICAgaWYgKGV4aXN0aW5nLmhhcyhub3JtYWxpemVkVmVyc2lvbikpIGNvbnRpbnVlXG5cbiAgICAgIGV4aXN0aW5nLmFkZChub3JtYWxpemVkVmVyc2lvbilcbiAgICAgIHJlY29yZGVkLnB1c2gobm9ybWFsaXplZFZlcnNpb24pXG4gICAgfVxuXG4gICAgaWYgKHJlY29yZGVkLmxlbmd0aCA+IDApIHtcbiAgICAgIGF3YWl0IGRiLmluc2VydE11bHRpcGxlKFRBQkxFX05BTUUsIFtcInZlcnNpb25cIl0sIHJlY29yZGVkLm1hcCgodmVyc2lvbikgPT4gW3ZlcnNpb25dKSlcbiAgICB9XG5cbiAgICByZXR1cm4gcmVjb3JkZWRcbiAgfVxuXG4gIC8qKlxuICAgKiBCYXNlbGluZXMgYHRhcmdldERiYCB0byBtYXRjaCB0aGUgYXBwbGllZCB2ZXJzaW9ucyBvZiBgc291cmNlRGJgLiBVc2Ugd2hlbiBhXG4gICAqIHByb3Zpc2lvbmluZyBwYXRoIGFkdmFuY2VkIGB0YXJnZXREYmAncyBzY2hlbWEgdG8gbWF0Y2ggYHNvdXJjZURiYCBvdXQgb2YgYmFuZFxuICAgKiAoZS5nLiBjbG9uaW5nIHRhYmxlIHN0cnVjdHVyZSBiZXR3ZWVuIGRhdGFiYXNlcyk6IHRoZSBtaWdyYXRpb25zIGFyZSwgYnlcbiAgICogY29uc3RydWN0aW9uLCBhbHJlYWR5IGFwcGxpZWQgb24gdGhlIHRhcmdldCwgc28gcmVjb3JkIHRoZW0gd2l0aG91dCByZS1ydW5uaW5nLlxuICAgKiBAcGFyYW0ge3tzb3VyY2VEYjogaW1wb3J0KFwiLi9kcml2ZXJzL2Jhc2UuanNcIikuZGVmYXVsdCwgdGFyZ2V0RGI6IGltcG9ydChcIi4vZHJpdmVycy9iYXNlLmpzXCIpLmRlZmF1bHR9fSBhcmdzIC0gU291cmNlIGxlZGdlciBhbmQgdGFyZ2V0IGRhdGFiYXNlIHRvIGJhc2VsaW5lLlxuICAgKiBAcmV0dXJucyB7UHJvbWlzZTxzdHJpbmdbXT59IFRoZSB2ZXJzaW9ucyB0aGF0IHdlcmUgbmV3bHkgcmVjb3JkZWQgb24gdGhlIHRhcmdldC5cbiAgICovXG4gIHN0YXRpYyBhc3luYyBiYXNlbGluZUZyb21EYXRhYmFzZSh7c291cmNlRGIsIHRhcmdldERifSkge1xuICAgIGNvbnN0IHNvdXJjZVZlcnNpb25zID0gYXdhaXQgTWlncmF0aW9uc0xlZGdlci5hcHBsaWVkVmVyc2lvbnMoc291cmNlRGIpXG5cbiAgICByZXR1cm4gYXdhaXQgTWlncmF0aW9uc0xlZGdlci5tYXJrQXBwbGllZCh0YXJnZXREYiwgc291cmNlVmVyc2lvbnMpXG4gIH1cbn1cbiJdfQ==