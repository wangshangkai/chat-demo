import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { formatDate } from '../../utils/format.js'
import { selectSession } from '../../services/chat/store.js'
import {
  buildSearchIndex,
  searchIndex,
  type SearchIndex,
  type SearchSessionResult,
} from '../../services/chat/search.js'
import { IconCloseOutline16, IconSearchOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { closeGlobalSearch, navigateToSearchTarget, useGlobalSearch } from './globalSearchState.js'
import styles from './GlobalSearchDialog.module.css'

const highlight = (text: string, query: string): ReactNode => {
  const keyword = query.trim()
  if (!keyword) {
    return text
  }
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'))
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className={styles.mark}>
        {part}
      </mark>
    ) : (
      part
    )
  )
}

const ResultTitle = ({ result, query }: { result: SearchSessionResult; query: string }) => {
  const t = useTranslate()
  return result.title ? <>{highlight(result.title, query)}</> : <>{t('untitledChat')}</>
}

export const GlobalSearchDialog = () => {
  const t = useTranslate()
  const open = useGlobalSearch((state) => state.open)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState<SearchIndex>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [selected, setSelected] = useState(0)
  const resultsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) {
      return
    }
    setQuery('')
    setSelected(0)
    setError(false)
    setLoading(true)
    setIndex([])
    let cancelled = false
    void buildSearchIndex()
      .then((documents) => {
        if (!cancelled) {
          setIndex(documents)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(true)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const results = useMemo(() => searchIndex(index, query), [index, query])

  useEffect(() => {
    setSelected(0)
  }, [query, index])

  useEffect(() => {
    resultsRef.current
      ?.querySelector<HTMLElement>(`[data-search-index="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  if (!open) {
    return null
  }

  const openResult = (result: SearchSessionResult) => {
    navigateToSearchTarget({
      sessionId: result.sessionId,
      messageId: result.snippets[0]?.messageId ?? null,
    })
    selectSession(result.sessionId)
    closeGlobalSearch()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (results.length === 0) {
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setSelected((value) => Math.min(value + 1, results.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setSelected((value) => Math.max(value - 1, 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const result = results[selected]
      if (result) {
        openResult(result)
      }
    }
  }

  const hasQuery = query.trim() !== ''
  return (
    <Modal
      title={t('globalSearchTitle')}
      className={styles.dialog}
      mainClassName={styles.main}
      closable
      onClose={closeGlobalSearch}
    >
      <div className={styles.inputRow}>
        <span className={styles.inputIcon}>
          <IconSearchOutline16 />
        </span>
        <input
          className={styles.input}
          autoFocus
          value={query}
          placeholder={t('globalSearchPlaceholder')}
          aria-label={t('globalSearchTitle')}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {query ? (
          <IconButton
            icon={<IconCloseOutline16 />}
            aria-label={t('globalSearchClear')}
            onClick={() => setQuery('')}
          />
        ) : null}
      </div>
      <div
        ref={resultsRef}
        className={styles.results}
        role="listbox"
        aria-label={t('globalSearchTitle')}
      >
        {loading ? (
          <div className={styles.empty}>{t('globalSearchLoading')}</div>
        ) : error ? (
          <div className={styles.empty}>{t('globalSearchError')}</div>
        ) : results.length === 0 ? (
          <div className={styles.empty}>
            {hasQuery ? t('globalSearchNoResults') : t('globalSearchEmpty')}
          </div>
        ) : (
          <>
            {!hasQuery ? (
              <div className={styles.sectionLabel}>{t('globalSearchRecent')}</div>
            ) : null}
            {results.map((result, position) => (
              <button
                key={result.sessionId}
                type="button"
                role="option"
                aria-selected={position === selected}
                data-search-index={position}
                className={clsx(styles.result, position === selected && styles.selected)}
                onMouseEnter={() => setSelected(position)}
                onClick={() => openResult(result)}
              >
                <div className={styles.resultHeader}>
                  <span className={styles.resultTitle}>
                    <ResultTitle result={result} query={query} />
                  </span>
                  <span className={styles.resultDate}>{formatDate(result.updatedAt)}</span>
                </div>
                {result.snippets.map((snippet) => (
                  <div
                    key={snippet.messageId}
                    className={clsx(styles.snippet, snippet.role === 'user' && styles.userSnippet)}
                  >
                    {highlight(snippet.text, query)}
                  </div>
                ))}
                {result.matchCount > 0 ? (
                  <div className={styles.matchCount}>
                    {t('globalSearchMatchCount', { count: result.matchCount })}
                  </div>
                ) : null}
              </button>
            ))}
          </>
        )}
      </div>
    </Modal>
  )
}
