import clsx from 'clsx'
import { memo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconDownloadOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconRefreshOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import { renameSession, selectSession } from '../../services/chat/store.js'
import {
  exportSessionHistory,
  SessionSyncError,
  SessionSyncUploadError,
  syncSessionHistory,
} from '../../services/chat/backup.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { useSettings } from '../../services/settings.js'
import { downloadBlob } from '../../utils/download.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { showToast } from '../base/toastState.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './SessionItem.module.css'

const sessionSyncToast = (outcome: 'created' | 'uploaded' | 'imported' | 'upToDate') => {
  const key =
    outcome === 'created'
      ? 'sessionSyncUploadedNew'
      : outcome === 'uploaded'
        ? 'sessionSyncUploaded'
        : outcome === 'imported'
          ? 'sessionSyncImported'
          : 'sessionSyncUpToDate'
  showToast({ key })
}

export const SessionItem = memo(function SessionItem({
  session,
  active,
  onDelete,
}: {
  session: SessionSummary
  active: boolean
  onDelete: () => void
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const displayTitle = session.title || t('untitledChat')

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        }}
      />
    )
  }

  const onExport = () => {
    void exportSessionHistory(session.id)
      .then(({ name, blob }) => downloadBlob(name, blob))
      .catch(() => showToast({ key: 'sessionExportFailed', type: 'error' }))
  }

  const onSync = () => {
    const { syncServerUrl, syncFileId } = useSettings.getState()
    void syncSessionHistory(session.id, {
      serverUrl: syncServerUrl,
      fileId: syncFileId,
    })
      .then(({ outcome }) => sessionSyncToast(outcome))
      .catch((error: unknown) => {
        if (error instanceof SessionSyncError) {
          if (error.code === 'config') {
            showToast({ key: 'syncConfigMissing', type: 'error' })
          } else if (error.code === 'streaming') {
            showToast({ key: 'sessionSyncStreaming', type: 'error' })
          } else {
            showToast({ key: 'sessionSyncFailed', type: 'error' })
          }
          return
        }
        if (error instanceof SessionSyncUploadError) {
          showToast({ key: 'sessionSyncUploadFailed', type: 'error' })
          return
        }
        showToast({ key: 'sessionSyncFailed', type: 'error' })
      })
  }

  return (
    <div
      className={clsx(styles.item, active && styles.active)}
      onClick={() => {
        selectSession(session.id)
        closeMobileSider()
      }}
    >
      <div className={styles.title}>{displayTitle}</div>
      <div className={styles.action} onClick={(event) => event.stopPropagation()}>
        <Menu
          options={[
            {
              key: 'rename',
              label: t('sessionItemMenuRenameOption'),
              icon: <IconEditOutline16 />,
              onSelect: () => setEditing(true),
            },
            {
              key: 'export',
              label: t('sessionItemMenuExportOption'),
              icon: <IconDownloadOutline16 />,
              onSelect: onExport,
            },
            {
              key: 'sync',
              label: t('sessionItemMenuSyncOption'),
              icon: <IconRefreshOutline16 />,
              onSelect: onSync,
            },
            {
              key: 'delete',
              label: t('delete'),
              icon: <IconTrashOutline16 />,
              danger: true,
              onSelect: onDelete,
            },
          ]}
        >
          {({ toggle }) => (
            <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
          )}
        </Menu>
      </div>
    </div>
  )
})
