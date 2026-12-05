import * as db from '../chat/db.js'
import type { FileAttachment, Session } from '../chat/types.js'
import { useSettings } from '../settings.js'
import { downloadFile, pullChanges, pushChanges, SyncError, uploadFile } from './client.js'
import {
  clearPending,
  getConfigKey,
  getCursor,
  getPending,
  getPendingEntry,
  isFileUploaded,
  markFilesUploaded,
  markPending,
  resetProgress,
  setConfigKey,
  setCursor,
  setLastSyncAt,
  setSyncStatus,
} from './state.js'
import type { RemoteChange } from './types.js'

/** 触发上传前的防抖，避免流式过程中的多次落盘各发一次请求。 */
const DEBOUNCE_MS = 1500
/** 失败后的退避重试上限。 */
const RETRY_MAX_MS = 60_000
const TOKEN_MIN_LENGTH = 16

export type SyncHandlers = {
  /** 读取内存中的会话；未加载时返回 undefined。 */
  getSession(id: string): Session | undefined
  /** 读取本地会话的更新时间（含列表摘要）。 */
  getUpdatedAt(id: string): number | undefined
  /** 正在生成、尚未落盘或正在删除的会话不能被远端覆盖。 */
  isProtected(id: string): boolean
  /** 把远端会话写入本地并更新界面；返回 false 表示被保护而跳过。 */
  applySession(session: Session): Promise<boolean>
  /** 应用远端删除；返回 false 表示被保护而跳过。 */
  applyDeletion(id: string): Promise<boolean>
}

let handlers: SyncHandlers | null = null

export const registerSyncHandlers = (value: SyncHandlers) => {
  handlers = value
}

const config = () => {
  const { syncEnabled, syncServerUrl, syncToken } = useSettings.getState()
  return {
    enabled: syncEnabled,
    url: syncServerUrl.trim(),
    token: syncToken.trim(),
  }
}

const isConfigured = () => {
  const { url, token } = config()
  return url.length > 0 && token.length >= TOKEN_MIN_LENGTH
}

const configKey = () => `${config().url}\n${config().token}`

let debounceTimer = 0
let retryTimer = 0
let retryAttempt = 0
let syncing = false
let syncAgain = false
let listening = false

const clearTimers = () => {
  window.clearTimeout(debounceTimer)
  window.clearTimeout(retryTimer)
  debounceTimer = 0
  retryTimer = 0
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const scheduleRetry = () => {
  window.clearTimeout(retryTimer)
  retryAttempt += 1
  const delay = Math.min(DEBOUNCE_MS * 2 ** retryAttempt, RETRY_MAX_MS)
  retryTimer = window.setTimeout(() => {
    void syncNow()
  }, delay)
}

export const scheduleSync = (delay = DEBOUNCE_MS) => {
  if (!config().enabled) {
    return
  }
  window.clearTimeout(debounceTimer)
  debounceTimer = window.setTimeout(() => {
    void syncNow()
  }, delay)
}

/** 保存成功后登记待上传；未启用同步时不记录，启用时会整体上传一次。 */
export const notifySessionSaved = (id: string, updatedAt: number) => {
  if (!config().enabled) {
    return
  }
  markPending(id, updatedAt, false)
  scheduleSync()
}

/** 删除墓碑始终记录，避免关闭同步期间删除的会话在重新启用后被拉回来。 */
export const notifySessionDeleted = (id: string) => {
  markPending(id, Date.now(), true)
  scheduleSync()
}

const markAllLocal = async () => {
  const summaries = await db.loadSessionSummaries()
  for (const summary of summaries) {
    markPending(summary.id, summary.updatedAt, false)
  }
}

const collectImages = (session: Session): FileAttachment[] => {
  const files = new Map<string, FileAttachment>()
  for (const message of session.messages) {
    if (message.role !== 'user') {
      continue
    }
    for (const file of message.files) {
      if (file.isImage && !files.has(file.id)) {
        files.set(file.id, file)
      }
    }
  }
  return [...files.values()]
}

/** 把待同步会话引用的图片上传到当前服务器；失败时保留，下次重试。 */
const uploadSessionImages = async (session: Session) => {
  const uploaded: string[] = []
  for (const file of collectImages(session)) {
    if (isFileUploaded(file.id)) {
      continue
    }
    const blob = await db.loadFile(file.id)
    if (!blob) {
      continue
    }
    try {
      await uploadFile(file.id, blob)
      uploaded.push(file.id)
    } catch {
      // 图片上传失败不影响文本同步，下次同步再试。
    }
  }
  markFilesUploaded(uploaded)
}

/** 应用远端会话前补齐缺失的图片原件，避免跨设备打开时图片空白。 */
const downloadSessionImages = async (session: Session) => {
  for (const file of collectImages(session)) {
    if (await db.loadFile(file.id)) {
      continue
    }
    const blob = await downloadFile(file.id)
    if (blob) {
      await db.saveFiles([{ id: file.id, blob }])
    }
  }
}

type ApplyResult = 'applied' | 'deferred'

const applyChange = async (change: RemoteChange): Promise<ApplyResult> => {
  if (!handlers) {
    return 'deferred'
  }
  const pending = getPendingEntry(change.id)
  const localUpdatedAt = Math.max(
    handlers.getUpdatedAt(change.id) ?? Number.NEGATIVE_INFINITY,
    pending?.updatedAt ?? Number.NEGATIVE_INFINITY
  )

  if (change.deleted) {
    // 本地有更新的改动时保留本地，稍后由本地推送覆盖服务端。
    if (localUpdatedAt > change.updatedAt) {
      return 'applied'
    }
    if (handlers.isProtected(change.id)) {
      return 'deferred'
    }
    if (!(await handlers.applyDeletion(change.id))) {
      return 'deferred'
    }
    clearPending(change.id, change.updatedAt)
    return 'applied'
  }

  if (!change.data) {
    return 'applied'
  }
  if (localUpdatedAt > change.updatedAt) {
    return 'applied'
  }
  // 本地已存在且时间相同：没有远端更新，保留本地待推送内容。
  if (
    localUpdatedAt === change.updatedAt &&
    (handlers.getUpdatedAt(change.id) !== undefined || pending !== undefined)
  ) {
    return 'applied'
  }
  if (handlers.isProtected(change.id)) {
    return 'deferred'
  }
  await downloadSessionImages(change.data)
  const session: Session = {
    ...change.data,
    updatedAt: Math.max(change.data.updatedAt ?? 0, change.updatedAt),
  }
  if (!(await handlers.applySession(session))) {
    return 'deferred'
  }
  clearPending(change.id, change.updatedAt)
  return 'applied'
}

const pullAll = async () => {
  for (;;) {
    const since = getCursor()
    const response = await pullChanges(since)
    let lastSeq = since
    let deferred = false
    for (const change of response.changes) {
      if ((await applyChange(change)) === 'deferred') {
        deferred = true
        break
      }
      lastSeq = change.seq
    }
    // 遇到受保护的会话时停在它之前，下次同步会重新拉取。
    setCursor(deferred ? lastSeq : response.nextSeq)
    if (deferred || !response.hasMore) {
      return
    }
  }
}

const pushAll = async () => {
  if (!handlers) {
    return
  }
  const pending = getPending()
  const ids = Object.keys(pending)
  if (ids.length === 0) {
    return
  }
  const sessions: { id: string; updatedAt: number; data: Session }[] = []
  const tombstones: { id: string; updatedAt: number }[] = []
  const sentAt = new Map<string, number>()
  for (const id of ids) {
    const entry = pending[id]
    if (entry.deleted) {
      tombstones.push({ id, updatedAt: entry.updatedAt })
      sentAt.set(id, entry.updatedAt)
      continue
    }
    const session = handlers.getSession(id) ?? (await db.loadSession(id))
    if (!session) {
      // 本地已不存在且没有删除记录，放弃这条待同步。
      clearPending(id, entry.updatedAt)
      continue
    }
    await uploadSessionImages(session)
    sessions.push({ id, updatedAt: entry.updatedAt, data: session })
    sentAt.set(id, entry.updatedAt)
  }
  if (sessions.length === 0 && tombstones.length === 0) {
    return
  }
  const response = await pushChanges({ sessions, tombstones })
  for (const item of response.accepted) {
    const sent = sentAt.get(item.id)
    // 服务端保存的版本不早于本次发送，说明已被接受或本地没有更新的改动。
    if (sent !== undefined && item.updatedAt >= sent) {
      clearPending(item.id, sent)
    }
  }
}

const ensureConfigKey = () => {
  const key = configKey()
  if (getConfigKey() !== key) {
    resetProgress()
    setConfigKey(key)
  }
}

export const syncNow = async (options: { markAll?: boolean } = {}): Promise<void> => {
  const { enabled } = config()
  if (!enabled) {
    setSyncStatus({ phase: 'disabled', message: null })
    return
  }
  if (!isConfigured()) {
    setSyncStatus({ phase: 'error', message: 'Sync server URL or token is not configured' })
    return
  }
  if (syncing) {
    syncAgain = true
    return
  }
  syncing = true
  setSyncStatus({ phase: 'syncing', message: null })
  try {
    ensureConfigKey()
    if (options.markAll) {
      await markAllLocal()
    }
    await pullAll()
    await pushAll()
    // 推送后再拉一次，确认游标越过本次上传的变化。
    await pullAll()
    const now = Date.now()
    setLastSyncAt(now)
    setSyncStatus({ phase: 'idle', lastSyncAt: now, message: null })
    retryAttempt = 0
  } catch (error) {
    setSyncStatus({ phase: 'error', message: errorMessage(error) })
    if (!(error instanceof SyncError && error.status === 401)) {
      scheduleRetry()
    }
  } finally {
    syncing = false
    if (syncAgain) {
      syncAgain = false
      scheduleSync(300)
    }
  }
}

/** 切换服务器地址或密钥后调用：重置游标并把现有会话完整上传一次。 */
export const reconfigureSync = () => {
  clearTimers()
  resetProgress()
  void syncNow({ markAll: true })
}

export const stopSync = () => {
  clearTimers()
  setSyncStatus({ phase: 'disabled', message: null })
}

/** 页面启动时调用：启用后先拉取远端变化，再推送本地待同步。 */
export const startSync = () => {
  const { enabled } = config()
  if (!enabled) {
    setSyncStatus({ phase: 'disabled', message: null })
    return
  }
  if (!listening) {
    listening = true
    window.addEventListener('online', () => scheduleSync(500))
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        scheduleSync(500)
      }
    })
  }
  void syncNow()
}
