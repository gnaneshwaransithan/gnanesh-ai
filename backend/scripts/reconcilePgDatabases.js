/**
 * Safe, non-destructive PostgreSQL parity & additive reconciliation tool (Render PG -> Neon PG).
 *
 * Guarantees:
 * - Source (Render) is ALWAYS read inside `BEGIN READ ONLY`.
 * - Dry-run is the DEFAULT; zero writes occur unless `--execute` is explicitly supplied.
 * - NEVER deletes, truncates, drops, or updates existing rows in either database.
 * - NEVER disables triggers (preserves Main Admin protection triggers).
 * - NEVER prints database URLs, passwords, emails, message content, or secrets.
 * - Uses `ON CONFLICT DO NOTHING` in strict FK/dependency order for source-only rows.
 *
 * Usage (run in your own terminal with env vars set locally):
 *   RENDER_DATABASE_URL="..." NEON_DATABASE_URL="..." node backend/scripts/reconcilePgDatabases.js
 *   RENDER_DATABASE_URL="..." NEON_DATABASE_URL="..." node backend/scripts/reconcilePgDatabases.js --execute
 */

import pg from 'pg';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDatabaseTargetCategory, resolvePgSslConfig } from '../database/db.js';

const { Pool } = pg;

export const TOPOLOGICAL_TABLES = [
  'users',
  'settings',
  'user_settings',
  'guest_sessions',
  'conversations',
  'messages',
  'projects',
  'documents',
  'generated_documents',
  'generated_images',
  'tracked_products',
  'product_price_history',
  'reminders',
  'push_subscriptions',
  'shortlist_jobs',
  'shortlist_candidates',
  'shortlist_google_connections',
  'shortlist_sync_runs',
  'shortlist_webhook_replays',
  'audit_logs',
  'revoked_jwt_tokens',
];

const AUDIT_ONLY_TABLES = new Set(['schema_migrations', 'file_blobs']);

function quoteIdent(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(String(name || ''))) {
    throw new Error(`Unsafe SQL identifier rejected: ${String(name)}`);
  }
  return `"${name}"`;
}

export function normalizeCellValue(val) {
  if (val === null || val === undefined) return 'NULL';
  if (Buffer.isBuffer(val)) return `BYTEA:${val.toString('hex')}`;
  if (val instanceof Date) return `DATE:${val.toISOString()}`;
  if (typeof val === 'object') return `JSON:${JSON.stringify(val)}`;
  return `${typeof val}:${String(val)}`;
}

export function buildPkKey(row, pkCols) {
  return pkCols.map((col) => normalizeCellValue(row[col])).join('|::|');
}

export function diffRowColumns(sourceRow, targetRow, commonCols) {
  const differing = [];
  for (const col of commonCols) {
    if (normalizeCellValue(sourceRow[col]) !== normalizeCellValue(targetRow[col])) {
      differing.push(col);
    }
  }
  return differing;
}

async function inspectSchema(client) {
  const tablesRes = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  const tables = tablesRes.rows.map((r) => r.table_name);

  const colsRes = await client.query(`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `);
  const columnsByTable = new Map();
  for (const row of colsRes.rows) {
    if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, []);
    columnsByTable.get(row.table_name).push({
      name: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable === 'YES',
    });
  }

  const pkRes = await client.query(`
    SELECT tc.table_name, kcu.column_name, kcu.ordinal_position
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
     AND tc.table_schema = kcu.table_schema
    WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY'
    ORDER BY tc.table_name, kcu.ordinal_position
  `);
  const pkByTable = new Map();
  for (const row of pkRes.rows) {
    if (!pkByTable.has(row.table_name)) pkByTable.set(row.table_name, []);
    pkByTable.get(row.table_name).push(row.column_name);
  }

  const trgRes = await client.query(`
    SELECT event_object_table, trigger_name, action_timing, event_manipulation
    FROM information_schema.triggers
    WHERE trigger_schema = 'public'
    ORDER BY event_object_table, trigger_name, event_manipulation
  `);
  const triggers = trgRes.rows.map(
    (r) => `${r.event_object_table}:${r.trigger_name}:${r.action_timing}:${r.event_manipulation}`
  );

  const idxRes = await client.query(`
    SELECT tablename, indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
    ORDER BY tablename, indexname
  `);
  const uniqueIndexes = idxRes.rows
    .filter((r) => r.indexdef.toUpperCase().includes('UNIQUE'))
    .map((r) => `${r.tablename}:${r.indexname}`);

  const fkRes = await client.query(`
    SELECT tc.table_name, kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_column
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'
    ORDER BY tc.table_name, kcu.column_name
  `);
  const foreignKeys = fkRes.rows.map(
    (r) => `${r.table_name}.${r.column_name}->${r.ref_table}.${r.ref_column}`
  );

  const seqRes = await client.query(`
    SELECT sequence_name
    FROM information_schema.sequences
    WHERE sequence_schema = 'public'
    ORDER BY sequence_name
  `);
  const sequences = seqRes.rows.map((r) => r.sequence_name);

  let migrations = [];
  if (tables.includes('schema_migrations')) {
    const migRes = await client.query(
      'SELECT version, applied_at FROM schema_migrations ORDER BY version'
    );
    migrations = migRes.rows.map((r) => r.version);
  }

  return {
    tables,
    columnsByTable,
    pkByTable,
    triggers,
    uniqueIndexes,
    foreignKeys,
    sequences,
    migrations,
  };
}

function getLatestTimestamp(rows, cols) {
  const tsCol = cols.includes('updated_at')
    ? 'updated_at'
    : cols.includes('created_at')
      ? 'created_at'
      : cols.includes('applied_at')
        ? 'applied_at'
        : null;
  if (!tsCol || rows.length === 0) return null;
  let latest = null;
  for (const r of rows) {
    const v = r[tsCol];
    if (!v) continue;
    const str = v instanceof Date ? v.toISOString() : String(v);
    if (!latest || str > latest) latest = str;
  }
  return latest ? { column: tsCol, value: latest } : null;
}

function detectPotentialUniqueConflicts(table, sourceOnlyRows, targetRows) {
  const conflicts = [];
  if (table === 'users') {
    const targetEmails = new Set(targetRows.map((r) => String(r.email || '').toLowerCase()).filter(Boolean));
    const targetSubs = new Set(targetRows.map((r) => r.google_sub).filter(Boolean));
    for (const row of sourceOnlyRows) {
      if (row.email && targetEmails.has(String(row.email).toLowerCase())) {
        conflicts.push({ id: row.id, reason: 'unique_lower_email_collision' });
      } else if (row.google_sub && targetSubs.has(row.google_sub)) {
        conflicts.push({ id: row.id, reason: 'unique_google_sub_collision' });
      }
    }
  } else if (table === 'conversations') {
    const guestUserIdsInTarget = new Set(
      targetRows
        .filter((r) => String(r.user_id || '').startsWith('guest:'))
        .map((r) => r.user_id)
    );
    for (const row of sourceOnlyRows) {
      if (String(row.user_id || '').startsWith('guest:') && guestUserIdsInTarget.has(row.user_id)) {
        conflicts.push({ id: row.id, reason: 'idx_conversations_single_guest_collision' });
      }
    }
  } else if (table === 'tracked_products') {
    const keys = new Set(targetRows.map((r) => `${r.user_id}::${r.product_key}`));
    for (const row of sourceOnlyRows) {
      if (keys.has(`${row.user_id}::${row.product_key}`)) {
        conflicts.push({ id: row.id, reason: 'uq_tracked_products_user_key_collision' });
      }
    }
  } else if (table === 'shortlist_google_connections') {
    const sheets = new Set(targetRows.map((r) => r.spreadsheet_id).filter(Boolean));
    for (const row of sourceOnlyRows) {
      if (row.spreadsheet_id && sheets.has(row.spreadsheet_id)) {
        conflicts.push({ id: row.id, reason: 'uq_shortlist_gconn_spreadsheet_collision' });
      }
    }
  } else if (table === 'shortlist_jobs') {
    const slugs = new Set(targetRows.map((r) => r.apply_slug).filter(Boolean));
    for (const row of sourceOnlyRows) {
      if (row.apply_slug && slugs.has(row.apply_slug)) {
        conflicts.push({ id: row.id, reason: 'uq_shortlist_jobs_apply_slug_collision' });
      }
    }
  } else if (table === 'shortlist_candidates') {
    const keys = new Set(
      targetRows
        .filter((r) => r.source && r.source_row_key)
        .map((r) => `${r.source}::${r.source_row_key}`)
    );
    for (const row of sourceOnlyRows) {
      if (row.source && row.source_row_key && keys.has(`${row.source}::${row.source_row_key}`)) {
        conflicts.push({ id: row.id, reason: 'uq_shortlist_cand_source_row_collision' });
      }
    }
  } else if (table === 'push_subscriptions') {
    const keys = new Set(targetRows.map((r) => `${r.user_id}::${r.endpoint}`));
    for (const row of sourceOnlyRows) {
      if (keys.has(`${row.user_id}::${row.endpoint}`)) {
        conflicts.push({ id: row.id, reason: 'idx_push_sub_user_endpoint_collision' });
      }
    }
  }
  return conflicts;
}

/**
 * Pure reconciliation planner for a single table (safe to unit-test without PG).
 */
export function planTableReconciliation({
  table,
  pkCols,
  commonCols,
  sourceRows,
  targetRows,
}) {
  const targetByPk = new Map();
  for (const row of targetRows) {
    targetByPk.set(buildPkKey(row, pkCols), row);
  }

  let identical = 0;
  const sourceOnly = [];
  const conflicts = [];
  const seenSourcePks = new Set();

  for (const sRow of sourceRows) {
    const key = buildPkKey(sRow, pkCols);
    seenSourcePks.add(key);
    if (!targetByPk.has(key)) {
      sourceOnly.push(sRow);
      continue;
    }
    const differingCols = diffRowColumns(sRow, targetByPk.get(key), commonCols);
    if (differingCols.length === 0) {
      identical += 1;
    } else {
      conflicts.push({
        pk: pkCols.reduce((acc, col) => ({ ...acc, [col]: sRow[col] }), {}),
        differingCols,
      });
    }
  }

  const targetOnly = targetRows.filter((tRow) => !seenSourcePks.has(buildPkKey(tRow, pkCols)));
  const uniqueCollisions = detectPotentialUniqueConflicts(table, sourceOnly, targetRows);
  const blockedIds = new Set(uniqueCollisions.map((c) => c.id));
  const insertable = sourceOnly.filter((r) => !blockedIds.has(r.id));

  return {
    table,
    sourceCount: sourceRows.length,
    targetCount: targetRows.length,
    identical,
    sourceOnlyCount: sourceOnly.length,
    insertableCount: insertable.length,
    targetOnlyCount: targetOnly.length,
    conflictCount: conflicts.length,
    uniqueCollisionCount: uniqueCollisions.length,
    sourceLatest: getLatestTimestamp(sourceRows, commonCols),
    targetLatest: getLatestTimestamp(targetRows, commonCols),
    insertable,
    sourceOnly,
    targetOnly,
    conflicts,
    uniqueCollisions,
  };
}

export async function runPgReconciliation({
  sourceClient,
  targetClient,
  execute = false,
}) {
  if (!sourceClient || !targetClient) {
    throw new Error('Both sourceClient and targetClient are required.');
  }

  const report = {
    mode: execute ? 'execute' : 'dry-run',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    schemaComparison: {},
    tables: [],
    summary: {
      commonTables: 0,
      sourceOnlyTables: [],
      targetOnlyTables: [],
      totalSourceOnlyRows: 0,
      totalInsertableRows: 0,
      totalTargetOnlyRows: 0,
      totalConflicts: 0,
      totalUniqueCollisions: 0,
      totalInsertedRows: 0,
      totalSkippedRows: 0,
    },
  };

  // Strict read-only snapshot on source (Render PG)
  await sourceClient.query('BEGIN READ ONLY');
  let srcSchema;
  let dstSchema;
  const sourceData = new Map();
  const targetData = new Map();

  try {
    srcSchema = await inspectSchema(sourceClient);
    dstSchema = await inspectSchema(targetClient);

    const srcSet = new Set(srcSchema.tables);
    const dstSet = new Set(dstSchema.tables);
    const commonTables = srcSchema.tables.filter((t) => dstSet.has(t));
    const sourceOnlyTables = srcSchema.tables.filter((t) => !dstSet.has(t));
    const targetOnlyTables = dstSchema.tables.filter((t) => !srcSet.has(t));

    report.summary.commonTables = commonTables.length;
    report.summary.sourceOnlyTables = sourceOnlyTables;
    report.summary.targetOnlyTables = targetOnlyTables;

    const srcMigSet = new Set(srcSchema.migrations);
    const dstMigSet = new Set(dstSchema.migrations);
    const srcTrgSet = new Set(srcSchema.triggers);
    const dstTrgSet = new Set(dstSchema.triggers);
    const srcFkSet = new Set(srcSchema.foreignKeys);
    const dstFkSet = new Set(dstSchema.foreignKeys);
    const srcIdxSet = new Set(srcSchema.uniqueIndexes);
    const dstIdxSet = new Set(dstSchema.uniqueIndexes);

    report.schemaComparison = {
      sourceMigrationsCount: srcSchema.migrations.length,
      targetMigrationsCount: dstSchema.migrations.length,
      migrationsOnlyInSource: srcSchema.migrations.filter((m) => !dstMigSet.has(m)),
      migrationsOnlyInTarget: dstSchema.migrations.filter((m) => !srcMigSet.has(m)),
      triggersOnlyInSource: srcSchema.triggers.filter((t) => !dstTrgSet.has(t)),
      triggersOnlyInTarget: dstSchema.triggers.filter((t) => !srcTrgSet.has(t)),
      foreignKeysOnlyInSource: srcSchema.foreignKeys.filter((f) => !dstFkSet.has(f)),
      foreignKeysOnlyInTarget: dstSchema.foreignKeys.filter((f) => !srcFkSet.has(f)),
      uniqueIndexesOnlyInSource: srcSchema.uniqueIndexes.filter((i) => !dstIdxSet.has(i)),
      uniqueIndexesOnlyInTarget: dstSchema.uniqueIndexes.filter((i) => !srcIdxSet.has(i)),
      sourceSequences: srcSchema.sequences,
      targetSequences: dstSchema.sequences,
    };

    const orderedTables = [
      ...TOPOLOGICAL_TABLES.filter((t) => commonTables.includes(t)),
      ...commonTables.filter((t) => !TOPOLOGICAL_TABLES.includes(t) && !AUDIT_ONLY_TABLES.has(t)),
    ];

    // Load snapshots
    for (const table of orderedTables) {
      const srcCols = (srcSchema.columnsByTable.get(table) || []).map((c) => c.name);
      const dstCols = new Set((dstSchema.columnsByTable.get(table) || []).map((c) => c.name));
      const commonCols = srcCols.filter((c) => dstCols.has(c));
      const colList = commonCols.map(quoteIdent).join(', ');

      const sRes = await sourceClient.query(`SELECT ${colList} FROM ${quoteIdent(table)}`);
      const tRes = await targetClient.query(`SELECT ${colList} FROM ${quoteIdent(table)}`);
      sourceData.set(table, { commonCols, rows: sRes.rows });
      targetData.set(table, { commonCols, rows: tRes.rows });
    }

    // Record audit-only target table counts (e.g. file_blobs)
    for (const extraTbl of targetOnlyTables) {
      const cntRes = await targetClient.query(
        `SELECT COUNT(*)::int AS cnt FROM ${quoteIdent(extraTbl)}`
      );
      report.tables.push({
        table: extraTbl,
        auditOnly: true,
        location: 'target_only',
        targetCount: cntRes.rows[0]?.cnt ?? 0,
      });
    }

    await sourceClient.query('ROLLBACK');

    // Plan reconciliation per table + track valid conversation IDs for FK safety
    const availableConversationIds = new Set(
      (targetData.get('conversations')?.rows || []).map((r) => r.id)
    );

    for (const table of orderedTables) {
      const pkCols = srcSchema.pkByTable.get(table) || dstSchema.pkByTable.get(table) || [];
      if (pkCols.length === 0) {
        report.tables.push({ table, skipped: true, reason: 'no_primary_key' });
        continue;
      }

      const { commonCols, rows: sourceRows } = sourceData.get(table);
      const { rows: targetRows } = targetData.get(table);
      const plan = planTableReconciliation({ table, pkCols, commonCols, sourceRows, targetRows });

      // Check FK dependency for messages -> conversations
      const fkBlocked = [];
      let readyToInsert = plan.insertable;
      if (table === 'messages') {
        readyToInsert = [];
        for (const msg of plan.insertable) {
          if (availableConversationIds.has(msg.conversation_id)) {
            readyToInsert.push(msg);
          } else {
            fkBlocked.push({
              id: msg.id,
              conversation_id: msg.conversation_id,
              reason: 'missing_parent_conversation_in_target',
            });
          }
        }
      }

      if (table === 'conversations') {
        for (const conv of plan.insertable) {
          availableConversationIds.add(conv.id);
        }
      }

      let inserted = 0;
      let skippedOnConflict = 0;
      const insertErrors = [];

      if (execute && readyToInsert.length > 0) {
        const colSql = commonCols.map(quoteIdent).join(', ');
        const paramSql = commonCols.map((_, idx) => `$${idx + 1}`).join(', ');
        const insertSql = `INSERT INTO ${quoteIdent(table)} (${colSql}) VALUES (${paramSql}) ON CONFLICT DO NOTHING`;

        await targetClient.query('BEGIN');
        try {
          for (let i = 0; i < readyToInsert.length; i += 1) {
            const row = readyToInsert[i];
            const values = commonCols.map((c) => row[c]);
            const spName = `sp_${i}`;
            await targetClient.query(`SAVEPOINT ${spName}`);
            try {
              const res = await targetClient.query(insertSql, values);
              await targetClient.query(`RELEASE SAVEPOINT ${spName}`);
              if ((res.rowCount || 0) > 0) {
                inserted += 1;
              } else {
                skippedOnConflict += 1;
              }
            } catch (rowErr) {
              await targetClient.query(`ROLLBACK TO SAVEPOINT ${spName}`);
              insertErrors.push({ code: rowErr?.code || 'INSERT_ERROR', message: rowErr?.message || 'error' });
            }
          }
          await targetClient.query('COMMIT');
        } catch (txErr) {
          await targetClient.query('ROLLBACK').catch(() => {});
          throw txErr;
        }
      }

      let postTargetCount = plan.targetCount;
      if (execute && inserted > 0) {
        const verifyRes = await targetClient.query(
          `SELECT COUNT(*)::int AS cnt FROM ${quoteIdent(table)}`
        );
        postTargetCount = verifyRes.rows[0]?.cnt ?? plan.targetCount + inserted;
      }

      report.summary.totalSourceOnlyRows += plan.sourceOnlyCount;
      report.summary.totalInsertableRows += readyToInsert.length;
      report.summary.totalTargetOnlyRows += plan.targetOnlyCount;
      report.summary.totalConflicts += plan.conflictCount;
      report.summary.totalUniqueCollisions += plan.uniqueCollisionCount;
      report.summary.totalInsertedRows += inserted;
      report.summary.totalSkippedRows += skippedOnConflict;

      report.tables.push({
        table,
        sourceCount: plan.sourceCount,
        targetCountBefore: plan.targetCount,
        targetCountAfter: postTargetCount,
        identical: plan.identical,
        sourceOnlyCount: plan.sourceOnlyCount,
        readyToInsertCount: readyToInsert.length,
        targetOnlyCount: plan.targetOnlyCount,
        conflictCount: plan.conflictCount,
        uniqueCollisionCount: plan.uniqueCollisionCount,
        fkBlockedCount: fkBlocked.length,
        inserted,
        skippedOnConflict,
        insertErrorCount: insertErrors.length,
        sourceLatest: plan.sourceLatest,
        targetLatest: plan.targetLatest,
        // Metadata only — never leak emails, messages, passwords, or secrets
        conflictSummary: plan.conflicts.slice(0, 20),
        uniqueCollisions: plan.uniqueCollisions.slice(0, 20),
        fkBlocked: fkBlocked.slice(0, 20),
        insertErrors: insertErrors.slice(0, 10),
      });
    }
  } finally {
    await sourceClient.query('ROLLBACK').catch(() => {});
  }

  report.finishedAt = new Date().toISOString();
  return report;
}

function parseCliArgs(argv) {
  return {
    execute: argv.includes('--execute'),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { execute } = parseCliArgs(process.argv.slice(2));
  const sourceUrl = process.env.RENDER_DATABASE_URL || '';
  const targetUrl = process.env.NEON_DATABASE_URL || '';

  if (!sourceUrl || !targetUrl) {
    console.error('Missing RENDER_DATABASE_URL or NEON_DATABASE_URL environment variable.');
    process.exit(1);
  }
  const sourceTarget = getDatabaseTargetCategory(sourceUrl);
  const targetTarget = getDatabaseTargetCategory(targetUrl);
  if (targetTarget === 'neon-pooled') {
    console.error('Refusing to use Neon pooled (-pooler) endpoint. Supply Neon direct URL.');
    process.exit(1);
  }

  const sourcePool = new Pool({
    connectionString: sourceUrl,
    ssl: resolvePgSslConfig(sourceUrl, process.env),
    max: 2,
  });
  const targetPool = new Pool({
    connectionString: targetUrl,
    ssl: resolvePgSslConfig(targetUrl, process.env),
    max: 2,
  });

  let sourceClient;
  let targetClient;
  try {
    sourceClient = await sourcePool.connect();
    targetClient = await targetPool.connect();
    const report = await runPgReconciliation({ sourceClient, targetClient, execute });
    console.log(
      JSON.stringify(
        {
          sourceCategory: sourceTarget,
          targetCategory: targetTarget,
          ...report,
        },
        null,
        2
      )
    );
  } catch (err) {
    console.error('[reconcilePgDatabases] Fatal:', err?.code || 'ERROR', err?.message || '');
    process.exitCode = 1;
  } finally {
    sourceClient?.release();
    targetClient?.release();
    await sourcePool.end().catch(() => {});
    await targetPool.end().catch(() => {});
  }
}
