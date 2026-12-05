import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = path.dirname(fileURLToPath(import.meta.url))
const dataDir = process.env.SYNC_DATA_DIR ?? path.join(root, 'data')
mkdirSync(dataDir, { recursive: true })

const db = new DatabaseSync(process.env.SYNC_DB_PATH ?? path.join(dataDir, 'sync.db'))

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    account_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    payload TEXT,
    seq INTEGER NOT NULL,
    PRIMARY KEY (account_id, session_id)
  );
  CREATE INDEX IF NOT EXISTS sessions_account_seq ON sessions (account_id, seq);

  CREATE TABLE IF NOT EXISTS files (
    account_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, file_id)
  );
`)

/** 同步密钥只以 SHA-256 形式作为账号标识，明文不落库。 */
export const accountIdForToken = (token) =>
  createHash('sha256').update(token, 'utf8').digest('hex')

const getSession = db.prepare(
  'SELECT session_id, revision, updated_at, deleted, payload, seq FROM sessions WHERE account_id = ? AND session_id = ?'
)
const upsertSession = db.prepare(`
  INSERT INTO sessions (account_id, session_id, revision, updated_at, deleted, payload, seq)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (account_id, session_id) DO UPDATE SET
    revision = excluded.revision,
    updated_at = excluded.updated_at,
    deleted = excluded.deleted,
    payload = excluded.payload,
    seq = excluded.seq
`)
const selectChanges = db.prepare(`
  SELECT session_id, revision, updated_at, deleted, payload, seq
  FROM sessions
  WHERE account_id = ? AND seq > ?
  ORDER BY seq ASC
  LIMIT ?
`)
const selectSeq = db.prepare("SELECT value FROM meta WHERE key = 'seq'")
const upsertSeq = db.prepare(`
  INSERT INTO meta (key, value) VALUES ('seq', ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value
`)
const upsertFile = db.prepare(`
  INSERT INTO files (account_id, file_id, mime, size, data, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (account_id, file_id) DO UPDATE SET
    mime = excluded.mime,
    size = excluded.size,
    data = excluded.data
`)
const selectFile = db.prepare(
  'SELECT mime, size, data FROM files WHERE account_id = ? AND file_id = ?'
)

let currentSeq = null

const nextSeq = () => {
  if (currentSeq === null) {
    currentSeq = Number(selectSeq.get()?.value ?? 0)
  }
  currentSeq += 1
  upsertSeq.run(String(currentSeq))
  return currentSeq
}

const transaction = (run) => {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const toChange = (row) => ({
  id: row.session_id,
  revision: row.revision,
  updatedAt: row.updated_at,
  deleted: row.deleted === 1,
  seq: row.seq,
  ...(row.deleted === 1 ? {} : { data: JSON.parse(row.payload) }),
})

/** 拉取该账号 seq 之后的变化，按 seq 升序；最多 limit 条。 */
export const pull = (accountId, since, limit = 200) => {
  const rows = selectChanges.all(accountId, since, limit + 1)
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  return {
    changes: page.map(toChange),
    nextSeq: page.length > 0 ? page[page.length - 1].seq : since,
    hasMore,
  }
}

/**
 * 写入一批会话快照与删除墓碑，按 updatedAt 做最后写入胜（LWW）。
 * 服务端时间戳由客户端提供，仅用于排序；payload 原样保存。
 */
export const push = (accountId, sessions, tombstones) =>
  transaction(() => {
    const accepted = []
    for (const item of tombstones) {
      const id = typeof item?.id === 'string' ? item.id : ''
      const updatedAt = Number(item?.updatedAt)
      if (!id || !Number.isFinite(updatedAt)) {
        continue
      }
      const existing = getSession.get(accountId, id)
      if (existing && existing.updated_at >= updatedAt) {
        accepted.push({
          id,
          accepted: false,
          updatedAt: existing.updated_at,
          revision: existing.revision,
        })
        continue
      }
      const revision = (existing?.revision ?? 0) + 1
      upsertSession.run(accountId, id, revision, updatedAt, 1, null, nextSeq())
      accepted.push({ id, accepted: true, updatedAt, revision })
    }

    for (const item of sessions) {
      const id = typeof item?.id === 'string' ? item.id : ''
      const updatedAt = Number(item?.updatedAt)
      const data = item?.data
      if (
        !id ||
        !Number.isFinite(updatedAt) ||
        data === null ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        String(data.id) !== id
      ) {
        continue
      }
      const payload = JSON.stringify(data)
      const existing = getSession.get(accountId, id)
      if (existing && existing.updated_at >= updatedAt) {
        accepted.push({
          id,
          accepted: false,
          updatedAt: existing.updated_at,
          revision: existing.revision,
        })
        continue
      }
      const revision = (existing?.revision ?? 0) + 1
      upsertSession.run(accountId, id, revision, updatedAt, 0, payload, nextSeq())
      accepted.push({ id, accepted: true, updatedAt, revision })
    }

    return accepted
  })

/** 附件原件按文件 id 存储；同一 id 重复上传直接覆盖。 */
export const putFile = (accountId, fileId, mime, data) =>
  transaction(() => {
    upsertFile.run(accountId, fileId, mime, data.length, data, Date.now())
  })

export const getFile = (accountId, fileId) => selectFile.get(accountId, fileId)
