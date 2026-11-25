import { create } from 'zustand'

type GlobalSearchState = {
  open: boolean
}

export const useGlobalSearch = create<GlobalSearchState>(() => ({ open: false }))

export const openGlobalSearch = () => useGlobalSearch.setState({ open: true })
export const closeGlobalSearch = () => useGlobalSearch.setState({ open: false })

export type SearchNavigationTarget = {
  sessionId: string
  messageId: string | null
}

export const useSearchNavigation = create<{ target: SearchNavigationTarget | null }>(() => ({
  target: null,
}))

export const navigateToSearchTarget = (target: SearchNavigationTarget) =>
  useSearchNavigation.setState({ target })

export const clearSearchNavigation = () => useSearchNavigation.setState({ target: null })
