import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api, docApi } from '../../api'
import { dateStr, formatDueLabel, friendlyError, monthStr, parseDbTime } from '../../utils'
import { getAppPrefs, subscribeAppPrefs } from '../../appPrefs'
import type { Note, Todo } from '../../types'
import { toast } from '../../toast'
import {
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconCheck,
  IconSettings,
} from '../../components/Icons'
import PageHeader from '../../components/PageHeader'
import FAB from '../../components/FAB'
import TodoEditor from '../../components/TodoEditor'

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

/**
 * The instant a todo "lands on": deadline, else reminder, else its day file.
 *
 * Deadline and reminder stay independent values and neither one moves the
 * entry, so a pure task (no deadline, no reminder) still belongs to a day
 * through 归属日期 — otherwise it would vanish from every diary page while
 * existing in a day file.
 */
function anchorStamp(t: Todo): string {
  return t.dueDate ?? t.remindAt ?? t.date ?? ''
}

interface Props {
  isActive: boolean
  version: number
  onOpenSettings: () => void
  /** Opens the shared note editor bound to this diary day (lazy-created). */
  onOpenDiary: (date: string, noteId: number | null) => void
}

export default function DiaryPage({ isActive, version, onOpenSettings, onOpenDiary }: Props) {
  const [viewMonth, setViewMonth] = useState(() => new Date())
  const [selectedDate, setSelectedDate] = useState(() => dateStr(new Date()))
  const [entry, setEntry] = useState<Note | null>(null)
  const [todos, setTodos] = useState<Todo[]>([])
  /** Days of the viewed month that already have a diary (calendar dot). */
  const [diaryDates, setDiaryDates] = useState<Set<string>>(new Set())
  const [editTodo, setEditTodo] = useState<Todo | null>(null)
  const [createTodoOpen, setCreateTodoOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  // 未写日记的红点默认关闭，只在用户到设置里主动打开后才出现。
  const prefs = useSyncExternalStore(subscribeAppPrefs, getAppPrefs, getAppPrefs)

  const scrollRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    try {
      const [diaryEntry, todoList, monthDocs] = await Promise.all([
        api.getDiary(selectedDate),
        api.listTodos(),
        docApi.list({ kind: 'diary', month: monthStr(viewMonth), includeContent: false }),
      ])
      setEntry(diaryEntry)
      setTodos(todoList)
      setDiaryDates(new Set(monthDocs.map((doc) => (doc.fields.date as string)?.slice(0, 10) ?? doc.updatedAt.slice(0, 10))))
    } catch (e) {
      console.error('加载日记失败', e)
      toast(friendlyError(e))
    } finally {
      setLoading(false)
    }
  }, [selectedDate, viewMonth])

  // Refresh when the tab becomes active again, or after the editor closes.
  useEffect(() => {
    if (isActive) void load()
  }, [isActive, load, version])

  const changeMonth = (delta: number) => {
    setViewMonth((d) => new Date(d.getFullYear(), d.getMonth() + delta, 1))
  }

  const goToday = () => {
    const now = new Date()
    setViewMonth(new Date(now.getFullYear(), now.getMonth(), 1))
    setSelectedDate(dateStr(now))
  }

  // Calendar grid: leading empty cells + all days of the month.
  const days = useMemo(() => {
    const y = viewMonth.getFullYear()
    const m = viewMonth.getMonth()
    const firstWeekday = new Date(y, m, 1).getDay()
    const daysInMonth = new Date(y, m + 1, 0).getDate()
    return Array.from({ length: firstWeekday + daysInMonth }, (_, i) =>
      i < firstWeekday ? null : dateStr(new Date(y, m, i - firstWeekday + 1)),
    )
  }, [viewMonth])

  /** Todos scheduled on the selected day, sorted by time. Deadline wins. */
  const dayTodos = useMemo(() => {
    return todos
      .filter((t) => anchorStamp(t).slice(0, 10) === selectedDate)
      .sort((a, b) => anchorStamp(a).localeCompare(anchorStamp(b)))
  }, [todos, selectedDate])

  /**
   * 日历标记只看"这天还有没做完的待办"：完成的待办不再占一个点，
   * 否则日积月累整月都是标记，提醒就失效了。
   */
  const pendingTodoDates = useMemo(() => {
    const dates = new Set<string>()
    for (const todo of todos) {
      if (todo.isCompleted === 1) continue
      const day = anchorStamp(todo).slice(0, 10)
      if (day) dates.add(day)
    }
    return dates
  }, [todos])

  const today = dateStr(new Date())
  const now = Date.now()

  /**
   * 已过去、且没有日记的日子。只有用户在设置里打开「未写日记提醒」才计算，
   * 默认不标记：漏写一天不应该变成持续的压力来源。
   */
  const missedDiaryDates = useMemo(() => {
    if (!prefs.markMissedDiary) return new Set<string>()
    const dates = new Set<string>()
    for (const day of days) {
      if (!day || day >= today || diaryDates.has(day)) continue
      dates.add(day)
    }
    return dates
  }, [days, today, diaryDates, prefs.markMissedDiary])

  const handleToggle = async (t: Todo) => {
    try {
      await api.toggleTodo(t)
      await load()
    } catch (e) {
      console.error(e)
      toast(friendlyError(e))
    }
  }

  const monthLabel = `${viewMonth.getFullYear()}年${viewMonth.getMonth() + 1}月`
  const dayLabel = `${Number(selectedDate.slice(5, 7))}月${Number(selectedDate.slice(8))}日`
  /** 选中日的完整日期；「今天」只是它的一个标签，不能替它出现在标题里。 */
  const fullDateLabel = `${Number(selectedDate.slice(0, 4))}年${Number(selectedDate.slice(5, 7))}月${Number(selectedDate.slice(8, 10))}日`
  const isToday = selectedDate === today
  /**
   * 翻到别的月份也算离开今天：那时「回到今天」仍是有效动作，
   * 只有选中日与显示月都落在今天时才收起按钮。
   */
  const canJumpToday = !isToday || monthStr(viewMonth) !== today.slice(0, 7)

  return (
    <div className="page">
      <PageHeader
        title="日记"
        actions={[{ icon: <IconSettings size={22} />, label: '设置', onClick: onOpenSettings }]}
      />

      <div style={{ padding: '0 14px' }}>
        <div className="cal-header">
          <button
            type="button"
            className="icon-btn"
            onClick={() => changeMonth(-1)}
            aria-label="上个月"
          >
            <IconChevronLeft size={20} />
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="cal-title">{monthLabel}</span>
            {/* 已经停在今日这一月就没有可跳转的目标，按钮只在偏离今天时出现。 */}
            {canJumpToday && (
              <button type="button" className="chip" onClick={goToday}>
                今天
              </button>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={() => changeMonth(1)}
            aria-label="下个月"
          >
            <IconChevronRight size={20} />
          </button>
        </div>

        <div className="cal-weekdays">
          {WEEKDAYS.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
        <div className="cal-grid">
          {days.map((d, i) => {
            // 有未完成待办 → 实心点；开启「未写日记提醒」后，漏写的日子 → 红点。
            const pending = d ? pendingTodoDates.has(d) : false
            const missed = d ? missedDiaryDates.has(d) : false
            return d ? (
              <button
                key={d}
                type="button"
                className={`cal-cell ${d === today ? 'today' : ''} ${d === selectedDate ? 'selected' : ''}`}
                onClick={() => setSelectedDate(d)}
                aria-label={
                  pending
                    ? `${d}，有未完成待办`
                    : missed
                      ? `${d}，未写日记`
                      : undefined
                }
              >
                {Number(d.slice(8))}
                {pending && <span className="cal-dot" />}
                {!pending && missed && <span className="cal-dot missed" />}
              </button>
            ) : (
              <span key={`empty-${i}`} className="cal-cell empty" />
            )
          })}
        </div>
      </div>

      <div className="page-scroll" ref={scrollRef} style={{ paddingTop: 18 }}>
        <div className="section-title">
          <span>{fullDateLabel}</span>
          {isToday && <span className="date-tag">今天</span>}
          <span className="date-facts">
            · {entry ? '有日记' : '无日记'} · {dayTodos.length} 个待办
          </span>
        </div>
        {loading ? (
          <div className="list-loading">加载中…</div>
        ) : (
          <>
            {/* Diary of the selected day; empty state invites writing one. */}
            {entry ? (
              <div
                className="diary-entry-card"
                onClick={() => onOpenDiary(selectedDate, entry.id)}
              >
                <div className="diary-entry-title">
                  <IconCalendar size={15} />
                  <span>{entry.title}</span>
                </div>
                <div className="diary-entry-preview">
                  {entry.content.trim() ? entry.content.slice(0, 120) : '（空）'}
                </div>
              </div>
            ) : (
              <div
                className="diary-entry-card empty"
                onClick={() => onOpenDiary(selectedDate, null)}
              >
                <div className="diary-entry-title">
                  <IconCalendar size={15} />
                  <span>{dayLabel}还没有日记，点击写一篇</span>
                </div>
              </div>
            )}

            {/* Todos due that day: title, check state, due time, overdue flag. */}
            {dayTodos.length > 0 && (
              <div className="section-title">当日待办 · {dayTodos.length}</div>
            )}
            {dayTodos.map((t) => {
              const overdue =
                t.isCompleted === 0 && t.dueDate != null && parseDbTime(t.dueDate).getTime() < now
              return (
                <div key={t.id} className={`todo-row ${t.isCompleted === 1 ? 'done' : ''}`}>
                  <button
                    type="button"
                    className="todo-check"
                    aria-label="完成"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleToggle(t)
                    }}
                  >
                    {t.isCompleted === 1 && <IconCheck size={14} />}
                  </button>
                  <div className="todo-main" onClick={() => setEditTodo(t)}>
                    <div className="todo-title">{t.title}</div>
                    <div className="todo-meta">
                      {t.dueDate && (
                        <span className={overdue ? 'overdue' : ''}>{formatDueLabel(t.dueDate)}</span>
                      )}
                      {overdue && <span className="overdue-badge">已过期</span>}
                    </div>
                  </div>
                </div>
              )
            })}
            {dayTodos.length === 0 && (
              <div
                className="todo-row virtual-add"
                onClick={() => setCreateTodoOpen(true)}
              >
                <div className="todo-main">
                  <div className="todo-title add-hint">+ 当日待办（归属 {dayLabel}）</div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <FAB
        label={entry ? '编辑日记' : '写日记'}
        onClick={() => onOpenDiary(selectedDate, entry?.id ?? null)}
      />

      {editTodo && (
        <TodoEditor
          todo={editTodo}
          onClose={() => setEditTodo(null)}
          onSaved={load}
        />
      )}
      {createTodoOpen && (
        <TodoEditor
          todo={null}
          // 归属日期就是日历上选中的这天；提醒与截止时间留给用户自己设，
          // 纯任务型待办不该被塞一个默认的 09:00 通知。
          initialDate={selectedDate}
          onClose={() => setCreateTodoOpen(false)}
          onSaved={load}
        />
      )}
    </div>
  )
}
