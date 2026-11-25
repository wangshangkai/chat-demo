import { useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { checkSyncFiles } from '../../services/chat/backup.js'
import { useChatStore } from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import { isValidSyncFileId, isValidSyncServerUrl } from '../../services/sync/remote.js'
import { IconRefreshOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import { showToast } from '../base/toastState.js'
import styles from './Sider.module.css'

/** 检查服务器上的 <同步ID>_*.zip，只导入本地不存在的会话。 */
export const CheckSyncButton = ({ compact = false }: { compact?: boolean }) => {
  const t = useTranslate()
  const [busy, setBusy] = useState(false)
  const checking = useRef(false)
  const importing = useChatStore((state) => state.importingHistory)
  const disabled = busy || importing

  const run = async () => {
    if (checking.current) {
      return
    }
    const { syncServerUrl, syncFileId } = useSettings.getState()
    if (!isValidSyncServerUrl(syncServerUrl) || !isValidSyncFileId(syncFileId)) {
      showToast({ key: 'syncConfigMissing', type: 'error' })
      return
    }
    checking.current = true
    setBusy(true)
    try {
      const result = await checkSyncFiles({
        serverUrl: syncServerUrl.trim(),
        fileId: syncFileId.trim(),
      })
      if (result.found === 0) {
        showToast({ key: 'checkSyncFilesNothing' })
      } else {
        showToast({
          key: 'checkSyncFilesDone',
          params: {
            found: result.found,
            imported: result.imported,
            skipped: result.skipped,
            failed: result.failed,
          },
        })
      }
    } catch {
      showToast({ key: 'checkSyncFilesFailed', type: 'error' })
    } finally {
      checking.current = false
      setBusy(false)
    }
  }

  if (compact) {
    return (
      <IconButton
        size="m"
        tone="primary"
        icon={<IconRefreshOutline16 />}
        tooltip={t('checkSyncFiles')}
        disabled={disabled}
        onClick={() => void run()}
      />
    )
  }

  return (
    <button
      type="button"
      className={styles.quickAction}
      disabled={disabled}
      onClick={() => void run()}
    >
      <span className={styles.quickActionIcon}>
        <IconRefreshOutline16 />
      </span>
      <span className={styles.quickActionLabel}>
        {busy ? t('checkingSyncFiles') : t('checkSyncFilesShort')}
      </span>
    </button>
  )
}
