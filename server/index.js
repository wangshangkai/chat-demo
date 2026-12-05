import http from 'node:http'
import { accountIdForToken, getFile, pull, push, putFile } from './db.js'

const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '0.0.0.0'
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? '*'
const JSON_LIMIT = Number(process.env.SYNC_JSON_LIMIT ?? 30 * 1024 * 1024)
const FILE_LIMIT = Number(process.env.SYNC_FILE_LIMIT ?? 80 * 1024 * 1024)
const TOKEN_MIN_LENGTH = 16
/** 同步密钥至少 16 位；服务端只保存其 SHA-256。 */

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const cors = (res) => {
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN)
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.setHeader('Access-Control-Max-Age', '86400')
}

const sendJson = (res, status, body) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

const readBody = async (req, limit) => {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      throw new HttpError(413, 'Request body is too large')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const readJson = async (req, limit) => {
  const body = await readBody(req, limit)
  if (body.length === 0) {
    throw new HttpError(400, 'Request body is required')
  }
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON')
  }
}

const authorize = (req) => {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')
  const token = match?.[1]?.trim()
  if (!token || token.length < TOKEN_MIN_LENGTH) {
    return null
  }
  return accountIdForToken(token)
}

const parseSince = (value) => {
  const since = Number(value ?? 0)
  return Number.isSafeInteger(since) && since >= 0 ? since : 0
}

const server = http.createServer(async (req, res) => {
  cors(res)
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname

    if (path === '/api/sync/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true })
    }

    const accountId = authorize(req)
    if (!accountId) {
      return sendJson(res, 401, { error: 'Invalid or missing sync token' })
    }

    if (path === '/api/sync/pull' && req.method === 'GET') {
      const since = parseSince(url.searchParams.get('since'))
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 200) || 200, 1), 500)
      return sendJson(res, 200, pull(accountId, since, limit))
    }

    if (path === '/api/sync/push' && req.method === 'POST') {
      const body = await readJson(req, JSON_LIMIT)
      const sessions = Array.isArray(body?.sessions) ? body.sessions : []
      const tombstones = Array.isArray(body?.tombstones) ? body.tombstones : []
      if (sessions.length + tombstones.length > 1000) {
        throw new HttpError(413, 'Too many changes in one request')
      }
      const accepted = push(accountId, sessions, tombstones)
      return sendJson(res, 200, { accepted })
    }

    const fileMatch = /^\/api\/sync\/files\/([^/]+)$/.exec(path)
    if (fileMatch) {
      const fileId = decodeURIComponent(fileMatch[1])
      if (!fileId) {
        throw new HttpError(400, 'File id is required')
      }
      if (req.method === 'PUT') {
        const data = await readBody(req, FILE_LIMIT)
        const mime = (req.headers['content-type'] ?? 'application/octet-stream')
          .split(';')[0]
          .trim()
        putFile(accountId, fileId, mime || 'application/octet-stream', data)
        return sendJson(res, 200, { ok: true, id: fileId, size: data.length })
      }
      if (req.method === 'GET') {
        const file = getFile(accountId, fileId)
        if (!file) {
          throw new HttpError(404, 'File not found')
        }
        const data = Buffer.from(file.data)
        res.writeHead(200, {
          'Content-Type': file.mime || 'application/octet-stream',
          'Content-Length': data.length,
          'Cache-Control': 'private, max-age=31536000, immutable',
        })
        return res.end(data)
      }
    }

    return sendJson(res, 404, { error: 'Not found' })
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    if (status >= 500) {
      console.error('[sync]', error)
    }
    sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[sync] listening on http://${HOST}:${PORT}`)
})
