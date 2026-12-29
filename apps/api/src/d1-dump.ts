import { normalizePersian } from '@tali/domain'
import { Effect } from 'effect'
import { D1Client } from '@effect/sql-d1'

/**
 * A self-contained SQLite dump of the Tali D1 database (ticket #85).
 *
 * Cloudflare's D1 export endpoint cannot export a database that contains
 * virtual tables, and `notes_fts` is an FTS5 virtual table (#41), so the
 * nightly job builds the dump itself from the D1 binding:
 *
 * - `sqlite_schema` supplies every `CREATE TABLE` / `CREATE INDEX` /
 *   `CREATE VIRTUAL TABLE` statement (FTS5 shadow tables are skipped — creating
 *   the virtual table recreates them);
 * - one `SELECT *` per table reads the rows, all of them in **one**
 *   `D1Client.batch()`. D1 runs a batch as a single SQL transaction on its
 *   single-writer database (<https://developers.cloudflare.com/d1/worker-api/d1-database/#batch>:
 *   "Batched statements are SQL transactions"), so no write can land between
 *   two tables' reads and the dump is one consistent snapshot. Separate reads
 *   could capture a feed row without its entity row, or the reverse;
 * - the result is a plain `.sql` script that `wrangler d1 execute --file` (or
 *   the local restore drill) can replay into an empty database;
 * - the script ends by rotating the sync epoch (migration 0016), so every
 *   database restored from it is a new feed history and clients re-bootstrap
 *   instead of trusting cursors from the history the restore rolled back.
 *
 * The dump is intentionally **not** a streaming format: the single-batch read
 * materializes every row at once anyway, and the product is a two-user
 * household, so the whole script fits in a Worker's 128 MB. Peak memory is
 * roughly the rows plus the script (while rendering), then the script plus its
 * UTF-8 bytes (while uploading): about three times the dump size. See the size
 * ceiling in `docs/backup-restore.md`. The row/statement batching below keeps
 * each `INSERT` small enough for D1's statement-size limit, which is what makes
 * a large note body safe.
 */

export interface SchemaStatement {
  readonly type: string
  readonly name: string
  readonly sql: string
}

export interface DumpTable {
  readonly name: string
  readonly rows: ReadonlyArray<Record<string, unknown>>
}

export interface TableStat {
  readonly name: string
  readonly rows: number
}

export interface DatabaseDump {
  /** The script. The caller encodes it once for upload and hashing. */
  readonly sql: string
  readonly tables: ReadonlyArray<TableStat>
}

/** Create tables in the order the migrations created them (parents first). */
const orderedTables = (
  tables: ReadonlyArray<DumpTable>,
  schema: ReadonlyArray<SchemaStatement>,
): ReadonlyArray<DumpTable> => {
  const rank = new Map(
    schema
      .filter(statement => statement.type === 'table')
      .map((statement, index) => [statement.name, index]),
  )
  return [...tables].sort((a, b) => {
    const left = rank.get(a.name) ?? Number.MAX_SAFE_INTEGER
    const right = rank.get(b.name) ?? Number.MAX_SAFE_INTEGER
    if (left !== right) return left - right
    return a.name.localeCompare(b.name)
  })
}

const MAX_INSERT_BYTES = 60_000
const MAX_INSERT_ROWS = 100

const encoder = new TextEncoder()

/** D1 caps a statement's UTF-8 size, so string `.length` is not the unit. */
const utf8Bytes = (text: string): number => encoder.encode(text).byteLength

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`

const quoteText = (value: string): string => `'${value.replace(/'/g, "''")}'`

const bytesOf = (value: unknown): Uint8Array | undefined => {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return undefined
}

const sqlValue = (value: unknown): string => {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL'
  }
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'string') return quoteText(value)
  const bytes = bytesOf(value)
  if (bytes !== undefined) {
    const hex = [...bytes]
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
    return `X'${hex}'`
  }
  return quoteText(JSON.stringify(value))
}

const terminate = (statement: string): string => {
  const trimmed = statement.trim()
  return trimmed.endsWith(';') ? trimmed : `${trimmed};`
}

// SQL files stay directly importable. For a very large row, stage its cells
// as raw bytes. Only cast back to text after all chunks have been joined so
// a multi-byte code point split across statements is preserved.
const cellTable = '"__tali_restore_cells"'
const stagedInsert = (
  prefix: string,
  values: ReadonlyArray<unknown>,
): string[] => {
  const statements = [
    `CREATE TABLE ${cellTable} (id INTEGER PRIMARY KEY, value BLOB NOT NULL);`,
  ]
  const expressions = values.map((value, index) => {
    const bytes =
      typeof value === 'string' ? encoder.encode(value) : bytesOf(value)
    if (bytes === undefined) return sqlValue(value)
    statements.push(`INSERT INTO ${cellTable} VALUES (${index}, X'');`)
    for (let offset = 0; offset < bytes.length; offset += 24000) {
      const chunk = sqlValue(bytes.subarray(offset, offset + 24000))
      statements.push(
        `UPDATE ${cellTable} SET value=CAST(value || ${chunk} AS BLOB) WHERE id=${index};`,
      )
    }
    const cell = `(SELECT value FROM ${cellTable} WHERE id=${index})`
    return typeof value === 'string' ? `CAST(${cell} AS TEXT)` : cell
  })
  statements.push(
    `${prefix}(${expressions.join(', ')});`,
    `DROP TABLE ${cellTable};`,
  )
  return statements
}

const insertStatements = (table: DumpTable): ReadonlyArray<string> => {
  if (table.rows.length === 0) return []
  const columns = [...new Set(table.rows.flatMap(row => Object.keys(row)))]
  const prefix = `INSERT INTO ${quoteIdent(table.name)} (${columns.map(quoteIdent).join(', ')}) VALUES\n  `
  const overhead = utf8Bytes(prefix) + 1
  const separator = ',\n  '
  const statements: Array<string> = []
  let rows: Array<string> = []
  let bytes = overhead
  const flush = () => {
    if (rows.length === 0) return
    statements.push(prefix + rows.join(separator) + ';')
    rows = []
    bytes = overhead
  }

  for (const row of table.rows) {
    const values = columns.map(column => row[column])
    const rendered = `(${values.map(sqlValue).join(', ')})`
    const size = utf8Bytes(rendered)
    if (size + overhead > MAX_INSERT_BYTES || rendered.includes('\0')) {
      flush()
      statements.push(...stagedInsert(prefix, values))
      continue
    }
    if (
      bytes + separator.length + size > MAX_INSERT_BYTES ||
      rows.length >= MAX_INSERT_ROWS
    )
      flush()
    bytes += size + (rows.length ? separator.length : 0)
    rows.push(rendered)
  }
  flush()
  return statements
}

/** The single-row table that names the database's sync history (0016). */
const SYNC_EPOCH_TABLE = 'sync_meta'

/**
 * Restoring is a new feed history: seqs restart below cursors that live
 * clients already hold. The epoch is regenerated by the import itself, so no
 * runbook step can forget it, and two imports of one dump differ.
 */
const ROTATE_SYNC_EPOCH = `UPDATE ${quoteIdent(SYNC_EPOCH_TABLE)} SET epoch = lower(hex(randomblob(16)));`

export interface RenderDumpInput {
  readonly schema: ReadonlyArray<SchemaStatement>
  readonly tables: ReadonlyArray<DumpTable>
}

/** Render schema + rows as the importable SQL script. Pure, so it is easy to test. */
export const renderSqlDump = (input: RenderDumpInput): string => {
  const lines: Array<string> = [
    '-- Tali D1 backup (generated by the nightly Worker job)',
    '-- Restore into an empty database; the script includes schema and data.',
    'PRAGMA defer_foreign_keys = true;',
  ]

  for (const statement of input.schema) {
    if (statement.type !== 'trigger') lines.push(terminate(statement.sql))
  }
  for (const table of orderedTables(input.tables, input.schema)) {
    lines.push(...insertStatements(table))
  }
  // A withdrawal can precede its funding deposit in a perfectly valid dump.
  // Check final balances before enabling runtime guards or derived-state writes.
  if (input.tables.some(table => table.name === 'savings_entries')) {
    lines.push(
      'CREATE TABLE "__tali_restore_check" (balance INTEGER CHECK(balance >= 0));',
      `INSERT INTO "__tali_restore_check" SELECT SUM(CASE kind WHEN 'deposit' THEN amount ELSE -amount END) FROM savings_entries WHERE deleted_at IS NULL GROUP BY household_id, pot_id;`,
      'DROP TABLE "__tali_restore_check";',
    )
  }
  for (const statement of input.schema) {
    if (statement.type === 'trigger') lines.push(terminate(statement.sql))
  }
  if (input.tables.some(table => table.name === SYNC_EPOCH_TABLE)) {
    lines.push(ROTATE_SYNC_EPOCH)
  }
  return `${lines.join('\n')}\n`
}

const isInternalTable = (name: string): boolean =>
  name.startsWith('sqlite_') || name.startsWith('_cf_')

/**
 * FTS5 keeps its content in shadow tables (`<name>_data`, `_idx`, …). They are
 * recreated by `CREATE VIRTUAL TABLE`, so dumping them would make the restore
 * fail with "table already exists".
 */
const shadowTablesOf = (
  schema: ReadonlyArray<SchemaStatement>,
): ReadonlySet<string> => {
  const virtual = schema.filter(
    statement =>
      statement.type === 'table' &&
      /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(statement.sql),
  )
  const shadow = new Set<string>()
  for (const table of virtual) {
    for (const statement of schema) {
      if (statement.name.startsWith(`${table.name}_`))
        shadow.add(statement.name)
    }
  }
  return shadow
}

const DUMPABLE_TYPES: ReadonlySet<string> = new Set([
  'table',
  'index',
  'trigger',
  'view',
])

/** Read the whole database as a dump script. */
export const dumpDatabase: Effect.Effect<
  DatabaseDump,
  unknown,
  D1Client.D1Client
> = Effect.gen(function* () {
  const sql = yield* D1Client.D1Client

  const schema = yield* sql<SchemaStatement>`
      SELECT type, name, sql FROM sqlite_schema
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
      ORDER BY rowid ASC
    `

  const shadow = shadowTablesOf(schema)
  const kept = schema.filter(
    statement =>
      DUMPABLE_TYPES.has(statement.type) &&
      !isInternalTable(statement.name) &&
      !shadow.has(statement.name),
  )

  // Every table in one batch: one transaction, so one consistent snapshot.
  // The rows are held in memory exactly as before (all tables at once).
  const names = kept
    .filter(statement => statement.type === 'table')
    .map(statement => statement.name)
  // Rebuild the derived index from this exact snapshot, including any
  // committed edits whose index was stale. Trashed rows still need their
  // index for restore, and the live search joins back to notes.
  const sourceNames = names.filter(name => name !== 'notes_fts')
  const results =
    sourceNames.length === 0
      ? []
      : yield* sql.batch(
          sourceNames.map(
            name =>
              sql<Record<string, unknown>>`SELECT * FROM ${sql.literal(name)}`,
          ),
        )
  const tables: Array<DumpTable> = sourceNames.map((name, index) => ({
    name,
    rows: (results[index] ?? []) as ReadonlyArray<Record<string, unknown>>,
  }))

  if (names.includes('notes_fts')) {
    const notes = tables.find(table => table.name === 'notes')
    tables.push({
      name: 'notes_fts',
      rows: (notes?.rows ?? []).map(row => ({
        note_id: row.id,
        search_title: normalizePersian(String(row.title ?? '')),
        search_body: normalizePersian(String(row.plain_text ?? '')),
      })),
    })
  }
  // No byte count here: encoding the script just to measure it was a second
  // full-size copy while every row was still held. The backup encodes it once.
  return {
    sql: renderSqlDump({ schema: kept, tables }),
    tables: tables.map(table => ({
      name: table.name,
      rows: table.rows.length,
    })),
  }
})
