import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { save } from '@tauri-apps/plugin-dialog'
import { api, assetApi, docApi } from '../../api'
import {
  bytesToBase64,
  computeKbInset,
  exportTs,
  formatAmPmDateTime,
  formatDateTime,
  fmtVersion,
  friendlyError,
  safeFileName,
  visibleViewportBottom,
} from '../../utils'
import { hasAssetRefs } from '../../assets'
import {
  COMMON_FILE_TYPES,
  baseNameOf,
  exportFileName,
  fileNameError,
  fileNameTypingError,
  fileTypeLabel,
  normalizeExtension,
} from '../../fileTypes'
import type { Doc, NoteVersion } from '../../types'
import { ConfirmDialog, DiffView, Modal } from '../../components/ui'
import TextSelectionMenu from '../../components/TextSelectionMenu'
import type { MenuAnchor, Point } from '../../editor/selectionMenu'
import { toast } from '../../toast'
import { readText } from '@tauri-apps/plugin-clipboard-manager'
import { copyText } from '../../system/clipboard'
import { useEdgeBack } from '../../hooks'
import { usePhysicalBack } from '../../system/backButton'
import { getSaveStrategy } from '../../saveStrategy'
import { getEditorPrefs } from '../../editor/prefs'
import {
  getMermaidEnhance,
  subscribeMermaidEnhance,
} from '../../editor/mermaidPrefs'
import {
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  getLayoutPrefs,
  setLayoutPrefs,
} from '../../editor/layout'
import SplitHandle from '../../components/SplitHandle'
import FolderScopePicker from '../../components/FolderScopePicker'
import ImageZoom from '../../components/ImageZoom'
import { subscribeImageZoom, type ZoomImage } from '../../system/imageZoom'
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
} from '../../components/MarkdownEditor'
import type { MarkdownPreviewHandle } from '../../components/MarkdownPreview'
import {
  IconBack,
  IconCalendar,
  IconCheck,
  IconClock,
  IconClose,
  IconCompare,
  IconExport,
  IconEye,
  IconFolder,
  IconImage,
  IconPlus,
  IconRedo,
  IconRestore,
  IconSave,
  IconTrash,
  IconUndo,
} from '../../components/Icons'

// The preview carries markdown-it, KaTeX and highlight.js; load it only when
// the preview pane is actually shown.
const MarkdownPreview = lazy(() =>
  import('../../components/MarkdownPreview').then((module) => ({
    default: module.MarkdownPreview,
  })),
)

interface Props {
  noteId: number | null
  /** Notes folder for a brand-new note; undefined/null means the default. */
  folderId?: number | null
  /** Which domain document this editor is bound to; diary reuses it verbatim. */
  mode?: 'note' | 'diary'
  /** Target day when `mode` is `diary` and a new scaffold is created. */
  diaryDate?: string
  onBack: () => void
}

type SaveState = 'clean' | 'dirty' | 'saving'

/** Prevent a bar action from stealing focus, so the IME and caret stay put. */
const keepFieldFocus = (e: React.PointerEvent<HTMLButtonElement>) => e.preventDefault()

/** How long a programmatic scroll suppresses the other pane's scroll events. */
const SYNC_GUARD_MS = 160

/** Scroll idle time before a partially collapsed metadata head snaps shut/open. */
const META_SNAP_IDLE_MS = 120

/** Duration of the eased snap that finishes a partially collapsed head. */
const META_SNAP_MS = 220

/** Position/opacity transition of the split panes (kept in sync with index.css). */
const PREVIEW_ANIM_MS = 1500

/** Quick-syntax actions offered by the bar above the soft keyboard. */
type QuickAction =
  | 'heading'
  | 'bold'
  | 'italic'
  | 'list'
  | 'ordered'
  | 'task'
  | 'quote'
  | 'code'
  | 'link'
  | 'image'

const QUICK_ACTIONS: Array<{ action: QuickAction; label: string }> = [
  { action: 'heading', label: '标题' },
  { action: 'bold', label: '加粗' },
  { action: 'italic', label: '斜体' },
  { action: 'list', label: '列表' },
  { action: 'ordered', label: '有序' },
  { action: 'task', label: '待办' },
  { action: 'quote', label: '引用' },
  { action: 'code', label: '代码' },
  { action: 'link', label: '链接' },
  { action: 'image', label: '图片' },
]

/** Space reserved below the editor content so the quick bar never covers text. */
const QUICK_BAR_SPACE = 60

/** Breathing room between the status strip and the keyboard's top edge. */
const TYPE_POPOVER_GAP = 10
/** Even with the keyboard up, the list stays scrollable rather than collapsing. */
const TYPE_POPOVER_MIN_HEIGHT = 150

function hhmm(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Render a document's full frontmatter as read-only YAML lines. */
function docMetaYaml(doc: Doc): string {
  const lines = [
    `kind: ${doc.kind}`,
    `title: ${doc.title}`,
    `created_at: ${doc.createdAt}`,
    `updated_at: ${doc.updatedAt}`,
  ]
  for (const [k, v] of Object.entries(doc.fields)) {
    if (v === null || v === undefined || v === '') continue
    const text =
      typeof v === 'boolean'
        ? v
          ? 'true'
          : 'false'
        : Array.isArray(v)
          ? v.join(', ')
          : String(v)
    lines.push(`${k}: ${text}`)
  }
  return lines.join('\n')
}

export default function NoteEditorPage({
  noteId,
  folderId = null,
  mode = 'note',
  diaryDate,
  onBack,
}: Props) {
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  /** Extension of the backing file, shown in the type picker. */
  const [fileExt, setFileExt] = useState('md')
  /** Storage model: only Markdown documents carry frontmatter. */
  const [fileFormat, setFileFormat] = useState<'markdown' | 'raw'>('markdown')
  const [typeMenuOpen, setTypeMenuOpen] = useState(false)
  const [customExt, setCustomExt] = useState('')
  const [typeError, setTypeError] = useState('')
  /** Keyboard-aware geometry for the open type popover (see its layout effect). */
  const typeBtnRef = useRef<HTMLButtonElement>(null)
  const typePopRef = useRef<HTMLDivElement>(null)
  const extInputRef = useRef<HTMLInputElement>(null)
  const [currentFolderId, setCurrentFolderId] = useState<number | null>(folderId)
  const [currentFolderName, setCurrentFolderName] = useState('')
  const [defaultFolderName, setDefaultFolderName] = useState('默认')
  const [folderMenuOpen, setFolderMenuOpen] = useState(false)
  /** Anchor rect of the folder button, captured when the popover opens. */
  const [folderAnchor, setFolderAnchor] = useState<{ left: number; top: number } | null>(null)
  /** Path / kind / generated frontmatter of the bound doc (empty for new docs). */
  const [docPath, setDocPath] = useState('')
  const [metaYaml, setMetaYaml] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('clean')
  const [dirty, setDirty] = useState(false)
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)
  const [updatedAt, setUpdatedAt] = useState<string | null>(null)
  const [hasNote, setHasNote] = useState(noteId != null)
  const [leaveConfirm, setLeaveConfirm] = useState(false)
  const [strategy] = useState(() => getSaveStrategy())

  // Version states
  const [versionsOpen, setVersionsOpen] = useState(false)
  const [versions, setVersions] = useState<NoteVersion[]>([])
  const [previewVersion, setPreviewVersion] = useState<NoteVersion | null>(null)
  const [compareVersion, setCompareVersion] = useState<NoteVersion | null>(null)
  const [restoreConfirm, setRestoreConfirm] = useState<NoteVersion | null>(null)
  const [deleteVersionConfirm, setDeleteVersionConfirm] = useState<NoteVersion | null>(null)

  const [zoomImage, setZoomImage] = useState<ZoomImage | null>(null)
  /**
   * Long-press text menu. The anchor is captured at open time: the bubble hangs
   * off the selection (or the press point when nothing is selected) and must
   * keep that position even as the selection changes underneath it.
   */
  const [textMenu, setTextMenu] = useState<{ anchor: MenuAnchor; hasSelection: boolean } | null>(
    null,
  )

  // The divider position is persisted, but the preview always starts closed:
  // the editor is the default view and the eye button renders the preview on
  // demand. A closed preview renders the editor at the full 100% share.
  const [splitRatio, setSplitRatio] = useState(() => getLayoutPrefs().ratio)
  /** Editor share currently rendered; 100% while the preview is rolled away. */
  const [renderedRatio, setRenderedRatio] = useState(MAX_SPLIT_RATIO)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewMounted, setPreviewMounted] = useState(false)
  const [previewReady, setPreviewReady] = useState(false)
  const isSplit = previewMounted
  const previewOpenRef = useRef(false)
  const previewCloseTimerRef = useRef(0)
  const previewOpenFramesRef = useRef<number[]>([])

  // Edit mode: the draft is always mounted in place; tapping the title or the
  // body turns the bar on, dismissing the IME turns it off.
  const [editing, setEditing] = useState(false)
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [editorPrefs] = useState(() => getEditorPrefs())
  const mermaidEnhance = useSyncExternalStore(
    subscribeMermaidEnhance,
    getMermaidEnhance,
    getMermaidEnhance,
  )

  // Keyboard-aware viewport state. `visualKbInset` comes from the visual
  // viewport (adjustResize / overlay models); `nativeKbInset` is forwarded by
  // the Android shell because edge-to-edge WebViews don't resize on IME.
  const [visualKbInset, setVisualKbInset] = useState(0)
  const [nativeKbInset, setNativeKbInset] = useState(0)
  const kbInset = Math.max(visualKbInset, nativeKbInset)
  const prevKbInsetRef = useRef(0)

  const noteIdRef = useRef<number | null>(noteId)
  /**
   * Collapsible metadata head: the wrapper is clipped to the live collapse
   * height while the inner block keeps its natural height for measurement.
   */
  const metaWrapRef = useRef<HTMLDivElement>(null)
  const metaInnerRef = useRef<HTMLDivElement>(null)
  const metaHeightRef = useRef(0)
  const metaExpandedRef = useRef(false)
  const [metaExpanded, setMetaExpanded] = useState(false)
  /** Imperative toggle exposed by the collapse controller for the head button. */
  const metaToggleRef = useRef<(() => void) | null>(null)
  const lastSavedRef = useRef<{ title: string; content: string }>({
    title: '',
    content: '',
  })
  /** Avoids repeating the same file-name error for every rejected keystroke. */
  const titleErrorRef = useRef<string | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<MarkdownEditorHandle>(null)
  const previewRef = useRef<MarkdownPreviewHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // The lazy preview reports readiness through this callback ref; the scroll
  // alignment effect waits for it so the first split view starts in sync.
  const attachPreview = useCallback((handle: MarkdownPreviewHandle | null) => {
    previewRef.current = handle
    setPreviewReady(handle != null)
  }, [])

  const editingRef = useRef(false)
  // Scroll-sync guards: while one pane is driven programmatically, ignore the
  // scroll events it emits so the two panes never fight each other.
  const previewSyncIgnoreRef = useRef(0)
  const editorSyncIgnoreRef = useRef(0)

  // Load the bound document plus the root folder label on mount; any VFS doc
  // opens here and new diary days start from the date title.
  useEffect(() => {
    void (async () => {
      try {
        const stats = await api.listFolders()
        setDefaultFolderName(stats.defaultFolderName)
        if (noteIdRef.current != null) {
          // Generic doc load: every kind opens editable, frontmatter stays
          // system-owned and is rendered read-only below the toolbar.
          const doc = await docApi.get(noteIdRef.current)
          // The title input mirrors the file name: show the base name and keep
          // the persisted extension in the dedicated type picker.
          const fileTitle = baseNameOf(doc.path, doc.ext) || doc.title
          setTitle(fileTitle)
          setContent(doc.content)
          setCurrentFolderId(doc.folderId)
          setUpdatedAt(doc.updatedAt)
          setDocPath(doc.path)
          setFileExt(doc.ext ?? '')
          setFileFormat(doc.format === 'raw' ? 'raw' : 'markdown')
          // Raw documents have no frontmatter: never render a YAML panel for them.
          setMetaYaml(doc.format === 'raw' ? '' : docMetaYaml(doc))
          lastSavedRef.current = {
            title: fileTitle,
            content: doc.content,
          }
        } else if (mode === 'diary' && diaryDate) {
          setTitle(diaryDate)
        }
      } catch (e) {
        console.error('加载文档失败', e)
        toast(friendlyError(e))
      }
    })()
  }, [mode, diaryDate])

  // Resolve the display name of the bound folder; the root uses the renameable
  // default label fetched above.
  useEffect(() => {
    if (currentFolderId == null) {
      setCurrentFolderName(defaultFolderName)
      return
    }
    let cancelled = false
    void api
      .folderPath(currentFolderId)
      .then((crumbs) => {
        if (!cancelled) setCurrentFolderName(crumbs[crumbs.length - 1]?.name ?? '')
      })
      .catch(() => {
        if (!cancelled) setCurrentFolderName('')
      })
    return () => {
      cancelled = true
    }
  }, [currentFolderId, defaultFolderName])

  // Skip saving a brand-new note that only contains whitespace.
  const isBlank = !title.trim() && !content.trim()

  // Pictures rendered inside the preview and the CodeMirror widgets ask for the
  // enlarged viewer through a window event (they are outside this React tree).
  useEffect(() => subscribeImageZoom(setZoomImage), [])

  /** Persist current edits; resolves false only when the write failed. */
  const doSave = useCallback(async () => {
    const t = title
    const c = content
    if (t === lastSavedRef.current.title && c === lastSavedRef.current.content) {
      // Nothing to write; fall back to "clean" if a save was pending.
      setSaveState((prev) => (prev === 'saving' ? 'clean' : prev))
      return true
    }
    if (noteIdRef.current == null && isBlank) return true
    const creating = noteIdRef.current == null
    // 日记正文为空时不落盘：空白日记没有内容可记，日历上也不该出现一个空文件。
    if (creating && mode === 'diary' && !c.trim()) return true
    // 新建时若用户始终没改文件名，就用时间戳命名，避免出现一堆 untitled。
    const typed = t.trim()
    const draftTitle =
      creating && !typed ? (mode === 'diary' && diaryDate ? diaryDate : exportTs()) : t
    const nameError = fileNameError(draftTitle, false)
    if (nameError) {
      toast(nameError)
      setSaveState('dirty')
      return false
    }
    setSaveState('saving')
    try {
      if (creating) {
        const note =
          mode === 'diary' && diaryDate
            ? await api.createDiary({ date: diaryDate, title: draftTitle, content: c })
            : await api.createNote({
                title: draftTitle,
                content: c,
                folderId: currentFolderId,
                ext: fileExt,
              })
        noteIdRef.current = note.id
        setHasNote(true)
        setUpdatedAt(note.updatedAt)
        setDocPath(note.path)
        setFileExt(note.ext ?? fileExt)
        setFileFormat(note.format === 'raw' ? 'raw' : 'markdown')
        // 文件名即标题：把后端定下的名字回填到标题框，后续保存才不会再改一次名。
        if (draftTitle !== t) setTitle(draftTitle)
      } else if (mode === 'diary') {
        // `creating` above proved the id is set, but a ref field does not
        // narrow across the branch, so the non-null assertion carries it.
        const receipt = await api.saveDiary({ id: noteIdRef.current!, title: t, content: c })
        setUpdatedAt(receipt.updatedAt)
      } else {
        // Generic save: folderId semantics only apply to notes; other kinds
        // keep their path and system-owned frontmatter untouched.
        const receipt = await api.saveNote({
          id: noteIdRef.current!,
          title: t,
          content: c,
          folderId: currentFolderId,
        })
        setUpdatedAt(receipt.updatedAt)
      }
      // 新建时标题被回填成时间戳，快照要跟着走，否则会一直显示未保存。
      const effectiveTitle = creating ? draftTitle : t
      lastSavedRef.current = { title: effectiveTitle, content: c }
      // The content may have changed again mid-write; reflect that state.
      const stale = content !== c || (!creating && title !== t)
      setDirty(stale)
      setSaveState(stale ? 'dirty' : 'clean')
      setLastSavedAt(Date.now())
      return true
    } catch (e) {
      console.error('保存失败', e)
      setDirty(true)
      setSaveState('dirty')
      toast(friendlyError(e))
      return false
    }
  }, [title, content, isBlank, mode, diaryDate, currentFolderId, fileExt])

  /** Rename the backing file once on blur, never per keystroke. */
  const commitFileName = useCallback(
    async (nextTitle: string, nextExt: string) => {
      if (noteIdRef.current == null) {
        setFileExt(nextExt)
        return true
      }
      // Strip trailing dots/spaces left over from lenient typing validation.
      const fallback = baseNameOf(docPath, fileExt) || 'untitled'
      const typed = nextTitle.trim() || fallback
      const base = typed.replace(/[. ]+$/, '') || 'untitled'
      if (/[. ]$/.test(nextTitle)) {
        // Tell the user why the stored name differs from what was typed.
        toast('已移除文件名结尾的点或空格')
      }
      // Validate the base only: the extension is a separate, validated value.
      const error = fileNameError(base, false)
      if (error) {
        toast(error)
        return false
      }
      if (base === baseNameOf(docPath, fileExt) && nextExt === fileExt) {
        setFileExt(nextExt)
        return true
      }
      try {
        const doc = await api.renameNoteFile(noteIdRef.current, base, nextExt)
        setTitle(base)
        setDocPath(doc.path)
        setFileExt(doc.ext ?? nextExt)
        setUpdatedAt(doc.updatedAt)
        toast('文件名已更新')
        return true
      } catch (e) {
        console.error('重命名失败', e)
        toast(friendlyError(e))
        return false
      }
    },
    [docPath, fileExt],
  )

  const handleTitleChange = (raw: string) => {
    // Typing-time check only: a trailing dot/space is legal mid-entry ("v1."
    // → "v1.2") and gets validated on blur/save instead.
    const error = fileNameTypingError(raw, true)
    if (error) {
      if (titleErrorRef.current !== error) {
        toast(error)
        titleErrorRef.current = error
      }
      return
    }
    titleErrorRef.current = null
    setTitle(raw)
  }

  const applyFileType = async (rawExt: string) => {
    // An empty value is a valid choice: "no extension".
    const parsed = normalizeExtension(rawExt, true)
    if (parsed.error) {
      setTypeError(parsed.error)
      return
    }
    const ok = await commitFileName(title, parsed.ext as string)
    if (ok) {
      setTypeMenuOpen(false)
      setCustomExt('')
      setTypeError('')
    }
  }

  // Close the type popover when the user taps anywhere outside it.
  useEffect(() => {
    if (!typeMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (!target?.closest('.editor-type-wrap')) setTypeMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [typeMenuOpen])

  // Mark edits as unsaved (except for a brand-new blank note).
  useEffect(() => {
    const matches = title === lastSavedRef.current.title && content === lastSavedRef.current.content
    setDirty(!matches)
    setSaveState((prev) => {
      // An in-flight save resolves its own final state on completion.
      if (prev === 'saving') return prev
      return matches ? 'clean' : 'dirty'
    })
  }, [title, content, isBlank])

  // ---- Scroll-driven collapsible metadata head ----
  // The head sits above the title in normal flow and starts fully collapsed.
  // Its height maps 1:1 to the active scroller's offset over the first H px;
  // the rest of the delta passes through to the document. Each scroller gets a
  // matching top inset, so the text stays locked while the head collapses
  // instead of moving at double speed (same idea as useCollapsibleHeader).
  useLayoutEffect(() => {
    const body = bodyRef.current
    const wrap = metaWrapRef.current
    const inner = metaInnerRef.current
    if (!body || !wrap || !inner) return
    // The inner block keeps its natural height while the wrapper is clipped.
    const height = Math.max(0, inner.offsetHeight)
    metaHeightRef.current = height
    if (height <= 0) return

    const reduceMotion =
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const bound = new Set<HTMLElement>()
    let primary: HTMLElement | null = null
    let last: HTMLElement | null = null
    let frame = 0
    let idleTimer = 0
    let animating = false
    let touching = false
    let disposed = false

    /** Paint the head and the scroll inset for one raw scroll offset. */
    const apply = (scroller: HTMLElement, rawTop: number) => {
      const consumed = Math.min(Math.max(0, rawTop), height)
      const progress = 1 - consumed / height
      // The inset cancels the consumed offset so the text does not move twice.
      scroller.style.paddingTop = `${consumed}px`
      // A collapsed head must truly disappear: no height, no hit area.
      wrap.style.height = `${height * progress}px`
      wrap.style.opacity = String(progress)
      wrap.style.pointerEvents = progress > 0 ? 'auto' : 'none'
      const expanded = progress > 0.5
      if (metaExpandedRef.current !== expanded) {
        metaExpandedRef.current = expanded
        setMetaExpanded(expanded)
      }
    }

    const stopSnap = () => {
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      animating = false
    }

    /** Ease-out scroll so a released head never rests between states. */
    const animateTo = (scroller: HTMLElement, target: number) => {
      stopSnap()
      if (reduceMotion || Math.abs(scroller.scrollTop - target) < 1) {
        scroller.scrollTop = target
        // Read back: a short document clamps the offset before the head's full
        // travel, and the painted state must follow the real position.
        apply(scroller, scroller.scrollTop)
        return
      }
      const from = scroller.scrollTop
      const start = performance.now()
      animating = true
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / META_SNAP_MS)
        const eased = 1 - Math.pow(1 - t, 3)
        const value = from + (target - from) * eased
        scroller.scrollTop = value
        apply(scroller, scroller.scrollTop)
        if (t < 1) {
          frame = requestAnimationFrame(step)
        } else {
          frame = 0
          animating = false
        }
      }
      frame = requestAnimationFrame(step)
    }

    const snap = () => {
      if (!last || animating) return
      const top = last.scrollTop
      if (top <= 0 || top >= height) return
      // The head only moves with real scroller offsets, so focusing the title
      // (or the IME / a selection drag) can never collapse it on its own.
      animateTo(last, top < height / 2 ? 0 : height)
    }

    const scheduleSnap = () => {
      if (idleTimer) window.clearTimeout(idleTimer)
      idleTimer = window.setTimeout(() => {
        idleTimer = 0
        snap()
      }, META_SNAP_IDLE_MS)
    }

    const onScroll = (event: Event) => {
      const scroller = event.target
      if (!(scroller instanceof HTMLElement)) return
      last = scroller
      apply(scroller, scroller.scrollTop)
      if (!animating && !touching) scheduleSnap()
    }

    const onTouchStart = () => {
      touching = true
      if (idleTimer) window.clearTimeout(idleTimer)
      idleTimer = 0
      stopSnap()
    }

    const onTouchEnd = () => {
      touching = false
      scheduleSnap()
    }

    const placeCollapsed = (scroller: HTMLElement) => {
      scroller.style.paddingTop = `${height}px`
      scroller.scrollTop = height
      apply(scroller, scroller.scrollTop)
    }

    const bind = (scroller: HTMLElement) => {
      if (bound.has(scroller)) return
      bound.add(scroller)
      if (!primary || !primary.isConnected) primary = scroller
      scroller.style.overflowAnchor = 'none'
      // Reserve the head's travel, so even a short document can scroll it away.
      const content = scroller.querySelector<HTMLElement>('.cm-content')
      if (content) content.style.minHeight = `calc(100% + ${height}px)`
      scroller.addEventListener('scroll', onScroll, { passive: true })
      placeCollapsed(scroller)
      last = scroller
      // CodeMirror may restore its scroll offset right after a doc load; make
      // sure the head still starts collapsed once the layout settles.
      requestAnimationFrame(() => {
        if (!disposed && scroller.scrollTop === 0) placeCollapsed(scroller)
      })
    }

    const toggle = () => {
      const scroller = primary?.isConnected
        ? primary
        : last?.isConnected
          ? last
          : null
      if (!scroller) return
      animateTo(scroller, scroller.scrollTop < height / 2 ? height : 0)
    }
    metaToggleRef.current = toggle

    const bindScrollers = () => {
      // Only the source pane drives the head: the preview pane mounts with its
      // own scroll position (and synced line jumps), which must never pop the
      // metadata head open when the preview button is pressed.
      body.querySelectorAll<HTMLElement>('.cm-scroller').forEach(bind)
    }
    bindScrollers()
    // CodeMirror mounts after this effect; rescan the body for its scroller.
    const observer = new MutationObserver(bindScrollers)
    observer.observe(body, { childList: true, subtree: true })
    body.addEventListener('touchstart', onTouchStart, { passive: true })
    body.addEventListener('touchend', onTouchEnd, { passive: true })
    body.addEventListener('touchcancel', onTouchEnd, { passive: true })
    // Any fresh user gesture takes over from a running snap.
    body.addEventListener('wheel', stopSnap, { passive: true })

    return () => {
      disposed = true
      observer.disconnect()
      body.removeEventListener('touchstart', onTouchStart)
      body.removeEventListener('touchend', onTouchEnd)
      body.removeEventListener('touchcancel', onTouchEnd)
      body.removeEventListener('wheel', stopSnap)
      bound.forEach((scroller) => scroller.removeEventListener('scroll', onScroll))
      if (idleTimer) window.clearTimeout(idleTimer)
      stopSnap()
      metaToggleRef.current = null
    }
  }, [metaYaml, previewVersion])

  // ---- Strategy-driven auto-save ----

  // Real-time: short debounce write after typing stops.
  useEffect(() => {
    if (strategy.key !== 'realtime' || !dirty) return
    const t = setTimeout(() => void doSave(), 1200)
    return () => clearTimeout(t)
  }, [dirty, strategy.key, doSave])

  // Interval: write on the configured cadence.
  useEffect(() => {
    if (strategy.key !== 'interval' || !dirty) return
    const t = setTimeout(() => void doSave(), strategy.intervalMin * 60_000)
    return () => clearTimeout(t)
  }, [dirty, strategy.key, strategy.intervalMin, doSave])

  // Smart: edits only mark unsaved; a periodic fallback flushes them.
  useEffect(() => {
    if (strategy.key !== 'smart' || !dirty) return
    const t = setInterval(() => void doSave(), 30_000)
    return () => clearInterval(t)
  }, [dirty, strategy.key, doSave])

  // Every mode flushes once when the app hides / loses focus / is about to
  // unload, so an abrupt exit cannot lose the latest edits.
  useEffect(() => {
    const flush = () => {
      if (dirty) void doSave()
    }
    const onVisibility = () => {
      if (document.hidden) flush()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', flush)
      window.removeEventListener('pagehide', flush)
    }
  }, [dirty, doSave])

  // Ctrl/Cmd+S always writes immediately.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void doSave()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [doSave])

  // ---- Edit mode: focus-driven enter, IME-driven exit ----

  /** Enter edit mode. Undo history lives in CodeMirror, so nothing is reset. */
  const enterEditing = useCallback(() => {
    if (editingRef.current) return
    editingRef.current = true
    setEditing(true)
    // A keyboard that is still closing belongs to the previous session, so its
    // inset drop must not immediately end the session that just started.
    prevKbInsetRef.current = 0
  }, [])

  /** Leave edit mode without discarding the draft; blurring hides the IME. */
  const exitEditing = useCallback(() => {
    if (!editingRef.current) return
    editingRef.current = false
    setEditing(false)
    titleRef.current?.blur()
    editorRef.current?.blur()
  }, [])

  const handleHistoryChange = useCallback((undoAvailable: boolean, redoAvailable: boolean) => {
    setCanUndo(undoAvailable)
    setCanRedo(redoAvailable)
  }, [])

  const confirmEditing = useCallback(async () => {
    // A failed write keeps the user in edit mode so the draft is not lost.
    if (await doSave()) exitEditing()
  }, [doSave, exitEditing])

  /** Import images as assets and insert Markdown references at the caret. */
  const insertImages = useCallback(async (files: File[]) => {
    for (const file of files) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const asset = await assetApi.import({ data: bytesToBase64(bytes), source: 'note' })
        editorRef.current?.insertAtCursor(`\n![图片](asset:${asset.id})\n`)
      } catch (e) {
        console.error('插入图片失败', e)
        toast(friendlyError(e))
        return
      }
    }
  }, [])

  /** Apply one quick-syntax button from the bar above the keyboard. */
  const handleQuickAction = (action: QuickAction) => {
    const editor = editorRef.current
    switch (action) {
      case 'heading':
        editor?.cycleHeading()
        break
      case 'bold':
        editor?.toggleInline('**')
        break
      case 'italic':
        editor?.toggleInline('*')
        break
      case 'list':
        editor?.toggleLinePrefix('- ')
        break
      case 'ordered':
        editor?.toggleLinePrefix('1. ')
        break
      case 'task':
        editor?.toggleLinePrefix('- [ ] ')
        break
      case 'quote':
        editor?.toggleLinePrefix('> ')
        break
      case 'code':
        editor?.insertAtCursor('```\n\n```', 4)
        break
      case 'link':
        editor?.insertLink()
        break
      case 'image':
        fileInputRef.current?.click()
        break
    }
  }

  // ---- Keyboard-aware editing viewport ----
  // Android edge-to-edge WebViews keep the layout/visual viewport unchanged
  // when the IME appears. MainActivity forwards WindowInsets.ime() in physical
  // pixels; convert it to CSS px and treat it as a keyboard inset.
  useEffect(() => {
    const apply = (px: unknown) => {
      const value = typeof px === 'number' && Number.isFinite(px) ? px : 0
      setNativeKbInset(Math.max(0, value / window.devicePixelRatio))
    }
    const onInset = (e: Event) => apply((e as CustomEvent).detail)
    window.addEventListener('notes-keyboard-inset', onInset)
    // Consume a value emitted before this listener mounted.
    apply((window as unknown as { __notesKbInsetPx?: number }).__notesKbInsetPx)
    return () => window.removeEventListener('notes-keyboard-inset', onInset)
  }, [])

  // On mobile the soft keyboard shrinks the visual viewport; expose its height
  // as bottom inset so the editor content can scroll above the keyboard.
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    // The tallest layout-viewport height observed; in adjustResize mode the
    // keyboard shrinks it, so the delta is that model's keyboard inset.
    let tallInnerHeight = window.innerHeight
    // Only touch-capable environments can raise a soft keyboard; on desktop a
    // window shrink must never be mistaken for an inset.
    const canHaveSoftKeyboard =
      window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0
    const update = () => {
      const inset = computeKbInset(
        tallInnerHeight,
        window.innerHeight,
        vv.height,
        vv.offsetTop,
        canHaveSoftKeyboard,
      )
      if (inset === 0) tallInnerHeight = window.innerHeight
      setVisualKbInset(inset)
    }
    const onOrientationChange = () => {
      // Rotation changes the available height without any keyboard; re-baseline.
      tallInnerHeight = window.innerHeight
      update()
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    // Some webviews never fire visualViewport events when the soft keyboard
    // shows; a window resize is a reliable secondary signal to recompute.
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', onOrientationChange)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', onOrientationChange)
    }
  }, [])

  // A fall back to zero means the user dismissed the IME; edit mode ends with
  // it, so the caret and the edit bar disappear together. CodeMirror handles
  // caret scrolling when the keyboard appears (see MarkdownEditor's kbInset).
  useEffect(() => {
    const wasOpen = prevKbInsetRef.current > 0
    prevKbInsetRef.current = kbInset
    if (wasOpen && kbInset === 0) exitEditing()
  }, [kbInset, exitEditing])

  /**
   * Keeps an open file-type popover out of the keyboard's way.
   *
   * The popover hangs below the status strip with a 60vh cap, so on a phone its
   * last row — the custom-extension input — lands under the IME and is
   * unreachable. The cap is recomputed against the visible bottom (all three
   * keyboard models agree via `visibleViewportBottom`) and a focused input is
   * scrolled into the popover's own scroll box: that is the only viewport that
   * can move it, since `.editor-body` clips absolutely positioned children and
   * never scrolls itself. Written imperatively so the scroll below sees the new
   * height within the same frame.
   */
  useLayoutEffect(() => {
    if (!typeMenuOpen) return
    const pop = typePopRef.current
    const anchor = typeBtnRef.current
    if (!pop || !anchor) return
    const vv = window.visualViewport
    const bottom = visibleViewportBottom(
      window.innerHeight,
      vv?.height ?? window.innerHeight,
      vv?.offsetTop ?? 0,
      nativeKbInset,
    )
    const space =
      bottom -
      anchor.getBoundingClientRect().bottom -
      TYPE_POPOVER_GAP -
      // The keyboard-lifted quick bar owns the strip just above the keyboard.
      (editing ? QUICK_BAR_SPACE : 0)
    // Keep the CSS 60vh ceiling; the keyboard can only ever make it shorter.
    pop.style.maxHeight = `${Math.min(window.innerHeight * 0.6, Math.max(TYPE_POPOVER_MIN_HEIGHT, space))}px`
    const extInput = extInputRef.current
    if (extInput && document.activeElement === extInput) {
      extInput.scrollIntoView({ block: 'nearest' })
    }
    // Both inset states are read live above; either one changing has to re-run
    // this (Android reports through the native bridge, iOS through the visual
    // viewport, adjustResize through neither but still moves `innerHeight`).
  }, [typeMenuOpen, visualKbInset, nativeKbInset, editing])

  const handleBack = async () => {
    if (previewVersion) {
      setPreviewVersion(null)
      return
    }
    if (strategy.key === 'manual' && dirty) {
      setLeaveConfirm(true)
      return
    }
    // Stay on the page when the leave-save fails so edits are not lost.
    if (await doSave()) {
      onBack()
    }
  }

  // Edge swipe and Android back key use the same guarded back path (save /
  // leave-confirm) as the toolbar button.
  useEdgeBack(() => void handleBack())
  usePhysicalBack(() => void handleBack())

  const leaveSaving = async () => {
    // On failure keep the dialog open — the toast explains why.
    if (await doSave()) {
      setLeaveConfirm(false)
      onBack()
    }
  }

  const leaveDiscard = () => {
    setLeaveConfirm(false)
    onBack()
  }

  // ---- Version helpers ----
  const refreshVersions = async () => {
    if (noteIdRef.current == null) return
    setVersions(await api.listVersions(noteIdRef.current))
  }

  const openVersions = async () => {
    if (noteIdRef.current == null) {
      toast('请先输入内容以创建文档')
      return
    }
    setVersionsOpen(true)
    try {
      await refreshVersions()
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const handleRestore = async (v: NoteVersion) => {
    setRestoreConfirm(null)
    try {
      const note = await api.restoreVersion(v.id)
      const fileTitle = baseNameOf(note.path, note.ext) || note.title
      setTitle(fileTitle)
      setContent(note.content)
      setCurrentFolderId(note.folderId)
      setUpdatedAt(note.updatedAt)
      setDocPath(note.path)
      setFileExt(note.ext ?? '')
      setFileFormat(note.format === 'raw' ? 'raw' : 'markdown')
      lastSavedRef.current = { title: fileTitle, content: note.content }
      setDirty(false)
      setSaveState('clean')
      setPreviewVersion(null)
      toast(`已恢复到 ${fmtVersion(v.versionNumber)}`)
      await refreshVersions()
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const handleRestorePrevious = async () => {
    if (noteIdRef.current == null) return
    try {
      const note = await api.restorePreviousRevision(noteIdRef.current)
      const fileTitle = baseNameOf(note.path, note.ext) || note.title
      setTitle(fileTitle)
      setContent(note.content)
      setCurrentFolderId(note.folderId)
      setUpdatedAt(note.updatedAt)
      setDocPath(note.path)
      setFileExt(note.ext ?? '')
      setFileFormat(note.format === 'raw' ? 'raw' : 'markdown')
      lastSavedRef.current = { title: fileTitle, content: note.content }
      setDirty(false)
      setSaveState('clean')
      toast('已恢复上一版')
      await refreshVersions()
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  // ---- Folder selection (notes only; other kinds keep their fixed path) ----
  const openFolderMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    setFolderAnchor({ left: rect.left, top: rect.bottom })
    setFolderMenuOpen(true)
  }

  // Popover placement: clamp to the horizontal viewport and keep it reachable
  // above the bottom edge; the picker itself scrolls past 50vh.
  const folderMenuPos = useMemo(() => {
    if (!folderAnchor) return undefined
    const WIDTH = 300
    const left = Math.min(Math.max(8, folderAnchor.left), window.innerWidth - WIDTH - 8)
    const top = Math.min(folderAnchor.top + 6, window.innerHeight - 160)
    return { left, top, width: WIDTH } as React.CSSProperties
  }, [folderAnchor])

  const handleSelectFolder = async (fid: number | null) => {
    setFolderMenuOpen(false)
    setCurrentFolderId(fid)
    if (noteIdRef.current == null) return
    try {
      // Folder-only change: persist the selection without touching the content.
      const receipt = await api.saveNote({
        id: noteIdRef.current,
        title,
        content,
        folderId: fid,
      })
      setUpdatedAt(receipt.updatedAt)
      lastSavedRef.current = { title, content }
      setDirty(false)
      setSaveState('clean')
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const folderName = currentFolderName || (currentFolderId == null ? defaultFolderName : '')

  /** Loaded doc is a plain note (or a brand-new note) → folder picker applies. */
  const isNoteDoc = mode === 'note' && (!docPath || docPath.startsWith('/life/notes/'))

  const handleCreateVersion = async () => {
    if (noteIdRef.current == null) {
      toast('请先输入内容以创建文档')
      return
    }
    try {
      await api.createVersion(noteIdRef.current)
      await refreshVersions()
      toast('版本已创建')
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  /** Version bodies are not part of the list; fetch one when it is shown. */
  const openVersionPreview = async (v: NoteVersion) => {
    setVersionsOpen(false)
    try {
      setPreviewVersion({ ...v, content: await api.getVersionContent(v.id) })
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const openVersionCompare = async (v: NoteVersion) => {
    try {
      setCompareVersion({ ...v, content: await api.getVersionContent(v.id) })
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const handleDeleteVersion = async (v: NoteVersion) => {
    setDeleteVersionConfirm(null)
    try {
      await api.deleteVersion(v.id)
      toast('版本已删除')
      await refreshVersions()
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const handleExport = async () => {
    if (noteIdRef.current == null) {
      toast('请先保存文档')
      return
    }
    try {
      // Notes with images export as a ZIP so the Markdown and its images stay
      // together. Otherwise the file keeps the document's own name and
      // extension: no `.md` is appended, the case stays as typed, and a
      // document without an extension exports without one.
      const withImages = fileFormat === 'markdown' && hasAssetRefs(content)
      // The exported name mirrors the editor: title + persisted extension. The
      // stored extension is authoritative, so a multi-dot one (`spec.draft`)
      // never gets re-split at the wrong dot. 120 is the document name limit.
      const base = safeFileName(baseNameOf(docPath, fileExt) || title, '未命名', 120)
      const defaultPath = exportFileName(base, fileExt, withImages)
      // Native save dialogs expect one suffix segment; multi-dot extensions
      // (`spec.draft`) keep the default file name but skip the filter.
      const filterable = fileExt && !fileExt.includes('.')
      const path = await save({
        defaultPath,
        filters: withImages
          ? [{ name: 'ZIP（含图片）', extensions: ['zip'] }]
          : filterable
            ? [{ name: fileTypeLabel(fileExt), extensions: [fileExt] }]
            : undefined,
      })
      if (path == null) return
      await api.exportNoteTo({
        noteId: noteIdRef.current,
        destPath: path,
        withAssets: withImages,
      })
      toast(withImages ? '已导出（图片随包）' : '已导出')
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  /** A tap on the editor pane outside the code surface focuses the body. */
  const handleEditorPaneClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.closest('input, textarea, button, a, .cm-editor')) return
    editorRef.current?.focus()
  }

  // ---- Long-press text menu ----
  // A long press (or right click) on the body opens this menu instead of the
  // WebView's own menu, which differs per platform and has no 全选 entry.

  const copySelection = async () => {
    const text = editorRef.current?.selectionText() ?? ''
    if (!text) {
      toast('请先选择要复制的内容')
      return
    }
    const ok = await copyText(text)
    toast(ok ? '已复制' : '复制失败')
  }

  const cutSelection = async () => {
    const text = editorRef.current?.selectionText() ?? ''
    if (!text) {
      toast('请先选择要剪切的内容')
      return
    }
    const ok = await copyText(text)
    if (!ok) {
      toast('剪切失败')
      return
    }
    editorRef.current?.deleteSelection()
    toast('已剪切')
  }

  const pasteText = async () => {
    // The WebView often denies the async clipboard API; the Tauri plugin reads
    // the same clipboard through Rust, so it is the fallback path.
    let text = ''
    let readable = false
    try {
      text = (await navigator.clipboard?.readText?.()) ?? ''
      readable = true
    } catch {
      text = ''
    }
    if (!readable) {
      try {
        text = (await readText()) ?? ''
        readable = true
      } catch {
        text = ''
      }
    }
    if (!readable) {
      // Both readers failed; the native paste shortcut still works, so tell
      // the user instead of silently doing nothing.
      toast('无法读取剪贴板，请使用系统粘贴')
      return
    }
    if (!text) {
      toast('剪贴板为空')
      return
    }
    editorRef.current?.insertAtCursor(text)
  }

  const openTextMenu = (press: Point) => {
    // The menu floats over the text, so it is anchored on the selection when
    // there is one and on the press point otherwise. Both the anchor and the
    // selection state are sampled now: 复制 / 剪切 grey out when nothing is
    // selected, and the bubble must not jump if the selection later changes.
    setTextMenu({
      anchor: editorRef.current?.selectionAnchor(press) ?? {
        left: press.x,
        top: press.y,
        right: press.x,
        bottom: press.y,
      },
      hasSelection: editorRef.current?.hasSelection() ?? false,
    })
  }

  // ---- Layout: preview visibility and divider position ----

  /**
   * Unroll the preview: mount it at 0% and then animate to the remembered
   * divider position over 1.5 seconds. A divider remembered at 100% (preview
   * hidden) opens the full preview instead of staying invisible.
   */
  const openPreview = () => {
    // Only Markdown is rendered; other extensions are edit-only.
    if (fileFormat !== 'markdown') return
    if (previewCloseTimerRef.current) {
      window.clearTimeout(previewCloseTimerRef.current)
      previewCloseTimerRef.current = 0
    }
    previewOpenFramesRef.current.forEach((id) => cancelAnimationFrame(id))
    const target = splitRatio >= MAX_SPLIT_RATIO ? MIN_SPLIT_RATIO : splitRatio
    if (target !== splitRatio) {
      setSplitRatio(target)
      setLayoutPrefs({ ratio: target })
    }
    previewOpenRef.current = true
    setPreviewOpen(true)
    setPreviewMounted(true)
    setRenderedRatio(MAX_SPLIT_RATIO)
    // Let the zero-height pane paint once, then run the 1.5s unroll.
    previewOpenFramesRef.current = [
      requestAnimationFrame(() => {
        previewOpenFramesRef.current = [
          requestAnimationFrame(() => {
            previewOpenFramesRef.current = []
            if (previewOpenRef.current) setRenderedRatio(target)
          }),
        ]
      }),
    ]
  }

  /** Roll the preview back over 1.5 seconds, then unmount it. */
  const closePreview = () => {
    previewOpenFramesRef.current.forEach((id) => cancelAnimationFrame(id))
    previewOpenFramesRef.current = []
    previewOpenRef.current = false
    setPreviewOpen(false)
    setRenderedRatio(MAX_SPLIT_RATIO)
    if (previewCloseTimerRef.current) window.clearTimeout(previewCloseTimerRef.current)
    previewCloseTimerRef.current = window.setTimeout(() => {
      previewCloseTimerRef.current = 0
      setPreviewMounted(false)
    }, PREVIEW_ANIM_MS)
  }

  const togglePreview = () => {
    if (previewOpen) closePreview()
    else openPreview()
  }

  // Switching to a raw document (or renaming one) hides the rendered pane.
  useEffect(() => {
    if (fileFormat !== 'markdown') closePreview()
    // closePreview only touches refs and local state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileFormat])

  /** Live drag update: move the panes without touching localStorage. */
  const handleRatioChange = (ratio: number) => {
    // Grabbing the divider cancels a pending open/close hand-off.
    previewOpenFramesRef.current.forEach((id) => cancelAnimationFrame(id))
    previewOpenFramesRef.current = []
    if (previewCloseTimerRef.current) {
      window.clearTimeout(previewCloseTimerRef.current)
      previewCloseTimerRef.current = 0
    }
    if (!previewOpenRef.current) {
      previewOpenRef.current = true
      setPreviewOpen(true)
    }
    setRenderedRatio(ratio)
  }

  /** Drag / keys finished: remember the divider position for the next session. */
  const handleRatioCommit = (ratio: number) => {
    setRenderedRatio(ratio)
    setSplitRatio(ratio)
    setLayoutPrefs({ ratio })
    // Snapping the divider to the bottom hides the preview entirely, so the
    // state follows: the preview closes (and its toolbar button turns off)
    // instead of staying "open" at zero height.
    if (ratio >= MAX_SPLIT_RATIO) closePreview()
  }

  // Drop pending open frames / close timer when the editor page goes away.
  useEffect(
    () => () => {
      if (previewCloseTimerRef.current) window.clearTimeout(previewCloseTimerRef.current)
      previewOpenFramesRef.current.forEach((id) => cancelAnimationFrame(id))
      previewOpenFramesRef.current = []
    },
    [],
  )

  // ---- Two-way editor <-> preview scroll sync ----
  // Each direction ignores the scroll events emitted by the pane it just
  // drove, so the two surfaces cannot oscillate against each other.
  const handleEditorScroll = (line: number) => {
    if (!isSplit) return
    const now = performance.now()
    if (now < editorSyncIgnoreRef.current) return
    previewSyncIgnoreRef.current = now + SYNC_GUARD_MS
    previewRef.current?.scrollToLine(line)
  }

  const handlePreviewScroll = (line: number) => {
    if (!isSplit) return
    const now = performance.now()
    if (now < previewSyncIgnoreRef.current) return
    editorSyncIgnoreRef.current = now + SYNC_GUARD_MS
    editorRef.current?.scrollToLine(line)
  }

  /** Tapping a preview block reveals its source line without opening the IME. */
  const handlePreviewSourceLine = (line: number) => {
    if (!isSplit) return
    editorRef.current?.revealLine(line)
  }

  // Align a newly opened split preview with the editor's current top line.
  useEffect(() => {
    if (!isSplit || !previewReady) return
    const frame = requestAnimationFrame(() => {
      previewSyncIgnoreRef.current = performance.now() + SYNC_GUARD_MS
      previewRef.current?.scrollToLine(editorRef.current?.getTopLine() ?? 1)
    })
    return () => cancelAnimationFrame(frame)
  }, [isSplit, previewReady])

  const wordCount = content.length
  const wordCountLabel = wordCount.toLocaleString('zh-CN')
  // The status strip only carries the last update time and the live word count.
  const updatedAtLabel = updatedAt ? formatAmPmDateTime(updatedAt) : null

  const statusText =
    saveState === 'saving'
      ? '保存中…'
      : !hasNote
        ? '未创建'
        : saveState === 'dirty'
          ? '未保存'
          : strategy.key === 'interval' && lastSavedAt
            ? `已保存 ${hhmm(lastSavedAt)}`
            : '已保存'

  const statusClass =
    saveState === 'saving' ? 'saving' : saveState === 'dirty' ? 'dirty' : ''

  return (
    <div className="editor-page note-editor-page">
      {editing ? (
        // Edit bar: cancel on the left; undo / redo / confirm grouped right.
        // Pointer-down is default-prevented so taps never steal focus and the
        // IME stays open while the draft is manipulated.
        <div className="editor-topbar edit-topbar">
          <button
            type="button"
            className="edit-bar-btn"
            onClick={exitEditing}
            onPointerDown={keepFieldFocus}
            aria-label="取消编辑"
          >
            <IconClose size={22} />
          </button>
          <div className="edit-bar-actions">
            <button
              type="button"
              className="edit-bar-btn"
              onClick={() => fileInputRef.current?.click()}
              onPointerDown={keepFieldFocus}
              aria-label="插入图片"
            >
              <IconImage size={22} />
            </button>
            <button
              type="button"
              className="edit-bar-btn"
              onClick={() => editorRef.current?.undo()}
              onPointerDown={keepFieldFocus}
              aria-label="撤销"
              disabled={!canUndo}
            >
              <IconUndo size={22} />
            </button>
            <button
              type="button"
              className="edit-bar-btn"
              onClick={() => editorRef.current?.redo()}
              onPointerDown={keepFieldFocus}
              aria-label="恢复撤销"
              disabled={!canRedo}
            >
              <IconRedo size={22} />
            </button>
            <button
              type="button"
              className="edit-bar-btn accent"
              onClick={() => void confirmEditing()}
              onPointerDown={keepFieldFocus}
              aria-label="保存编辑"
            >
              <IconCheck size={22} />
            </button>
          </div>
        </div>
      ) : (
        <div className="editor-topbar">
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleBack()}
            aria-label="返回"
          >
            <IconBack size={22} />
          </button>
          {isNoteDoc ? (
            <button
              type="button"
              className="editor-folder"
              onClick={openFolderMenu}
            >
              <IconFolder size={15} />
              <span>{folderName || '选择文件夹'}</span>
            </button>
          ) : (
            <span className="editor-folder static">
              {mode === 'diary' ? <IconCalendar size={15} /> : <IconFolder size={15} />}
              <span>{mode === 'diary' ? (diaryDate ?? '日记') : docPath || '文档'}</span>
            </span>
          )}
          <span className={`save-status ${statusClass}`}>
            {saveState === 'dirty' && <span className="dirty-dot" />}
            {statusText}
          </span>
          {strategy.key === 'manual' && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => void doSave()}
              aria-label="保存"
              disabled={!dirty}
            >
              <IconSave size={20} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={() => void openVersions()}
            aria-label="历史版本"
          >
            <IconClock size={20} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleExport()}
            aria-label="导出"
          >
            <IconExport size={20} />
          </button>
          {fileFormat === 'markdown' && (
            <button
              type="button"
              className={`icon-btn ${previewOpen ? 'accent' : ''}`}
              onClick={togglePreview}
              aria-label={previewOpen ? '关闭预览' : '打开预览'}
            >
              <IconEye size={20} />
            </button>
          )}
        </div>
      )}

      {previewVersion ? (
        <>
          <div className="preview-banner">
            历史版本预览 · {fmtVersion(previewVersion.versionNumber)}
            {previewVersion.label ? ` · ${previewVersion.label}` : ''}
          </div>
          <div className="preview-content">
            <div className="preview-title">{previewVersion.title || '无标题'}</div>
            <div className="preview-text">{previewVersion.content || '（无内容）'}</div>
          </div>
          <div className="editor-bottombar">
            <span>{previewVersion.content.length} 字</span>
            <button
              type="button"
              className="btn btn-primary"
              style={{ flex: '0 0 auto', padding: '8px 22px' }}
              onClick={() => setRestoreConfirm(previewVersion)}
            >
              恢复版本
            </button>
          </div>
        </>
      ) : (
        <>
          <div
            className="editor-body"
            ref={bodyRef}
            style={
              kbInset
                ? {
                    paddingBottom: `calc(${kbInset}px + var(--safe-bottom) + ${QUICK_BAR_SPACE}px)`,
                  }
                : undefined
            }
          >
            {/* Scroll-collapsible YAML head: in normal flow above the title so
                it can never cover the title or the status line; its height maps
                1:1 to the scrollers' offset and snaps on release. */}
            {metaYaml && (
              <div className="editor-yaml" ref={metaWrapRef} aria-hidden={!metaExpanded}>
                <div className="editor-yaml-inner" ref={metaInnerRef}>
                  <button
                    type="button"
                    className="editor-yaml-head"
                    onClick={() => metaToggleRef.current?.()}
                    aria-expanded={metaExpanded}
                    aria-controls="editor-yaml-body"
                    aria-label="展开或收起元数据"
                    tabIndex={metaExpanded ? 0 : -1}
                  >
                    <span>元数据 · 系统生成（只读）</span>
                    <span className="editor-yaml-arrow">▾</span>
                  </button>
                  <pre className="editor-yaml-body" id="editor-yaml-body">
                    {metaYaml}
                  </pre>
                </div>
              </div>
            )}
            <input
              ref={titleRef}
              className="editor-title-input"
              value={title}
              onChange={(e) => handleTitleChange(e.target.value)}
              onFocus={enterEditing}
              onBlur={() => {
                if (
                  noteIdRef.current != null &&
                  title.trim() &&
                  title !== baseNameOf(docPath, fileExt)
                ) {
                  void commitFileName(title, fileExt)
                }
              }}
              placeholder="文件名"
            />
            {/* Status strip: last update time + live word count + file type. */}
            <div className="editor-meta">
              <span className="editor-meta-item" title="上次更新时间">
                {updatedAtLabel ? `编辑于 ${updatedAtLabel}` : '尚未保存'}
              </span>
              <span className="editor-meta-sep" aria-hidden="true">
                ·
              </span>
              <span className="editor-meta-count" title="正文字数">
                {wordCountLabel} 字
              </span>
              <div className="editor-type-wrap">
                <button
                  type="button"
                  className="editor-type-btn"
                  ref={typeBtnRef}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setTypeMenuOpen((open) => !open)
                    setTypeError('')
                  }}
                  aria-haspopup="menu"
                  aria-expanded={typeMenuOpen}
                >
                  类型：{fileTypeLabel(fileExt)}
                </button>
                {typeMenuOpen && (
                  <div className="type-popover" role="menu" aria-label="文件类型" ref={typePopRef}>
                      <div className="type-popover-title">文件类型</div>
                      {COMMON_FILE_TYPES.map((type) => (
                        <button
                          key={type.ext}
                          type="button"
                          role="menuitem"
                          className={`type-option ${fileExt === type.ext ? 'active' : ''}`}
                          onClick={() => void applyFileType(type.ext)}
                        >
                          <span>{type.label}</span>
                          <span className="type-ext">.{type.ext}</span>
                        </button>
                      ))}
                      {/* Explicit "no extension": the name keeps every dot of its own. */}
                      <button
                        type="button"
                        role="menuitem"
                        className={`type-option ${fileExt === '' ? 'active' : ''}`}
                        onClick={() => void applyFileType('')}
                      >
                        <span>无扩展名</span>
                        <span className="type-ext">—</span>
                      </button>
                      <div className="type-popover-divider" />
                      <div className="type-custom">
                        <input
                          ref={extInputRef}
                          value={customExt}
                          onFocus={(e) => e.currentTarget.scrollIntoView({ block: 'nearest' })}
                          onChange={(e) => {
                            setCustomExt(e.target.value)
                            setTypeError('')
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void applyFileType(customExt)
                            }
                          }}
                          placeholder="自定义扩展名"
                          aria-label="自定义扩展名"
                        />
                        <button type="button" onClick={() => void applyFileType(customExt)}>
                          应用
                        </button>
                      </div>
                      {typeError && <div className="type-error">{typeError}</div>}
                  </div>
                )}
              </div>
            </div>
            <div className={`editor-split${previewMounted ? ' split-active' : ''}`}>
              <div
                className="editor-main"
                style={{
                  flex: `0 0 ${renderedRatio}%`,
                  opacity: renderedRatio <= MIN_SPLIT_RATIO ? 0 : 1,
                }}
                onClick={handleEditorPaneClick}
              >
                <div className="markdown-editor-host" onFocus={enterEditing}>
                  <MarkdownEditor
                    ref={editorRef}
                    value={content}
                    prefs={editorPrefs}
                    kbInset={kbInset}
                    onChange={setContent}
                    onHistoryChange={handleHistoryChange}
                    onScrollLine={handleEditorScroll}
                    onPasteImages={insertImages}
                    onLongPressText={openTextMenu}
                  />
                </div>
              </div>
              {fileFormat === 'markdown' && previewMounted && (
                <>
                  <SplitHandle
                    ratio={renderedRatio}
                    onChange={handleRatioChange}
                    onCommit={handleRatioCommit}
                  />
                  <div
                    className="editor-preview"
                    style={{ opacity: renderedRatio >= MAX_SPLIT_RATIO ? 0 : 1 }}
                    aria-label="Markdown 预览"
                  >
                    <Suspense fallback={<div className="preview-loading">正在加载预览…</div>}>
                      <MarkdownPreview
                        ref={attachPreview}
                        source={content}
                        enhance={mermaidEnhance}
                        onScrollLine={handlePreviewScroll}
                        onSourceLine={handlePreviewSourceLine}
                      />
                    </Suspense>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Quick syntax bar: only while the soft keyboard is up, pinned above it. */}
          {editing && kbInset > 0 && (
            <div
              className="quick-bar"
              style={{ bottom: `calc(${kbInset}px + var(--safe-bottom))` }}
              role="toolbar"
              aria-label="快捷语法"
            >
              {QUICK_ACTIONS.map((item) => (
                <button
                  key={item.action}
                  type="button"
                  className="quick-bar-btn"
                  onClick={() => handleQuickAction(item.action)}
                  onPointerDown={keepFieldFocus}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {/* ---- Unsaved-changes leave interception (manual strategy) ---- */}
      {leaveConfirm && (
        <div className="modal-overlay" onClick={() => setLeaveConfirm(false)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-title">未保存的更改</div>
            <div className="dialog-message">当前文档有未保存的修改，离开前要保存吗？</div>
            <div className="dialog-actions" style={{ flexDirection: 'column' }}>
              <button type="button" className="btn btn-primary" onClick={() => void leaveSaving()}>
                保存并离开
              </button>
              <button type="button" className="btn btn-danger" onClick={leaveDiscard}>
                不保存
              </button>
              <button type="button" className="btn" onClick={() => setLeaveConfirm(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Long-press text menu ---- */}
      {textMenu && (
        <TextSelectionMenu
          anchor={textMenu.anchor}
          onClose={() => setTextMenu(null)}
          items={[
            { label: '全选', onClick: () => editorRef.current?.selectAll() },
            { label: '复制', disabled: !textMenu.hasSelection, onClick: () => void copySelection() },
            { label: '剪切', disabled: !textMenu.hasSelection, onClick: () => void cutSelection() },
            { label: '粘贴', onClick: () => void pasteText() },
          ]}
        />
      )}

      {/* ---- Folder selector popover (notes only) ---- */}
      {folderMenuOpen && folderMenuPos && (
        <FolderScopePicker
          rootLabel="笔记"
          rootPath="/life/notes"
          value={currentFolderId}
          valuePath={currentFolderId == null ? '/life/notes' : undefined}
          onSelect={(scope) => void handleSelectFolder(scope.id)}
          onClose={() => setFolderMenuOpen(false)}
          style={folderMenuPos}
        />
      )}

      {/* ---- Version list ---- */}
      {versionsOpen && (
        <Modal
          title="历史版本"
          onClose={() => setVersionsOpen(false)}
          headerAction={
            <>
              <button
                type="button"
                className="icon-btn accent"
                onClick={() => void handleRestorePrevious()}
                aria-label="恢复上一版"
              >
                <IconRestore size={20} />
              </button>
              <button
                type="button"
                className="icon-btn accent"
                onClick={() => void handleCreateVersion()}
                aria-label="新建版本"
              >
                <IconPlus size={20} />
              </button>
            </>
          }
        >
          {versions.length === 0 && <div className="empty-state">暂无版本</div>}
          {versions.length > 0 && (
            <div className="settings-note">
              仅可删除最新版本；中间版本参与 diff 链，删除会破坏历史回放。
            </div>
          )}
          {versions.map((v) => (
            <div key={v.id} className="version-item">
              <div
                className="version-main"
                onClick={() => void openVersionPreview(v)}
              >
                <div className="version-head">
                  <span className="version-no">{fmtVersion(v.versionNumber)}</span>
                  {v.label && <span className="version-label">{v.label}</span>}
                </div>
                <div className="version-title">{v.title || '无标题'}</div>
                <div className="version-time">{formatDateTime(v.createdAt)}</div>
              </div>
              <div className="version-actions">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="预览"
                  onClick={() => void openVersionPreview(v)}
                >
                  <IconEye size={18} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="恢复"
                  onClick={() => setRestoreConfirm(v)}
                >
                  <IconRestore size={18} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="对比"
                  onClick={() => void openVersionCompare(v)}
                >
                  <IconCompare size={18} />
                </button>
                {v.id === versions[0]?.id && v.versionNumber > 1 && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="删除版本"
                    onClick={() => setDeleteVersionConfirm(v)}
                  >
                    <IconTrash size={18} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </Modal>
      )}

      {/* ---- Version compare ---- */}
      {compareVersion && (
        <Modal
          title={`版本对比 · ${fmtVersion(compareVersion.versionNumber)} → 当前`}
          onClose={() => setCompareVersion(null)}
        >
          <DiffView oldText={compareVersion.content} newText={content} />
        </Modal>
      )}

      {/* Hidden picker: selected images become assets referenced by id. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          void insertImages(files)
        }}
      />

      {/* Full-screen viewer for a tapped note picture. */}
      {zoomImage && <ImageZoom image={zoomImage} onClose={() => setZoomImage(null)} />}

      {restoreConfirm && (
        <ConfirmDialog
          title="恢复版本"
          message={`确定要恢复到 ${fmtVersion(restoreConfirm.versionNumber)} 吗？当前内容将被覆盖，并自动创建一个"恢复自"版本。`}
          confirmText="恢复"
          onConfirm={() => void handleRestore(restoreConfirm)}
          onCancel={() => setRestoreConfirm(null)}
        />
      )}

      {deleteVersionConfirm && (
        <ConfirmDialog
          title="删除版本"
          message={`确定要删除 ${fmtVersion(deleteVersionConfirm.versionNumber)} 这个版本吗？仅最新版本可删除，此操作不可撤销。`}
          confirmText="删除"
          danger
          onConfirm={() => void handleDeleteVersion(deleteVersionConfirm)}
          onCancel={() => setDeleteVersionConfirm(null)}
        />
      )}


    </div>
  )
}
