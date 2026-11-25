import { getVisibleMessages } from './branches.js'
import * as db from './db.js'
import { initChat, useChatStore } from './store.js'
import type { Message, Session } from './types.js'

const SNIPPET_BEFORE = 40
const SNIPPET_AFTER = 80
const MAX_RESULTS = 50
const MAX_SNIPPETS = 2
const MAX_MATCHES = 99
const RECENT_LIMIT = 20

type IndexedMessage = {
  messageId: string
  role: 'user' | 'assistant'
  text: string
  lowerText: string
}

type IndexedSession = {
  sessionId: string
  title: string
  lowerTitle: string
  updatedAt: number
  messages: IndexedMessage[]
}

export type SearchIndex = IndexedSession[]

export type SearchSnippet = {
  messageId: string
  role: 'user' | 'assistant'
  text: string
}

export type SearchSessionResult = {
  sessionId: string
  title: string
  updatedAt: number
  titleMatch: boolean
  matchCount: number
  snippets: SearchSnippet[]
}

const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase()

const userText = (message: Extract<Message, { role: 'user' }>) =>
  [message.content, ...message.files.map((file) => file.name)].filter(Boolean).join('\n')

const assistantText = (message: Extract<Message, { role: 'assistant' }>) =>
  message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')

const messageText = (message: Message) =>
  message.role === 'user' ? userText(message) : assistantText(message)

const indexSession = (session: Session, title: string, updatedAt: number): IndexedSession => ({
  sessionId: session.id,
  title,
  lowerTitle: normalize(title),
  updatedAt,
  messages: getVisibleMessages(session)
    .map((message) => {
      const text = messageText(message).trim()
      return {
        messageId: message.id,
        role: message.role,
        text,
        lowerText: normalize(text),
      }
    })
    .filter((message) => message.text.length > 0),
})

/**
 * 构建当前全部会话的轻量搜索索引。
 * 已加载的会话优先使用内存快照，其余从 IndexedDB 一次读取。
 */
export const buildSearchIndex = async (): Promise<SearchIndex> => {
  await initChat()
  const state = useChatStore.getState()
  const summaries = new Map(state.sessions.map((summary) => [summary.id, summary]))
  const sessions = new Map<string, Session>()
  for (const session of await db.loadAllSessions()) {
    sessions.set(session.id, session)
  }
  for (const [id, session] of Object.entries(state.sessionCache)) {
    sessions.set(id, session)
  }
  const index: SearchIndex = []
  for (const [id, session] of sessions) {
    const summary = summaries.get(id)
    if (!summary) {
      continue
    }
    index.push(indexSession(session, summary.title, summary.updatedAt))
  }
  return index
}

const snippetOf = (text: string, lowerText: string, query: string): string => {
  const match = lowerText.indexOf(query)
  const start = Math.max(0, match - SNIPPET_BEFORE)
  const end = Math.min(text.length, match + query.length + SNIPPET_AFTER)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

const countMatches = (text: string, query: string): number => {
  let count = 0
  let from = 0
  while (count < MAX_MATCHES) {
    const index = text.indexOf(query, from)
    if (index < 0) {
      break
    }
    count += 1
    from = index + query.length
  }
  return count
}

/** 在已构建的索引中按关键词搜索；空关键词返回最近会话。 */
export const searchIndex = (index: SearchIndex, rawQuery: string): SearchSessionResult[] => {
  const query = normalize(rawQuery.trim())
  if (!query) {
    return [...index]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, RECENT_LIMIT)
      .map((session) => ({
        sessionId: session.sessionId,
        title: session.title,
        updatedAt: session.updatedAt,
        titleMatch: false,
        matchCount: 0,
        snippets: [],
      }))
  }

  const results: SearchSessionResult[] = []
  for (const session of index) {
    const titleMatch = session.lowerTitle.includes(query)
    let matchCount = 0
    const snippets: SearchSnippet[] = []
    for (const message of session.messages) {
      if (!message.lowerText.includes(query)) {
        continue
      }
      matchCount += countMatches(message.lowerText, query)
      if (snippets.length < MAX_SNIPPETS) {
        snippets.push({
          messageId: message.messageId,
          role: message.role,
          text: snippetOf(message.text, message.lowerText, query),
        })
      }
    }
    if (titleMatch || matchCount > 0) {
      results.push({
        sessionId: session.sessionId,
        title: session.title,
        updatedAt: session.updatedAt,
        titleMatch,
        matchCount,
        snippets,
      })
    }
  }

  return results
    .sort(
      (a, b) =>
        Number(b.titleMatch) - Number(a.titleMatch) ||
        b.matchCount - a.matchCount ||
        b.updatedAt - a.updatedAt
    )
    .slice(0, MAX_RESULTS)
}
