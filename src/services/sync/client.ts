import { useSettings } from '../settings.js'
import type { PullResponse, PushRequest, PushResponse } from './types.js'

export class SyncError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'SyncError'
  }
}

const baseUrl = () => useSettings.getState().syncServerUrl.trim().replace(/\/+$/, '')

const authedFetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const url = baseUrl()
  const token = useSettings.getState().syncToken.trim()
  if (!url) {
    throw new SyncError(0, 'Sync server URL is not configured')
  }
  if (!token) {
    throw new SyncError(0, 'Sync token is not configured')
  }
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  let response: Response
  try {
    response = await fetch(`${url}${path}`, { ...init, headers })
  } catch (error) {
    throw new SyncError(0, error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let message = text || response.statusText
    try {
      const body: unknown = JSON.parse(text)
      if (body && typeof body === 'object' && 'error' in body) {
        const value = (body as { error?: unknown }).error
        if (typeof value === 'string' && value) {
          message = value
        }
      }
    } catch {
      // 非 JSON 错误体，直接使用原文。
    }
    throw new SyncError(response.status, message)
  }
  return response
}

export const pullChanges = async (since: number): Promise<PullResponse> => {
  const response = await authedFetch(`/api/sync/pull?since=${encodeURIComponent(String(since))}`)
  return (await response.json()) as PullResponse
}

export const pushChanges = async (body: PushRequest): Promise<PushResponse> => {
  const response = await authedFetch('/api/sync/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return (await response.json()) as PushResponse
}

export const uploadFile = async (id: string, blob: Blob): Promise<void> => {
  await authedFetch(`/api/sync/files/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': blob.type || 'application/octet-stream' },
    body: blob,
  })
}

/** 下载附件原件；服务端没有该文件时返回 null。 */
export const downloadFile = async (id: string): Promise<Blob | null> => {
  try {
    const response = await authedFetch(`/api/sync/files/${encodeURIComponent(id)}`)
    return await response.blob()
  } catch (error) {
    if (error instanceof SyncError && error.status === 404) {
      return null
    }
    throw error
  }
}

export const checkSyncHealth = async (): Promise<boolean> => {
  const response = await authedFetch('/api/sync/health')
  return response.ok
}
