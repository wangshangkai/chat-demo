import { formatDate } from '../../utils/format.js'
import * as db from './db.js'
import {
  initChat,
  mergeHistory,
  replaceHistory,
  useChatStore,
  type MergeHistoryResult,
} from './store.js'
import type { Session } from './types.js'

export { BackupError } from './history/errors.js'

export const RECENT_HISTORY_HOURS = 72
const HOUR_MS = 60 * 60 * 1000

// 导入、导出、同一文件同步与全部删除串行处理，避免读取归档时数据被清空或两个事务交错。
let backupQueue: Promise<unknown> = Promise.resolve()

const enqueueBackup = <T>(run: () => Promise<T>): Promise<T> => {
  const task = backupQueue.then(run)
  backupQueue = task.catch(() => {})
  return task
}

const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`
const recentBackupFileName = (date: Date) => `deepseek_data-3d-${formatDate(date)}.zip`

export type ExportHistoryOptions = {
  /** 只导出该时间范围内更新的会话；缺省导出全部。 */
  hours?: number
  /** 只导出这些会话；缺省导出全部。 */
  sessionIds?: ReadonlySet<string>
  /** 自定义下载文件名；缺省按导出范围生成。 */
  name?: string
}

export type ExportedHistory = {
  name: string
  blob: Blob
  count: number
}

const exportHistoryTask = async (options: ExportHistoryOptions = {}): Promise<ExportedHistory> => {
  // 列表和已加载内容保留导出开始时的快照；未打开的会话逐条读取，不填满详情缓存。
  const { sessions, sessionCache } = useChatStore.getState()
  const cutoff = options.hours === undefined ? undefined : Date.now() - options.hours * HOUR_MS
  const sessionIds = options.sessionIds
  let selected = sessionIds ? sessions.filter((summary) => sessionIds.has(summary.id)) : sessions
  if (cutoff !== undefined) {
    selected = selected.filter((summary) => summary.updatedAt >= cutoff)
  }
  async function* readSessions(): AsyncGenerator<Session> {
    for (const summary of selected) {
      const session = Object.hasOwn(sessionCache, summary.id)
        ? sessionCache[summary.id]
        : await db.loadSession(summary.id)
      if (!session) {
        throw new Error(`History session disappeared during export: ${summary.id}`)
      }
      // 详情读取期间可能重命名，归档标题与开始时的列表保持一致。
      yield { ...session, ...summary }
    }
  }
  const { exportArchive } = await import('./history/exportArchive.js')
  const now = new Date()
  const blob = await exportArchive(readSessions())
  return {
    name:
      options.name ??
      (options.hours === undefined ? backupFileName(now) : recentBackupFileName(now)),
    blob,
    count: selected.length,
  }
}

/** 导出为历史会话导出格式的 ZIP，可再次导入；可限制时间范围或指定文件名。 */
export const exportHistory = (options: ExportHistoryOptions = {}): Promise<ExportedHistory> =>
  enqueueBackup(() => exportHistoryTask(options))

const sessionBackupFileName = (sessionId: string, date: Date) =>
  `deepseek_session-${encodeURIComponent(sessionId)}-${formatDate(date)}.zip`

/** 导出单个会话，文件名包含会话 ID，便于和全量导出区分。 */
export const exportSessionHistory = (sessionId: string): Promise<ExportedHistory> =>
  enqueueBackup(async () => {
    await initChat()
    if (!useChatStore.getState().sessions.some((summary) => summary.id === sessionId)) {
      throw new Error(`History session not found: ${sessionId}`)
    }
    return exportHistoryTask({
      sessionIds: new Set([sessionId]),
      name: sessionBackupFileName(sessionId, new Date()),
    })
  })

const importHistoryTask = async (file: File): Promise<MergeHistoryResult> => {
  const { checkArchiveFormat, importArchive } = await import('./history/importArchive.js')
  await checkArchiveFormat(file)
  return mergeHistory(() => importArchive(file))
}

/**
 * 确认导入后调用：先检查 ZIP 格式与版本，校验失败时保留正在生成的回答；
 * 通过后从 ZIP 流式写入暂存，再合并到现有会话，保留本地较新的版本。
 */
export const importHistory = (file: File): Promise<MergeHistoryResult> =>
  enqueueBackup(() => importHistoryTask(file))

export type SyncHistoryOptions = {
  serverUrl: string
  fileId: string
  /** 同步窗口，缺省为最近 72 小时。 */
  hours?: number
}

export type SyncHistoryResult = {
  /** 云端文件存在时，本次合并的结果；云端无文件时为 null。 */
  imported: MergeHistoryResult | null
  /** 本次上传的会话数。 */
  exported: number
  uploaded: boolean
}

/** 云端数据已合并，但覆盖上传失败。 */
export class SyncUploadError extends Error {
  constructor(readonly exported: number) {
    super('Failed to upload synced history archive')
    this.name = 'SyncUploadError'
  }
}

const syncHistoryTask = async (options: SyncHistoryOptions): Promise<SyncHistoryResult> => {
  const { downloadSyncArchive, uploadSyncArchive } = await import('../sync/remote.js')
  const remote = await downloadSyncArchive(options)
  const imported = remote
    ? await importHistoryTask(
        new File([remote], `${options.fileId.trim()}.zip`, { type: 'application/zip' })
      )
    : null
  const exported = await exportHistoryTask({
    hours: options.hours ?? RECENT_HISTORY_HOURS,
    name: `${options.fileId.trim()}.zip`,
  })
  // 云端已有文件时，即使没有会话也上传空快照，让过期会话自然从云端消失。
  const uploaded = remote !== null || exported.count > 0
  if (uploaded) {
    try {
      await uploadSyncArchive(options, exported.blob)
    } catch {
      throw new SyncUploadError(exported.count)
    }
  }
  return { imported, exported: exported.count, uploaded }
}

/** 拉取云端 ZIP 并合并，再上传本地最近时间窗口内的会话。 */
export const syncHistory = (options: SyncHistoryOptions): Promise<SyncHistoryResult> =>
  enqueueBackup(() => syncHistoryTask(options))

export type SessionSyncOptions = {
  serverUrl: string
  fileId: string
}

export type SessionSyncOutcome = 'created' | 'uploaded' | 'imported' | 'upToDate'

export type SessionSyncResult = {
  outcome: SessionSyncOutcome
  /** 云端文件存在时，本次合并的结果。 */
  imported: MergeHistoryResult | null
}

export class SessionSyncError extends Error {
  constructor(readonly code: 'config' | 'not-found' | 'streaming' | 'mismatch') {
    super(`Cannot sync session: ${code}`)
    this.name = 'SessionSyncError'
  }
}

/** 云端数据已合并，但上传本地版本失败。 */
export class SessionSyncUploadError extends Error {
  constructor() {
    super('Failed to upload session sync archive')
    this.name = 'SessionSyncUploadError'
  }
}

/** 从单会话 ZIP 中读取该会话的 updated_at，用于判断本地是否需要上传。 */
const readArchiveSessionUpdatedAt = async (
  file: File,
  sessionId: string
): Promise<number | null> => {
  const { readArchive, readEntry, skipEntry } = await import('./history/zipReader.js')
  const { parseSessionPath } = await import('./history/paths.js')
  const { readSessionFile } = await import('./history/schema.js')
  for await (const entry of readArchive(file)) {
    if (parseSessionPath(entry.path) === null) {
      await skipEntry(entry)
      continue
    }
    const session = readSessionFile(JSON.parse(await (await readEntry(entry)).text()))
    if (session.id === sessionId) {
      const updatedAt = Date.parse(session.updated_at)
      return Number.isFinite(updatedAt) ? updatedAt : null
    }
  }
  return null
}

const syncSessionTask = async (
  sessionId: string,
  options: SessionSyncOptions
): Promise<SessionSyncResult> => {
  const {
    downloadArchive,
    uploadArchive,
    sessionSyncFileName,
    isValidSyncFileId,
    isValidSyncServerUrl,
  } = await import('../sync/remote.js')
  if (!isValidSyncServerUrl(options.serverUrl) || !isValidSyncFileId(options.fileId)) {
    throw new SessionSyncError('config')
  }

  await initChat()
  const state = useChatStore.getState()
  const summary = state.sessions.find((session) => session.id === sessionId)
  if (!summary) {
    throw new SessionSyncError('not-found')
  }
  if (Object.hasOwn(state.streaming, sessionId)) {
    throw new SessionSyncError('streaming')
  }

  const name = sessionSyncFileName(options.fileId, sessionId)
  const remote = await downloadArchive(options.serverUrl, name)
  if (remote === null) {
    const exported = await exportHistoryTask({
      sessionIds: new Set([sessionId]),
      name,
    })
    if (exported.count !== 1) {
      throw new SessionSyncError('not-found')
    }
    try {
      await uploadArchive(options.serverUrl, name, exported.blob)
    } catch {
      throw new SessionSyncUploadError()
    }
    return { outcome: 'created', imported: null }
  }

  const file = new File([remote], name, { type: 'application/zip' })
  const remoteUpdatedAt = await readArchiveSessionUpdatedAt(file, sessionId)
  if (remoteUpdatedAt === null) {
    throw new SessionSyncError('mismatch')
  }
  const imported = await importHistoryTask(file)
  if (summary.updatedAt === remoteUpdatedAt) {
    return { outcome: 'upToDate', imported }
  }
  if (summary.updatedAt < remoteUpdatedAt) {
    return { outcome: 'imported', imported }
  }

  const exported = await exportHistoryTask({
    sessionIds: new Set([sessionId]),
    name,
  })
  if (exported.count !== 1) {
    throw new SessionSyncError('not-found')
  }
  try {
    await uploadArchive(options.serverUrl, name, exported.blob)
  } catch {
    throw new SessionSyncUploadError()
  }
  return { outcome: 'uploaded', imported }
}

/** 单会话同步：下载、按时间戳合并，本地较新时上传。 */
export const syncSessionHistory = (
  sessionId: string,
  options: SessionSyncOptions
): Promise<SessionSyncResult> => enqueueBackup(() => syncSessionTask(sessionId, options))

export type CheckSyncFilesOptions = {
  serverUrl: string
  fileId: string
}

export type CheckSyncFilesResult = {
  found: number
  imported: number
  skipped: number
  failed: number
}

const checkSyncFilesTask = async (
  options: CheckSyncFilesOptions
): Promise<CheckSyncFilesResult> => {
  const { listSyncArchives, downloadArchive, isValidSyncFileId, isValidSyncServerUrl } =
    await import('../sync/remote.js')
  if (!isValidSyncServerUrl(options.serverUrl) || !isValidSyncFileId(options.fileId)) {
    throw new Error('Invalid sync configuration')
  }

  await initChat()
  const entries = await listSyncArchives(options.serverUrl, options.fileId)
  const localIds = new Set(useChatStore.getState().sessions.map((session) => session.id))
  const handled = new Set<string>()
  let imported = 0
  let skipped = 0
  let failed = 0

  for (const entry of entries) {
    if (handled.has(entry.sessionId)) {
      continue
    }
    handled.add(entry.sessionId)
    if (localIds.has(entry.sessionId)) {
      skipped += 1
      continue
    }
    try {
      const blob = await downloadArchive(options.serverUrl, entry.fileName)
      if (blob === null) {
        failed += 1
        continue
      }
      const result = await importHistoryTask(
        new File([blob], entry.fileName, { type: 'application/zip' })
      )
      imported += result.inserted + result.updated
      localIds.add(entry.sessionId)
    } catch {
      failed += 1
    }
  }

  return { found: entries.length, imported, skipped, failed }
}

/** 扫描服务器上的 <同步ID>_*.zip，只导入本地不存在的会话。 */
export const checkSyncFiles = (options: CheckSyncFilesOptions): Promise<CheckSyncFilesResult> =>
  enqueueBackup(() => checkSyncFilesTask(options))

/** 确认删除后调用：以空历史原子替换全部本地会话与附件，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  enqueueBackup(async () => {
    await replaceHistory(async () => {})
  })
