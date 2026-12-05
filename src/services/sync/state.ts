import { create } from 'zustand'

const STORAGE_KEY = 'chat-demo:sync-state'

export type PendingChange = {
  /** 本地变更时间，用于与服务端做最后写入胜比较。 */
  updatedAt: number
  deleted: boolean
}

type Stored = {
  cursor: number
  lastSyncAt: number | null
  pending: Record<string, PendingChange>
  /** 已上传到当前同步服务器的图片文件 id。 */
  files: string[]
  /** 服务器地址与密钥的组合指纹，变化时重置游标。 */
  configKey: string
}

const empty = (): Stored => ({
  cursor: 0,
  lastSyncAt: null,
  pending: {},
  files: [],
  configKey: '',
})

const read = (): Stored => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) {
      return empty()
    }
    const value = JSON.parse(raw) as Partial<Stored>
    const cursor =
      typeof value.cursor === 'number' && Number.isSafeInteger(value.cursor) && value.cursor >= 0
        ? value.cursor
        : 0
    return {
      cursor,
      lastSyncAt: typeof value.lastSyncAt === 'number' ? value.lastSyncAt : null,
      pending:
        value.pending && typeof value.pending === 'object' && !Array.isArray(value.pending)
          ? (value.pending as Record<string, PendingChange>)
          : {},
      files: Array.isArray(value.files) ? value.files.filter((id) => typeof id === 'string') : [],
      configKey: typeof value.configKey === 'string' ? value.configKey : '',
    }
  } catch {
    return empty()
  }
}

let state = read()

const save = () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 存储不可用时只保留内存状态。
  }
}

const fileSet = new Set(state.files)

export const getCursor = () => state.cursor

export const setCursor = (cursor: number) => {
  state = { ...state, cursor }
  save()
}

export const getLastSyncAt = () => state.lastSyncAt

export const setLastSyncAt = (lastSyncAt: number) => {
  state = { ...state, lastSyncAt }
  save()
}

export const getPending = (): Record<string, PendingChange> => state.pending

export const getPendingEntry = (id: string): PendingChange | undefined =>
  Object.hasOwn(state.pending, id) ? state.pending[id] : undefined

/** 记录本地修改；同一会话保留较新的变更时间。 */
export const markPending = (id: string, updatedAt: number, deleted = false) => {
  const existing = getPendingEntry(id)
  state = {
    ...state,
    pending: {
      ...state.pending,
      [id]: { updatedAt: Math.max(updatedAt, existing?.updatedAt ?? 0), deleted },
    },
  }
  save()
}

/** 推送成功后清掉没有更新的待同步记录。 */
export const clearPending = (id: string, pushedUpdatedAt: number) => {
  const existing = getPendingEntry(id)
  if (!existing || existing.updatedAt > pushedUpdatedAt) {
    return
  }
  state = {
    ...state,
    pending: Object.fromEntries(Object.entries(state.pending).filter(([key]) => key !== id)),
  }
  save()
}

export const isFileUploaded = (id: string) => fileSet.has(id)

export const markFilesUploaded = (ids: string[]) => {
  if (ids.length === 0) {
    return
  }
  for (const id of ids) {
    fileSet.add(id)
  }
  state = { ...state, files: [...fileSet] }
  save()
}

export const getConfigKey = () => state.configKey

export const setConfigKey = (configKey: string) => {
  state = { ...state, configKey }
  save()
}

/** 切换服务器或密钥后重置游标与已上传文件，保留待同步的本地修改。 */
export const resetProgress = () => {
  state = { ...state, cursor: 0, lastSyncAt: null, files: [], configKey: '' }
  fileSet.clear()
  save()
}

export type SyncPhase = 'disabled' | 'idle' | 'syncing' | 'error'

type SyncStatusState = {
  phase: SyncPhase
  lastSyncAt: number | null
  message: string | null
}

export const useSyncStatus = create<SyncStatusState>(() => ({
  phase: 'idle',
  lastSyncAt: state.lastSyncAt,
  message: null,
}))

export const setSyncStatus = (update: Partial<SyncStatusState>) =>
  useSyncStatus.setState(update)
