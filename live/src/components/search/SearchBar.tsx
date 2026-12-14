import { useContext, useState, useRef, useEffect, useCallback, useLayoutEffect } from "react"
import { FolderSearch, Search, X, PanelLeftClose } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { SearchModeToggle, type SearchTab } from "./SearchModeToggle"
import { SearchModal } from "./SearchModal"
import { isFindQueryLongEnough, useFindSearch } from "@/hooks/use-find-search"
import { useAuth } from "@/contexts/auth"
import { SearchFolderContext, useSearchInput } from "@/contexts/search-input"
import { uiChromeStore } from "@/stores/ui-chrome"
import { describeRequestError } from "@/lib/request-errors"
import {
  setSearchLoading,
  setSearchResults,
  setSearchError,
  clearSearchFilter,
} from "@/stores/file-search"

export function SearchBar({ currentFolder }: { currentFolder: string }) {
  const { folder, setFolder } = useContext(SearchFolderContext)
  const [query, setQuery] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [tab, setTab] = useState<SearchTab>("files")
  const [isSearching, setIsSearching] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [modalQuery, setModalQuery] = useState("")
  const inputRef = useRef<HTMLInputElement>(null)
  const { register, registerContentSearch } = useSearchInput()
  const { driveId } = useAuth()

  // Register the input ref so the global keyboard shortcut hook can focus it
  // via cmd+k / `/`. The cmd+k listener itself lives in the central registry.
  useEffect(() => {
    register(inputRef.current)
    return () => register(null)
  }, [register])

  // Debounce
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 300)
    return () => clearTimeout(t)
  }, [query])

  // Fuzzy file-name search drives the result list for the Files tab.
  const findResult = useFindSearch(tab === "files" && query === debouncedQuery ? query : "", folder)

  // Hide stale results as soon as the query or drive changes. The debounced
  // request effect below replaces this state with its exact outcome.
  useLayoutEffect(() => {
    if (tab !== "files" || !isFindQueryLongEnough(query)) {
      clearSearchFilter()
      return
    }
    setSearchLoading(query, driveId)
  }, [tab, query, driveId, folder])

  // Files tab: populate the result list from the active search.
  useEffect(() => {
    if (
      tab !== "files" ||
      !isFindQueryLongEnough(debouncedQuery) ||
      debouncedQuery !== query ||
      !driveId
    ) {
      return
    }
    if (findResult.isFetching) {
      setSearchLoading(debouncedQuery, driveId)
      return
    }
    if (findResult.isError) {
      const message = describeRequestError(
        findResult.error,
        "The file search request failed.",
      )
      setSearchError(debouncedQuery, driveId, message)
      return
    }
    if (findResult.isSuccess) {
      const matches = findResult.data.matches.map((m) => m.path)
      setSearchResults(debouncedQuery, driveId, matches, findResult.data.total)
    }
  }, [
    tab,
    query,
    debouncedQuery,
    driveId,
    folder,
    findResult.data,
    findResult.error,
    findResult.isError,
    findResult.isFetching,
    findResult.isSuccess,
  ])

  // Always clear the filter on unmount so the tree returns to normal.
  useEffect(() => {
    return () => clearSearchFilter()
  }, [])

  const handleClear = useCallback(() => {
    setFolder("")
    setQuery("")
    setDebouncedQuery("")
    setIsSearching(false)
    setTab("files")
    clearSearchFilter()
    inputRef.current?.blur()
  }, [setFolder])

  const openSearchModal = useCallback((seed: string) => {
    setModalQuery(seed)
    setModalOpen(true)
  }, [])

  // The tree's "no matches" state offers content search with the same query.
  useEffect(() => {
    registerContentSearch(openSearchModal)
    return () => registerContentSearch(null)
  }, [registerContentSearch, openSearchModal])

  /**
   * Switching to the "Search" tab opens a self-contained modal — full-text
   * / semantic / hybrid search is a different mental mode than browsing the
   * tree, so we surface it as an overlay. On modal close we reset back to
   * the Files tab.
   */
  const handleTabChange = useCallback((next: SearchTab) => {
    if (next === "search") {
      openSearchModal(query)
      // Don't actually switch tab state — keep "files" so when the modal
      // closes we're already where we should be.
    } else {
      setTab(next)
    }
  }, [query, openSearchModal])

  const handleModalOpenChange = useCallback((open: boolean) => {
    setModalOpen(open)
    if (!open) handleClear()
  }, [handleClear])

  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Escape") {
        // Esc blurs the search input. preventDefault stops the browser clearing
        // the field; stopPropagation is kept defensively against any future
        // document-level Esc consumer.
        e.preventDefault()
        e.stopPropagation()
        e.currentTarget.blur()
        return
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        // While typing in Files-mode search, ↓/↑ jump focus into the search
        // results (or the tree when there are none) so the user can step
        // through matches without grabbing the mouse. The list's own handler
        // then takes over.
        if (tab !== "files") return
        const sidebar = e.currentTarget.closest("aside") ?? document
        const results = sidebar.querySelectorAll<HTMLButtonElement>("[data-search-result]")
        const buttons =
          results.length > 0
            ? results
            : sidebar.querySelectorAll<HTMLButtonElement>("[data-tree-path]")
        if (buttons.length === 0) return
        e.preventDefault()
        const target = e.key === "ArrowDown" ? buttons[0] : buttons[buttons.length - 1]
        target?.focus()
        return
      }
      if (e.key === "Enter") {
        e.preventDefault()
        if (e.metaKey || e.ctrlKey) {
          // ⌘↵ → full-text/semantic Search modal seeded with the query.
          openSearchModal(query)
        } else {
          // ↵ → Files tab (filter tree in place). Already the default; this
          // makes the keyboard contract explicit.
          setTab("files")
        }
      }
    },
    [openSearchModal, query, tab],
  )

  return (
    <>
      <div
        className="flex min-h-[72px] flex-col justify-center gap-2 border-b border-sidebar-border px-3 py-2"
        onBlur={(e) => {
          if (!query && !folder && !e.currentTarget.contains(e.relatedTarget)) setIsSearching(false)
        }}
      >
        <div className="flex items-center gap-1">
          <div className="relative flex-1">
            <Search className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <Input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setIsSearching(true)
              }}
              onFocus={() => setIsSearching(true)}
              onKeyDown={handleInputKeyDown}
              placeholder="Search..."
              className="pl-8 pr-12"
            />
            {!query && (
              <Kbd className="absolute right-2 top-1/2 -translate-y-1/2">⌘K</Kbd>
            )}
            {query && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={handleClear}
                      className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
                      aria-label="Clear search"
                    >
                      <X />
                    </Button>
                  }
                />
                <TooltipContent>Clear search</TooltipContent>
              </Tooltip>
            )}
          </div>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => uiChromeStore.setLeft(false)}
                  className="text-muted-foreground"
                  aria-label="Collapse sidebar"
                >
                  <PanelLeftClose />
                </Button>
              }
            />
            <TooltipContent side="bottom">
              Collapse sidebar <Kbd className="ml-1">[</Kbd>
            </TooltipContent>
          </Tooltip>
        </div>
        {(folder || (isSearching && currentFolder)) && (
          <button
            type="button"
            title={folder ? `Search entire drive instead of ${folder}` : `Search in ${currentFolder}`}
            aria-label={folder ? "Search entire drive" : `Search in ${currentFolder}`}
            className="flex min-w-0 items-center gap-1.5 self-start max-w-full rounded-md bg-sidebar-accent px-2 py-1 text-xs hover:bg-accent"
            onClick={() => {
              setFolder(folder ? "" : currentFolder)
              inputRef.current?.focus()
            }}
          >
            <FolderSearch className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{folder ? `In ${folder}` : `Search in ${currentFolder}`}</span>
            {folder && <X className="size-3 shrink-0" />}
          </button>
        )}
        {isSearching && (
          <SearchModeToggle
            tab={tab}
            onTabChange={handleTabChange}
            onClose={handleClear}
          />
        )}
      </div>

      {modalOpen && (
        <SearchModal
          onOpenChange={handleModalOpenChange}
          initialQuery={modalQuery}
          initialFolder={folder}
        />
      )}
    </>
  )
}
