import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import type { BucketName } from '~/buckets'
import type { IndexerEnv } from '~/env'
import type { ScanJob } from '~/jobs'
import {
  getAncestorPrefixes,
  getName,
  getParentPrefix,
  getPrefixUpperBound,
  sortPrefixesDeepestFirst,
} from '../../../shared/prefix'
import {
  deleteEmptyFolder,
  ensureFolder,
  markFoldersDirty,
  recomputeFolders,
  setFolderMarker,
} from '../../../workers/indexer/folders'
import { finalizeFullScan } from '../../../workers/indexer/full-scan'
import { handleR2Event } from '../../../workers/indexer/r2-events'

const createTestEnv = (db: D1Database = env.R2_INDEX_DB) => {
  const sent: ScanJob[] = []
  return {
    sent,
    env: {
      R2_INDEX_DB: db,
      R2_INDEX_SCAN_QUEUE: {
        send: async (body: ScanJob) => {
          sent.push(body)
          return {
            metadata: {
              metrics: {
                backlogCount: 0,
                backlogBytes: 0,
                oldestMessageTimestamp: new Date(0),
              },
            },
          }
        },
        sendBatch: async () => ({
          metadata: {
            metrics: {
              backlogCount: 0,
              backlogBytes: 0,
              oldestMessageTimestamp: new Date(0),
            },
          },
        }),
        metrics: async () => ({
          backlogCount: 0,
          backlogBytes: 0,
          oldestMessageTimestamp: new Date(0),
        }),
      } as Queue<ScanJob>,
      BUCKET_POI_DB: env.BUCKET_POI_DB,
      BUCKET_POI_NIGHTLIES: env.BUCKET_POI_NIGHTLIES,
    } satisfies IndexerEnv,
  }
}

interface FolderSnapshot {
  prefix: string
  size: number
  total_file_count: number
  created_at: number | null
  modified_at: number | null
}

const getFolderSnapshots = async (db: D1Database, bucket: BucketName) => {
  const rows = await db
    .prepare(
      `
SELECT prefix, size, total_file_count, created_at, modified_at
FROM folders
WHERE bucket = ?
ORDER BY prefix
`,
    )
    .bind(bucket)
    .all<FolderSnapshot>()
  return rows.results
}

const seedObjectRow = async (
  db: D1Database,
  bucket: BucketName,
  key: string,
  size: number,
  uploadedAt: number,
  generation = 1,
) => {
  for (const prefix of getAncestorPrefixes(key)) {
    await ensureFolder(db, bucket, prefix, uploadedAt)
  }
  await db
    .prepare(
      `
INSERT INTO objects (
  bucket, key, parent_prefix, name, size, uploaded_at, etag, seen_generation, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(bucket, key) DO UPDATE SET
  parent_prefix = excluded.parent_prefix,
  name = excluded.name,
  size = excluded.size,
  uploaded_at = excluded.uploaded_at,
  etag = excluded.etag,
  seen_generation = excluded.seen_generation,
  updated_at = excluded.updated_at
`,
    )
    .bind(
      bucket,
      key,
      getParentPrefix(key),
      getName(key),
      size,
      uploadedAt,
      `etag-${key}-${uploadedAt}`,
      generation,
      uploadedAt,
    )
    .run()
}

const computeDescendantScanBaseline = async (
  db: D1Database,
  bucket: BucketName,
  prefixes: string[],
) => {
  const now = Date.now()
  for (const prefix of new Set(prefixes)) {
    const upperBound = getPrefixUpperBound(prefix)
    const aggregate =
      prefix === '' || upperBound === null
        ? await db
            .prepare(
              `
SELECT COALESCE(SUM(size), 0) AS size,
       COUNT(*) AS total_file_count,
       MIN(uploaded_at) AS created_at,
       MAX(uploaded_at) AS modified_at
FROM objects
WHERE bucket = ?
`,
            )
            .bind(bucket)
            .first<{
              size: number
              total_file_count: number
              created_at: number | null
              modified_at: number | null
            }>()
        : await db
            .prepare(
              `
SELECT COALESCE(SUM(size), 0) AS size,
       COUNT(*) AS total_file_count,
       MIN(uploaded_at) AS created_at,
       MAX(uploaded_at) AS modified_at
FROM objects
WHERE bucket = ? AND key >= ? AND key < ?
`,
            )
            .bind(bucket, prefix, upperBound)
            .first<{
              size: number
              total_file_count: number
              created_at: number | null
              modified_at: number | null
            }>()

    await db
      .prepare(
        `
UPDATE folders
SET
  size = ?,
  total_file_count = ?,
  created_at = ?,
  modified_at = ?,
  needs_recompute = 0,
  updated_at = ?
WHERE bucket = ? AND prefix = ?
`,
      )
      .bind(
        aggregate?.size ?? 0,
        aggregate?.total_file_count ?? 0,
        aggregate?.created_at ?? null,
        aggregate?.modified_at ?? null,
        now,
        bucket,
        prefix,
      )
      .run()

    await deleteEmptyFolder(db, bucket, prefix)
  }
}

const createCountingDb = (db: D1Database) => {
  let rowsRead = 0

  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === 'bind') {
          return (...values: unknown[]) => wrapStatement(target.bind(...values))
        }
        if (prop === 'first') {
          return async <T = unknown>(colName?: string): Promise<T | null> => {
            const result = await target.all<Record<string, unknown>>()
            rowsRead += result.meta?.rows_read ?? 0
            const row = result.results[0]
            if (!row) {
              return null
            }
            return (colName !== undefined ? row[colName] : row) as T
          }
        }
        if (prop === 'all') {
          return async <T = unknown>() => {
            const result = await target.all<T>()
            rowsRead += result.meta?.rows_read ?? 0
            return result
          }
        }
        if (prop === 'run') {
          return async <T = unknown>() => {
            const result = await target.run<T>()
            rowsRead += result.meta?.rows_read ?? 0
            return result
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

  const countingDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (query: string) => wrapStatement(target.prepare(query))
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  return {
    db: countingDb,
    getRowsRead: () => rowsRead,
    reset: () => {
      rowsRead = 0
    },
  }
}

describe('bottom-up folder recomputation', () => {
  it('skips updating a parent folder when a direct child still has needs_recompute = 1', async () => {
    const db = env.R2_INDEX_DB
    const testEnv = createTestEnv(db)

    await seedObjectRow(db, 'poi-db', 'a/b/file.txt', 250, 10_000)

    // Set stale totals on child 'a/b/' and mark both 'a/' and 'a/b/' dirty.
    await db
      .prepare(
        `
UPDATE folders
SET size = 999, total_file_count = 9, created_at = 1, modified_at = 2, needs_recompute = 1
WHERE bucket = ? AND prefix = ?
`,
      )
      .bind('poi-db', 'a/b/')
      .run()
    await db
      .prepare(
        `
UPDATE folders
SET size = 111, total_file_count = 1, created_at = 5, modified_at = 6, needs_recompute = 1
WHERE bucket = ? AND prefix = ?
`,
      )
      .bind('poi-db', 'a/')
      .run()

    // Recomputing only parent 'a/' must leave 'a/' dirty and untouched.
    await recomputeFolders(testEnv.env, 'poi-db', ['a/'])

    const parentBeforeChild = await db
      .prepare(
        `
SELECT size, total_file_count, created_at, modified_at, needs_recompute
FROM folders
WHERE bucket = ? AND prefix = ?
`,
      )
      .bind('poi-db', 'a/')
      .first<{
        size: number
        total_file_count: number
        created_at: number | null
        modified_at: number | null
        needs_recompute: number
      }>()

    expect(parentBeforeChild).toEqual({
      size: 111,
      total_file_count: 1,
      created_at: 5,
      modified_at: 6,
      needs_recompute: 1,
    })

    // Once child 'a/b/' finishes, recomputing 'a/' writes exact rolled-up totals.
    await recomputeFolders(testEnv.env, 'poi-db', ['a/b/'])
    await recomputeFolders(testEnv.env, 'poi-db', ['a/'])

    const parentAfterChild = await db
      .prepare(
        `
SELECT size, total_file_count, created_at, modified_at, needs_recompute
FROM folders
WHERE bucket = ? AND prefix = ?
`,
      )
      .bind('poi-db', 'a/')
      .first<{
        size: number
        total_file_count: number
        created_at: number | null
        modified_at: number | null
        needs_recompute: number
      }>()

    expect(parentAfterChild).toEqual({
      size: 250,
      total_file_count: 1,
      created_at: 10_000,
      modified_at: 10_000,
      needs_recompute: 0,
    })
  })

  it('finalizes full scans deepest-first across more than 250 dirty folders without stale parent values', async () => {
    const db = env.R2_INDEX_DB
    const now = Date.now()
    const generation = 777

    await db.batch([
      db
        .prepare(
          `
INSERT INTO index_buckets (bucket, status, generation, last_scan_started_at, updated_at)
VALUES (?, 'scanning', ?, ?, ?)
ON CONFLICT(bucket) DO UPDATE SET status = 'scanning', generation = excluded.generation, updated_at = excluded.updated_at
`,
        )
        .bind('poi-db', generation, now, now),
      db
        .prepare(
          `
INSERT INTO index_runs (id, bucket, kind, generation, status, lease_expires_at, started_at, updated_at)
VALUES (?, ?, 'full-scan', ?, 'running', ?, ?, ?)
`,
        )
        .bind('run-deep', 'poi-db', generation, now + 60_000, now, now),
    ])

    // Seed 265 leaf folders across 5 levels under 5 top-level branches -> >280 total folders.
    const statements: D1PreparedStatement[] = []
    const folderRows = new Map<string, { parentPrefix: string | null; name: string }>()
    folderRows.set('', { parentPrefix: null, name: '' })

    let objectCount = 0
    let totalSize = 0
    for (let branch = 0; branch < 5; branch += 1) {
      for (let leaf = 0; leaf < 53; leaf += 1) {
        const key = `b${branch}/l2/l3/l4/leaf${String(leaf).padStart(2, '0')}/item.bin`
        const size = 100 + branch * 10 + leaf
        const uploadedAt = 1_000_000 + branch * 1000 + leaf
        objectCount += 1
        totalSize += size

        for (const ancestor of getAncestorPrefixes(key)) {
          if (!folderRows.has(ancestor)) {
            const normalized = ancestor.slice(0, -1)
            folderRows.set(ancestor, {
              parentPrefix: getParentPrefix(normalized),
              name: getName(normalized),
            })
          }
        }

        statements.push(
          db
            .prepare(
              `
INSERT INTO objects (
  bucket, key, parent_prefix, name, size, uploaded_at, etag, seen_generation, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`,
            )
            .bind(
              'poi-db',
              key,
              getParentPrefix(key),
              getName(key),
              size,
              uploadedAt,
              `etag-${branch}-${leaf}`,
              generation,
              now,
            ),
        )
      }
    }

    for (const [prefix, parts] of folderRows) {
      statements.push(
        db
          .prepare(
            `
INSERT INTO folders (
  bucket, prefix, parent_prefix, name, explicit_marker, marker_seen_generation,
  size, total_file_count, created_at, modified_at, needs_recompute, updated_at
) VALUES (?, ?, ?, ?, 0, 0, 0, 0, NULL, NULL, 1, ?)
`,
          )
          .bind('poi-db', prefix, parts.parentPrefix, parts.name, now),
      )
    }

    // Batch insert in chunks to stay comfortably under SQLite limits.
    for (let i = 0; i < statements.length; i += 50) {
      await db.batch(statements.slice(i, i + 50))
    }

    expect(folderRows.size).toBeGreaterThan(250)

    const testEnv = createTestEnv(db)
    const queue: ScanJob[] = [
      { kind: 'finalize-full-scan', bucket: 'poi-db', generation },
    ]
    let finalizePasses = 0

    while (queue.length > 0) {
      const job = queue.shift()!
      if (job.kind === 'finalize-full-scan') {
        finalizePasses += 1
        testEnv.sent.length = 0
        await finalizeFullScan(testEnv.env, job)
        // First batch of recompute jobs must be sorted deepest-first.
        const recomputePrefixes = testEnv.sent
          .filter((item) => item.kind === 'recompute-folders')
          .flatMap((item) => item.prefixes)
        expect(recomputePrefixes).toEqual(sortPrefixesDeepestFirst(recomputePrefixes))
        queue.push(...testEnv.sent)
      } else if (job.kind === 'recompute-folders') {
        await recomputeFolders(testEnv.env, job.bucket, job.prefixes)
      }
    }

    // Exceeding 250 dirty folders requires multiple finalize passes.
    expect(finalizePasses).toBeGreaterThanOrEqual(3)

    const remainingDirty = await db
      .prepare('SELECT COUNT(*) AS count FROM folders WHERE bucket = ? AND needs_recompute = 1')
      .bind('poi-db')
      .first<{ count: number }>()
    expect(remainingDirty?.count).toBe(0)

    const root = await db
      .prepare(
        'SELECT size, total_file_count, created_at, modified_at FROM folders WHERE bucket = ? AND prefix = ?',
      )
      .bind('poi-db', '')
      .first<{
        size: number
        total_file_count: number
        created_at: number | null
        modified_at: number | null
      }>()

    expect(root).toEqual({
      size: totalSize,
      total_file_count: objectCount,
      created_at: 1_000_000,
      modified_at: 1_004_052,
    })

    const bucketState = await db
      .prepare('SELECT status FROM index_buckets WHERE bucket = ?')
      .bind('poi-db')
      .first<{ status: string }>()
    expect(bucketState?.status).toBe('ready')
  }, 30_000)

  it('matches descendant-scan aggregates on a 5-level tree with root files, explicit markers, boundary overwrites, and deletes', async () => {
    const db = env.R2_INDEX_DB
    const testEnv = createTestEnv(db)

    // Seed a 5-level nested bucket including root files and empty explicit markers.
    const initialFiles: Array<{ key: string; body: string; uploadedAt: number }> = [
      { key: 'root-old.txt', body: 'root1', uploadedAt: 1_000 },
      { key: 'root-new.txt', body: 'root22', uploadedAt: 9_000 },
      { key: 'l1/a.txt', body: '1234', uploadedAt: 2_000 },
      { key: 'l1/l2/b.txt', body: '123456', uploadedAt: 3_000 },
      { key: 'l1/l2/l3/c.txt', body: '12345678', uploadedAt: 4_000 },
      { key: 'l1/l2/l3/l4/d.txt', body: '12', uploadedAt: 5_000 },
      { key: 'l1/l2/l3/l4/l5/oldest-deep.txt', body: 'oldest', uploadedAt: 500 },
      { key: 'l1/l2/l3/l4/l5/mid-deep.txt', body: 'middle!', uploadedAt: 6_000 },
      { key: 'l1/l2/l3/l4/l5/newest-deep.txt', body: 'newest!!', uploadedAt: 9_500 },
      { key: 'other/sub/file.txt', body: 'other-data', uploadedAt: 4_500 },
    ]

    for (const file of initialFiles) {
      await env.BUCKET_POI_DB.put(file.key, file.body)
      await seedObjectRow(db, 'poi-db', file.key, file.body.length, file.uploadedAt)
    }

    // Add empty explicit-marker folders (leaf and nested) that must not skew timestamps or counts.
    await setFolderMarker(db, 'poi-db', 'l1/empty-marker/', 1, 7_000, 1)
    await setFolderMarker(db, 'poi-db', 'l1/l2/l3/l4/empty-deep/', 1, 7_000, 1)

    const allPrefixes = (
      await db
        .prepare('SELECT prefix FROM folders WHERE bucket = ?')
        .bind('poi-db')
        .all<{ prefix: string }>()
    ).results.map((row) => row.prefix)

    await markFoldersDirty(db, 'poi-db', allPrefixes)
    await recomputeFolders(testEnv.env, 'poi-db', allPrefixes)
    const afterInitialRollup = await getFolderSnapshots(db, 'poi-db')

    // Compare against baseline descendant scan.
    await computeDescendantScanBaseline(db, 'poi-db', allPrefixes)
    const expectedInitial = await getFolderSnapshots(db, 'poi-db')
    expect(afterInitialRollup).toEqual(expectedInitial)

    // Boundary delete: remove the oldest deep file ('l1/l2/l3/l4/l5/oldest-deep.txt').
    await env.BUCKET_POI_DB.delete('l1/l2/l3/l4/l5/oldest-deep.txt')
    testEnv.sent.length = 0
    await handleR2Event(testEnv.env, {
      action: 'DeleteObject',
      bucket: 'poi-db',
      object: { key: 'l1/l2/l3/l4/l5/oldest-deep.txt' },
      eventTime: new Date(10_000).toISOString(),
    })

    // Event-driven recompute excludes root '' and enqueues non-root ancestors deepest-first.
    const deleteRecomputePrefixes = testEnv.sent
      .filter((job) => job.kind === 'recompute-folders')
      .flatMap((job) => job.prefixes)
    expect(deleteRecomputePrefixes).not.toContain('')
    expect(deleteRecomputePrefixes).toEqual(sortPrefixesDeepestFirst(deleteRecomputePrefixes))

    for (const job of testEnv.sent) {
      if (job.kind === 'recompute-folders') {
        await recomputeFolders(testEnv.env, job.bucket, job.prefixes)
      }
    }
    // Recompute root as full scan would.
    await recomputeFolders(testEnv.env, 'poi-db', [''])
    const afterDeleteRollup = await getFolderSnapshots(db, 'poi-db')

    // Boundary overwrite: overwrite the newest deep file ('l1/l2/l3/l4/l5/newest-deep.txt').
    await env.BUCKET_POI_DB.put('l1/l2/l3/l4/l5/newest-deep.txt', 'overwritten-content-123')
    testEnv.sent.length = 0
    await handleR2Event(testEnv.env, {
      action: 'PutObject',
      bucket: 'poi-db',
      object: { key: 'l1/l2/l3/l4/l5/newest-deep.txt' },
      eventTime: new Date(20_000).toISOString(),
    })

    for (const job of testEnv.sent) {
      if (job.kind === 'recompute-folders') {
        await recomputeFolders(testEnv.env, job.bucket, job.prefixes)
      }
    }
    await recomputeFolders(testEnv.env, 'poi-db', [''])
    const afterOverwriteRollup = await getFolderSnapshots(db, 'poi-db')

    // Verify exact parity with descendant-scan baseline after both delete and overwrite.
    const finalPrefixes = (
      await db
        .prepare('SELECT prefix FROM folders WHERE bucket = ?')
        .bind('poi-db')
        .all<{ prefix: string }>()
    ).results.map((row) => row.prefix)

    await computeDescendantScanBaseline(db, 'poi-db', finalPrefixes)
    const expectedFinal = await getFolderSnapshots(db, 'poi-db')

    expect(afterOverwriteRollup).toEqual(expectedFinal)
    // Verify the delete snapshot had updated created_at on l1/l2/l3/l4/l5/ (from 500 to 6000).
    const l5AfterDelete = afterDeleteRollup.find((row) => row.prefix === 'l1/l2/l3/l4/l5/')
    expect(l5AfterDelete?.created_at).toBe(6_000)
    // Verify empty explicit markers remained intact with null timestamps.
    const emptyMarker = afterOverwriteRollup.find((row) => row.prefix === 'l1/empty-marker/')
    expect(emptyMarker).toEqual({
      prefix: 'l1/empty-marker/',
      size: 0,
      total_file_count: 0,
      created_at: null,
      modified_at: null,
    })
  })

  it('reduces D1 rows_read by at least 70% on a 5-level nested tree (500 objects across 50+ folders)', async () => {
    const db = env.R2_INDEX_DB
    const now = Date.now()
    const statements: D1PreparedStatement[] = []
    const folderRows = new Map<string, { parentPrefix: string | null; name: string }>()
    folderRows.set('', { parentPrefix: null, name: '' })

    // 50 leaf folders at depth 5 (2 * 5 * 5 = 50 leaves) with 10 objects each = 500 objects.
    // Total folders across depths 0..5: 1 + 2 + 10 + 10 + 10 + 50 = 83 folders.
    let objectIndex = 0
    for (let d1 = 0; d1 < 2; d1 += 1) {
      for (let d2 = 0; d2 < 5; d2 += 1) {
        for (let d5 = 0; d5 < 5; d5 += 1) {
          const folderPrefix = `g${d1}/s${d2}/m0/n0/leaf${d5}/`
          for (let f = 0; f < 10; f += 1) {
            const key = `${folderPrefix}file-${f}.bin`
            const size = 100 + ((objectIndex * 37) % 1000)
            const uploadedAt = 10_000 + objectIndex * 100
            objectIndex += 1

            for (const ancestor of getAncestorPrefixes(key)) {
              if (!folderRows.has(ancestor)) {
                const normalized = ancestor.slice(0, -1)
                folderRows.set(ancestor, {
                  parentPrefix: getParentPrefix(normalized),
                  name: getName(normalized),
                })
              }
            }

            statements.push(
              db
                .prepare(
                  `
INSERT INTO objects (
  bucket, key, parent_prefix, name, size, uploaded_at, etag, seen_generation, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`,
                )
                .bind(
                  'poi-db',
                  key,
                  getParentPrefix(key),
                  getName(key),
                  size,
                  uploadedAt,
                  `etag-${objectIndex}`,
                  1,
                  now,
                ),
            )
          }
        }
      }
    }

    for (const [prefix, parts] of folderRows) {
      statements.push(
        db
          .prepare(
            `
INSERT INTO folders (
  bucket, prefix, parent_prefix, name, explicit_marker, marker_seen_generation,
  size, total_file_count, created_at, modified_at, needs_recompute, updated_at
) VALUES (?, ?, ?, ?, 0, 0, 0, 0, NULL, NULL, 1, ?)
`,
          )
          .bind('poi-db', prefix, parts.parentPrefix, parts.name, now),
      )
    }

    for (let i = 0; i < statements.length; i += 50) {
      await db.batch(statements.slice(i, i + 50))
    }

    const allPrefixes = [...folderRows.keys()]
    expect(objectIndex).toBe(500)
    expect(allPrefixes.length).toBeGreaterThanOrEqual(50)

    const counter = createCountingDb(db)
    const countingEnv = createTestEnv(counter.db)

    // 1. Measure baseline descendant-scan recomputation.
    counter.reset()
    const baselineStart = performance.now()
    await computeDescendantScanBaseline(counter.db, 'poi-db', allPrefixes)
    const baselineMs = performance.now() - baselineStart
    const baselineRowsRead = counter.getRowsRead()
    const baselineSnapshot = await getFolderSnapshots(db, 'poi-db')

    // Reset all folders to dirty with zeroed stats before measuring bottom-up rollup.
    await db
      .prepare(
        `
UPDATE folders
SET size = 0, total_file_count = 0, created_at = NULL, modified_at = NULL, needs_recompute = 1
WHERE bucket = ?
`,
      )
      .bind('poi-db')
      .run()

    // 2. Measure bottom-up direct-child rollup.
    counter.reset()
    const rollupStart = performance.now()
    await recomputeFolders(countingEnv.env, 'poi-db', allPrefixes)
    const rollupMs = performance.now() - rollupStart
    const rollupRowsRead = counter.getRowsRead()
    const rollupSnapshot = await getFolderSnapshots(db, 'poi-db')

    const reductionRatio = (baselineRowsRead - rollupRowsRead) / baselineRowsRead
    console.info(
      `[recomputeFolders benchmark] folders=${allPrefixes.length}, objects=${objectIndex} | ` +
        `baseline rows_read=${baselineRowsRead} (${baselineMs.toFixed(1)}ms) vs ` +
        `bottom-up rows_read=${rollupRowsRead} (${rollupMs.toFixed(1)}ms) | ` +
        `reduction=${(reductionRatio * 100).toFixed(1)}%`,
    )

    expect(rollupSnapshot).toEqual(baselineSnapshot)
    expect(baselineRowsRead).toBeGreaterThan(0)
    expect(reductionRatio).toBeGreaterThanOrEqual(0.7)
  }, 30_000)
})
