export type SyncRemoteConfig = {
  serverUrl: string
  fileId: string
}

/** 同步文件 ID 同时用作上传下载的文件名，限制为安全的 ASCII 片段。 */
export const isValidSyncFileId = (value: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.trim())

export const isValidSyncServerUrl = (value: string): boolean => {
  try {
    const url = new URL(value.trim())
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.search === '' &&
      url.hash === ''
    )
  } catch {
    return false
  }
}

const baseUrl = (value: string): string => {
  if (!isValidSyncServerUrl(value)) {
    throw new Error('Invalid sync server URL')
  }
  return new URL(value.trim()).href.replace(/\/+$/, '')
}

const fileName = (fileId: string): string => {
  if (!isValidSyncFileId(fileId)) {
    throw new Error('Invalid sync file ID')
  }
  return `${fileId.trim()}.zip`
}

/** 单会话同步文件名：<同步ID>_<会话ID>.zip，会话 ID 做 URL 编码后作为文件名。 */
export const sessionSyncFileName = (syncId: string, sessionId: string): string => {
  if (!isValidSyncFileId(syncId)) {
    throw new Error('Invalid sync file ID')
  }
  return `${syncId.trim()}_${encodeURIComponent(sessionId)}.zip`
}

/** 下载云端指定文件名；云端不存在时返回 null。 */
export const downloadArchive = async (serverUrl: string, name: string): Promise<Blob | null> => {
  const url = `${baseUrl(serverUrl)}/files/${encodeURIComponent(name)}`
  const response = await fetch(url, { cache: 'no-store' })
  if (response.status === 404) {
    return null
  }
  if (!response.ok) {
    throw new Error(`Failed to download sync archive: ${response.status}`)
  }
  return response.blob()
}

/** 覆盖上传云端指定文件名。 */
export const uploadArchive = async (serverUrl: string, name: string, blob: Blob): Promise<void> => {
  const form = new FormData()
  form.append('file', blob, name)
  const response = await fetch(`${baseUrl(serverUrl)}/upload/`, {
    method: 'POST',
    body: form,
  })
  if (!response.ok) {
    throw new Error(`Failed to upload sync archive: ${response.status}`)
  }
}

/** 下载全局同步 ZIP；云端还没有该文件时返回 null。 */
export const downloadSyncArchive = (config: SyncRemoteConfig): Promise<Blob | null> =>
  downloadArchive(config.serverUrl, fileName(config.fileId))

/** 覆盖上传全局同步 ZIP。 */
export const uploadSyncArchive = (config: SyncRemoteConfig, blob: Blob): Promise<void> =>
  uploadArchive(config.serverUrl, fileName(config.fileId), blob)

export type SyncArchiveEntry = {
  fileName: string
  sessionId: string
}

/**
 * 读取服务器根目录文件列表，返回 <同步ID>_*.zip 对应的单会话文件。
 * 服务器目录列表是 HTML，按显示文本解析文件名。
 */
export const listSyncArchives = async (
  serverUrl: string,
  syncId: string
): Promise<SyncArchiveEntry[]> => {
  if (!isValidSyncFileId(syncId)) {
    throw new Error('Invalid sync file ID')
  }
  const response = await fetch(`${baseUrl(serverUrl)}/files/`, { cache: 'no-store' })
  if (!response.ok) {
    throw new Error(`Failed to list sync archives: ${response.status}`)
  }
  const document = new DOMParser().parseFromString(await response.text(), 'text/html')
  const prefix = `${syncId.trim()}_`
  const entries: SyncArchiveEntry[] = []
  for (const anchor of document.querySelectorAll('a')) {
    const name = (anchor.textContent ?? '').trim()
    if (!name.startsWith(prefix) || !name.endsWith('.zip')) {
      continue
    }
    const encoded = name.slice(prefix.length, -'.zip'.length)
    let sessionId: string
    try {
      sessionId = decodeURIComponent(encoded)
    } catch {
      continue
    }
    if (!sessionId) {
      continue
    }
    entries.push({ fileName: name, sessionId })
  }
  return entries.sort((a, b) => a.fileName.localeCompare(b.fileName))
}
