import {
  DEFAULT_REMINDER_SOUND,
  isReminderSoundId,
  type ReminderSoundId,
} from './reminders/ringtones'
import type { TodoDateStrategy } from './todos/todoStore'

export type FontScale = 's' | 'm' | 'l' | 'xl'

/** Top-level modules that can be chosen as the launch page. */
export type StartTab = 'chat' | 'notes' | 'todos' | 'diary' | 'contacts'

/**
 * Which time field decides the day file a new todo is written into. An
 * explicitly picked 归属日期 always beats the strategy. The union itself lives
 * with the todo model (`todos/todoStore`) so the stored value and the rule
 * that reads it cannot drift apart.
 */
export type { TodoDateStrategy }

/** How a filled reminder / deadline reveals its clear control. */
export type TimeClearStyle = 'inline' | 'swipe'

export const START_TAB_OPTIONS: Array<{ key: StartTab; label: string }> = [
  { key: 'notes', label: '笔记' },
  { key: 'chat', label: '对话' },
  { key: 'todos', label: '待办' },
  { key: 'diary', label: '日记' },
  { key: 'contacts', label: '人脉' },
]

export interface AppPrefs {
  /** Local-only display name; never leaves the device. */
  displayName: string
  /** Module shown when the app launches; defaults to notes. */
  startTab: StartTab
  /** Master switch for due reminders (todos). */
  remindersEnabled: boolean
  /** Ringtone played when a todo reminder fires. */
  reminderSound: ReminderSoundId
  /**
   * Keep ringing on silent / do-not-disturb devices until the user dismisses
   * the alarm. Only meaningful while reminder notifications are enabled.
   */
  forceReminder: boolean
  /** UI type scale; rem-based styles follow the root font size. */
  fontScale: FontScale
  /** Percent offset (-range..+range) applied on top of the selected tier. */
  fontFine: number
  /**
   * 是否在日历上标出"没写日记"的日子。默认关闭：漏写一天不该变成压力，
   * 只有用户主动打开才用红点提醒。
   */
  markMissedDiary: boolean
  /** 新建待办的归属日期默认跟着哪个时间字段。 */
  todoDateStrategy: TodoDateStrategy
  /** 已设置的提醒/截止时间用什么方式清除。 */
  timeClearStyle: TimeClearStyle
}

export const MAX_DISPLAY_NAME_LENGTH = 24

/**
 * 归属日期策略。`auto` 按「截止 > 提醒 > 创建」逐级取值，是产品默认；
 * 其余三项把某个字段钉死，缺该字段时回落到创建日期。
 */
export const TODO_DATE_STRATEGY_OPTIONS: Array<{ key: TodoDateStrategy; label: string }> = [
  { key: 'auto', label: '自动' },
  { key: 'due', label: '截止日期' },
  { key: 'remind', label: '提醒日期' },
  { key: 'creation', label: '创建日期' },
]

/** `inline` 直接暴露清除图标；`swipe` 在时间按钮上左滑才出现。 */
export const TIME_CLEAR_STYLE_OPTIONS: Array<{ key: TimeClearStyle; label: string }> = [
  { key: 'inline', label: '右侧图标' },
  { key: 'swipe', label: '左滑显示' },
]

/**
 * Tier ratios keep a visible gap (~10-12%) between neighbours, so every chip
 * click changes the rendered size at a glance instead of inching by 1-2%.
 */
export const FONT_SCALE_OPTIONS: Array<{ key: FontScale; label: string; ratio: number }> = [
  { key: 's', label: 'S', ratio: 0.9 },
  { key: 'm', label: 'M', ratio: 1 },
  { key: 'l', label: 'L', ratio: 1.12 },
  { key: 'xl', label: 'XL', ratio: 1.25 },
]

/** Fine-tune bounds in percent, applied around the selected tier. */
export const FONT_FINE_RANGE = 6

/** Defaults stored by older builds; map them to their nearest new tier. */
const LEGACY_FONT_SCALES: Record<string, FontScale> = {
  standard: 'm',
  large: 'l',
  extra: 'xl',
}

export const DEFAULT_APP_PREFS: AppPrefs = {
  displayName: '本机用户',
  startTab: 'notes',
  remindersEnabled: true,
  reminderSound: DEFAULT_REMINDER_SOUND,
  forceReminder: false,
  fontScale: 'm',
  fontFine: 0,
  markMissedDiary: false,
  todoDateStrategy: 'auto',
  timeClearStyle: 'inline',
}

const STORAGE_KEY = 'notes:app-prefs'

function sanitizeDisplayName(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_APP_PREFS.displayName
  const name = value.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
  return name || DEFAULT_APP_PREFS.displayName
}

function isFontScale(value: unknown): value is FontScale {
  return FONT_SCALE_OPTIONS.some((option) => option.key === value)
}

function isStartTab(value: unknown): value is StartTab {
  return START_TAB_OPTIONS.some((option) => option.key === value)
}

function isTodoDateStrategy(value: unknown): value is TodoDateStrategy {
  return TODO_DATE_STRATEGY_OPTIONS.some((option) => option.key === value)
}

function isTimeClearStyle(value: unknown): value is TimeClearStyle {
  return TIME_CLEAR_STYLE_OPTIONS.some((option) => option.key === value)
}

/** Accept current tier keys and migrate the three legacy names in place. */
function sanitizeFontScale(value: unknown): FontScale {
  if (isFontScale(value)) return value
  if (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(LEGACY_FONT_SCALES, value)
  ) {
    return LEGACY_FONT_SCALES[value]
  }
  return DEFAULT_APP_PREFS.fontScale
}

function sanitizeFontFine(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(-FONT_FINE_RANGE, Math.min(FONT_FINE_RANGE, Math.round(value)))
}

/** Parse persisted preferences; unknown or malformed fields fall back to defaults. */
export function parseAppPrefs(raw: string | null): AppPrefs {
  let data: unknown = null
  try {
    data = raw ? JSON.parse(raw) : null
  } catch {
    data = null
  }
  const record = (data && typeof data === 'object' ? data : {}) as Partial<AppPrefs>
  return {
    displayName: sanitizeDisplayName(record.displayName),
    startTab: isStartTab(record.startTab) ? record.startTab : DEFAULT_APP_PREFS.startTab,
    remindersEnabled:
      typeof record.remindersEnabled === 'boolean'
        ? record.remindersEnabled
        : DEFAULT_APP_PREFS.remindersEnabled,
    reminderSound: isReminderSoundId(record.reminderSound)
      ? record.reminderSound
      : DEFAULT_APP_PREFS.reminderSound,
    forceReminder:
      typeof record.forceReminder === 'boolean'
        ? record.forceReminder
        : DEFAULT_APP_PREFS.forceReminder,
    fontScale: sanitizeFontScale(record.fontScale),
    fontFine: sanitizeFontFine(record.fontFine),
    markMissedDiary:
      typeof record.markMissedDiary === 'boolean'
        ? record.markMissedDiary
        : DEFAULT_APP_PREFS.markMissedDiary,
    todoDateStrategy: isTodoDateStrategy(record.todoDateStrategy)
      ? record.todoDateStrategy
      : DEFAULT_APP_PREFS.todoDateStrategy,
    timeClearStyle: isTimeClearStyle(record.timeClearStyle)
      ? record.timeClearStyle
      : DEFAULT_APP_PREFS.timeClearStyle,
  }
}

let cached: AppPrefs | null = null
const listeners = new Set<() => void>()

export function getAppPrefs(): AppPrefs {
  if (!cached) cached = parseAppPrefs(localStorage.getItem(STORAGE_KEY))
  return cached
}

function fontRatio(scale: FontScale): number {
  return FONT_SCALE_OPTIONS.find((option) => option.key === scale)?.ratio ?? 1
}

/** Effective ratio: tier ratio plus the fine offset, e.g. 1.12 * 1.02. */
function effectiveFontRatio(prefs: AppPrefs): number {
  return fontRatio(prefs.fontScale) * (1 + prefs.fontFine / 100)
}

/** Apply the type scale to the root element so rem-based UI follows it. */
export function applyFontScale(prefs: AppPrefs = getAppPrefs()): void {
  const ratio = Number(effectiveFontRatio(prefs).toFixed(4))
  document.documentElement.style.setProperty('--font-scale', String(ratio))
  document.documentElement.dataset.fontScale = prefs.fontScale
}

/**
 * Persist a partial update, refresh the type scale when needed, and notify
 * subscribers so every settings row reflects the new value immediately.
 */
export function setAppPrefs(patch: Partial<AppPrefs>): AppPrefs {
  const current = getAppPrefs()
  const next: AppPrefs = {
    displayName:
      patch.displayName !== undefined
        ? sanitizeDisplayName(patch.displayName)
        : current.displayName,
    startTab: isStartTab(patch.startTab) ? patch.startTab : current.startTab,
    remindersEnabled: patch.remindersEnabled ?? current.remindersEnabled,
    reminderSound: isReminderSoundId(patch.reminderSound)
      ? patch.reminderSound
      : current.reminderSound,
    forceReminder: patch.forceReminder ?? current.forceReminder,
    fontScale: isFontScale(patch.fontScale) ? patch.fontScale : current.fontScale,
    // Match the tier rule: a malformed patch keeps the stored value, while a
    // numeric patch is rounded and clamped into range.
    fontFine:
      typeof patch.fontFine === 'number' ? sanitizeFontFine(patch.fontFine) : current.fontFine,
    markMissedDiary: patch.markMissedDiary ?? current.markMissedDiary,
    todoDateStrategy: isTodoDateStrategy(patch.todoDateStrategy)
      ? patch.todoDateStrategy
      : current.todoDateStrategy,
    timeClearStyle: isTimeClearStyle(patch.timeClearStyle)
      ? patch.timeClearStyle
      : current.timeClearStyle,
  }
  cached = next
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  if (patch.fontScale !== undefined || patch.fontFine !== undefined) applyFontScale(next)
  for (const listener of listeners) listener()
  return next
}

export function subscribeAppPrefs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
