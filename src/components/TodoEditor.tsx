import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { api } from '../api'
import {
  TODO_DATE_STRATEGY_OPTIONS,
  getAppPrefs,
  subscribeAppPrefs,
  type TimeClearStyle,
} from '../appPrefs'
import { dateStr, formatDueLabel, friendlyError } from '../utils'
import type { Todo } from '../types'
import ReminderPicker from './ReminderPicker'
import { REPEAT_OPTIONS, type RepeatValue } from '../todos/repeat'
import { resolveAttributionDate } from '../todos/todoStore'
import { OverlayPortal } from './ui'
import {
  IconCalendar,
  IconClock,
  IconClose,
  IconCollapse,
  IconExpand,
  IconFlag,
} from './Icons'
import { toast } from '../toast'

interface Props {
  /** Existing todo to edit, or null to create one. */
  todo: Todo | null
  /**
   * Pre-filled 归属日期 (`YYYY-MM-DD`) for a new todo. The diary page passes the
   * selected calendar day so a "当日待办" really belongs to that day.
   */
  initialDate?: string | null
  onClose: () => void
  onSaved: () => void | Promise<void>
}

/** Slide distance that uncovers the icon; keep in sync with `.todo-quick-swipe .todo-quick-clear`. */
const CLEAR_W = 40

/**
 * Left-swipe affordance that uncovers a clear button behind a filled time chip.
 *
 * The chip slides, the shell and its button do not: translating the shell would
 * carry the button along and uncover nothing.
 *
 * The gesture is bound natively (not through React) because `touchmove` has to
 * be non-passive to keep the sheet from scrolling sideways, and React registers
 * its synthetic touchmove listeners passively. A release swallows the click
 * the browser still delivers to the chip, and with the button uncovered a tap
 * on the chip only closes the swipe again.
 */
function SwipeClear({ clear, children }: { clear: ReactNode; children: ReactNode }) {
  const shellRef = useRef<HTMLDivElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const openRef = useRef(false)
  const clickGuardUntil = useRef(0)

  const paint = (x: number, animated: boolean) => {
    const el = rowRef.current
    if (!el) return
    el.style.transition = animated ? 'transform 0.18s ease' : 'none'
    el.style.transform = `translateX(${x}px)`
  }

  const settle = (next: boolean) => {
    openRef.current = next
    paint(next ? -CLEAR_W : 0, true)
  }

  useEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    const drag = { startX: 0, startY: 0, dx: 0, sliding: false }

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return
      drag.startX = e.touches[0].clientX
      drag.startY = e.touches[0].clientY
      drag.dx = openRef.current ? -CLEAR_W : 0
      drag.sliding = false
      paint(drag.dx, false)
    }

    const onMove = (e: TouchEvent) => {
      const t = e.touches[0]
      const dx = t.clientX - drag.startX
      const dy = t.clientY - drag.startY
      if (!drag.sliding) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
        // A vertical drag is the sheet scrolling; leave it to the browser.
        if (Math.abs(dy) > Math.abs(dx)) return
        drag.sliding = true
      }
      const base = openRef.current ? -CLEAR_W : 0
      drag.dx = Math.max(-CLEAR_W, Math.min(0, base + dx))
      e.preventDefault()
      paint(drag.dx, false)
    }

    const onEnd = () => {
      if (!drag.sliding) return
      drag.sliding = false
      clickGuardUntil.current = performance.now() + 300
      settle(drag.dx < -CLEAR_W / 2)
    }

    const onClickCapture = (e: MouseEvent) => {
      if (clickGuardUntil.current > performance.now()) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (openRef.current && (e.target as Element).closest('.todo-quick-swipe-row')) {
        e.preventDefault()
        e.stopPropagation()
        settle(false)
      }
    }

    shell.addEventListener('touchstart', onStart, { passive: true })
    shell.addEventListener('touchmove', onMove, { passive: false })
    shell.addEventListener('touchend', onEnd)
    shell.addEventListener('touchcancel', onEnd)
    shell.addEventListener('click', onClickCapture, true)
    return () => {
      shell.removeEventListener('touchstart', onStart)
      shell.removeEventListener('touchmove', onMove)
      shell.removeEventListener('touchend', onEnd)
      shell.removeEventListener('touchcancel', onEnd)
      shell.removeEventListener('click', onClickCapture, true)
    }
    // `paint` / `settle` only touch refs and the DOM, so binding once is enough.
  }, [])

  return (
    <div className="todo-quick-swipe" ref={shellRef}>
      {clear}
      <div className="todo-quick-swipe-row" ref={rowRef}>
        {children}
      </div>
    </div>
  )
}

interface TimeFieldProps {
  icon: ReactNode
  label: string
  /** Extra modifier of the chip itself (`due`). */
  tone: '' | 'due'
  set: boolean
  title: string
  clearLabel: string
  clearStyle: TimeClearStyle
  onPick: () => void
  onClear: () => void
}

/**
 * One time capsule and its clear affordance. The icon always lives INSIDE the
 * capsule's outline: inline pins it to the right end, swipe uncovers it by
 * sliding the label out from under it. With no value set the bare capsule
 * renders — an empty field has nothing to clear.
 */
function TimeField({
  icon,
  label,
  tone,
  set,
  title,
  clearLabel,
  clearStyle,
  onPick,
  onClear,
}: TimeFieldProps) {
  if (!set) {
    return (
      <button type="button" className={`todo-quick-time ${tone}`} onClick={onPick} title={title}>
        {icon}
        <span>{label}</span>
      </button>
    )
  }
  const chip = (
    <button
      type="button"
      className={`todo-quick-time ${tone} set clearable`}
      onClick={onPick}
      title={title}
    >
      {icon}
      <span>{label}</span>
    </button>
  )
  const clear = (
    <button
      type="button"
      className="todo-quick-clear"
      onClick={onClear}
      aria-label={clearLabel}
      title={clearLabel}
    >
      <IconClose size={16} />
    </button>
  )
  return clearStyle === 'swipe' ? (
    <SwipeClear clear={clear}>{chip}</SwipeClear>
  ) : (
    <div className="todo-quick-timerow">
      {chip}
      {clear}
    </div>
  )
}

/**
 * Compact bottom-sheet todo editor: content only. The text doubles as the
 * title, there is no category, and deadline and reminder are two independent
 * values: the deadline only drives the "已过期" badge, the reminder is the only
 * one that notifies. Neither carries a category or a notification for the other.
 * 归属日期 is derived from them (截止 > 提醒 > 创建, per the 通用 setting) and the
 * entry relocates with it, so the day file keeps describing the day the todo
 * belongs to; picking a date by hand overrides that for the current save.
 * No header or close button — tapping the overlay dismisses it.
 */
export default function TodoEditor({ todo, initialDate, onClose, onSaved }: Props) {
  const prefs = useSyncExternalStore(subscribeAppPrefs, getAppPrefs, getAppPrefs)
  const [content, setContent] = useState(todo?.title ?? '')
  const [remind, setRemind] = useState<string | null>(todo?.remindAt ?? null)
  const [due, setDue] = useState<string | null>(todo?.dueDate ?? null)
  const [repeat, setRepeat] = useState<RepeatValue>(
    REPEAT_OPTIONS.some((o) => o.value === todo?.repeat)
      ? (todo?.repeat as RepeatValue)
      : 'none',
  )
  /** Which picker is open; both share the same wheel. */
  const [picker, setPicker] = useState<'remind' | 'due' | null>(null)
  /**
   * Day file. `dayPinned` marks a value the user picked in this sheet; until
   * then the field only reflects the rule, and `initialDate` (the diary page's
   * selected day) is a seed for the rule, not a pin.
   */
  const [day, setDay] = useState(todo?.date ?? '')
  const [dayPinned, setDayPinned] = useState(false)
  const [saving, setSaving] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Elastic height: grow with the content in compact mode (capped), take most
  // of the sheet when expanded via the toggle button.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    if (expanded) {
      el.style.height = '38vh'
    } else {
      el.style.height = 'auto'
      // 1.5x the previous 132px cap, matching the taller default box.
      el.style.height = `${Math.min(el.scrollHeight, 198)}px`
    }
  }, [content, expanded])

  /**
   * Fallback day of the attribution chain: for a new entry the day it was added
   * from (the diary page seeds it, the 待办 page means today); for an existing
   * one its own day file, so clearing every time value leaves it in place.
   */
  const seedDay = todo ? todo.date : initialDate || dateStr(new Date())
  /**
   * Day the entry lands on if nothing was picked by hand. Live, so moving a
   * deadline visibly moves the 归属日期 before anything is saved.
   */
  const autoDay = useMemo(
    () =>
      resolveAttributionDate(
        { dueDate: due, remindAt: remind, strategy: prefs.todoDateStrategy },
        seedDay,
      ),
    [due, remind, prefs.todoDateStrategy, seedDay],
  )
  const timesChanged = due !== (todo?.dueDate ?? null) || remind !== (todo?.remindAt ?? null)
  const shownDay = dayPinned ? day : todo && !timesChanged ? todo.date : autoDay
  /** The accent marks a pending relocation to another day file. */
  const dayChanged = todo ? shownDay !== todo.date : false
  const strategyLabel =
    TODO_DATE_STRATEGY_OPTIONS.find((option) => option.key === prefs.todoDateStrategy)?.label ??
    '自动'

  /** Clearing the reminder also drops the repeat: nothing is left to repeat. */
  const clearRemind = () => {
    setRemind(null)
    setRepeat('none')
  }

  const handleSave = async () => {
    const title = content.trim()
    if (!title) {
      toast('请输入待办内容')
      return
    }
    setSaving(true)
    try {
      if (todo) {
        // One call owns the relocation: the store moves the entry when a deadline
        // or reminder changed and honours `date` when it was picked by hand.
        // Issuing a separate move here would run against a `todo.date` the store
        // has already relocated, and fail to find the entry.
        await api.updateTodo(todo, {
          title,
          remindAt: remind,
          dueDate: due,
          repeat,
          date: dayPinned ? day : null,
          strategy: prefs.todoDateStrategy,
        })
      } else {
        // The field already applied the rule with the right seed day (the diary
        // day or today), so the store writes exactly what the user saw.
        await api.createTodo({
          title,
          remindAt: remind,
          dueDate: due,
          repeat,
          date: shownDay,
          strategy: prefs.todoDateStrategy,
        })
      }
      toast(todo ? '已保存' : '待办已创建')
      await onSaved()
      onClose()
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    // Portal into the overlay layer: inside the pager's transformed stacking
    // context the tabbar would paint over this card and swallow outside taps.
    <OverlayPortal>
      <div className="modal-overlay" onClick={onClose}>
      <div className="todo-quick" onClick={(e) => e.stopPropagation()}>
        <div className="todo-quick-inputwrap">
          <textarea
            ref={inputRef}
            className="todo-quick-input"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="要做的事情…"
            autoFocus
          />
          <button
            type="button"
            className="todo-quick-expand"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? '收起输入框' : '展开输入框'}
          >
            {expanded ? <IconCollapse size={15} /> : <IconExpand size={15} />}
          </button>
        </div>
        <div className="todo-quick-actions">
          <div className="todo-quick-times">
            <TimeField
              icon={<IconClock size={16} />}
              label={remind ? formatDueLabel(remind) : '设置提醒'}
              tone=""
              set={remind !== null}
              title="提醒时间会发送通知"
              clearLabel="清除提醒时间"
              clearStyle={prefs.timeClearStyle}
              onPick={() => setPicker('remind')}
              onClear={clearRemind}
            />
            <TimeField
              icon={<IconFlag size={16} />}
              label={due ? `截止 ${formatDueLabel(due)}` : '设置截止'}
              tone="due"
              set={due !== null}
              title="截止时间只用于标记过期，不会提醒"
              clearLabel="清除截止时间"
              clearStyle={prefs.timeClearStyle}
              onPick={() => setPicker('due')}
              onClear={() => setDue(null)}
            />
          </div>
          <button
            type="button"
            className="todo-quick-save"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {todo ? '保存' : '创建'}
          </button>
        </div>
        <label
          className={`todo-quick-date ${dayChanged ? 'changed' : ''}`}
          title={
            todo
              ? '改截止或提醒时间会把这条待办移到对应日期的文件；在这里手动改选则以所选日期为准'
              : `按「${strategyLabel}」推断，手动改选后以手动为准`
          }
        >
          <span>
            <IconCalendar size={14} /> 归属日期
          </span>
          <input
            type="date"
            value={shownDay}
            onChange={(e) => {
              setDay(e.target.value)
              setDayPinned(true)
            }}
            aria-label="归属日期"
          />
        </label>
      </div>

      {picker && (
        <ReminderPicker
          variant={picker}
          initial={picker === 'due' ? due : remind}
          initialRepeat={repeat}
          onConfirm={(v, rp) => {
            if (picker === 'due') {
              // A deadline is a single timestamp; the repeat belongs to the reminder.
              setDue(v)
            } else {
              setRemind(v)
              setRepeat(rp)
            }
            setPicker(null)
          }}
          onClear={
            picker === 'due'
              ? () => {
                  setDue(null)
                  setPicker(null)
                }
              : () => {
                  clearRemind()
                  setPicker(null)
                }
          }
          onCancel={() => setPicker(null)}
        />
      )}
      </div>
    </OverlayPortal>
  )
}
