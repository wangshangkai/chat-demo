import type { Session } from '../chat/types.js'

/** 服务端的一条变化：会话快照或删除墓碑。 */
export type RemoteChange = {
  id: string
  revision: number
  /** 变更时间（毫秒），用于最后写入胜比较。 */
  updatedAt: number
  deleted: boolean
  /** 服务端全局递增序号，用于增量拉取。 */
  seq: number
  /** 未删除时为完整会话。 */
  data?: Session
}

export type PullResponse = {
  changes: RemoteChange[]
  nextSeq: number
  hasMore: boolean
}

export type PushRequest = {
  sessions: { id: string; updatedAt: number; data: Session }[]
  tombstones: { id: string; updatedAt: number }[]
}

export type AcceptedChange = {
  id: string
  accepted: boolean
  /** 服务端当前保存的变更时间。 */
  updatedAt: number
  revision: number
}

export type PushResponse = {
  accepted: AcceptedChange[]
}
