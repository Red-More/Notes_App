import { invoke } from '@tauri-apps/api/core'

export type Theme = 'light' | 'dark' | 'system'

const STORAGE_KEY = 'notes:theme'

let media: MediaQueryList | null = null
let listening = false

const systemIsDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches

/**
 * 把当前生效主题的明暗同步给原生系统栏（状态栏/导航栏图标）。
 *
 * Android 主题只跟随系统暗色模式，而应用有自己的 light/dark/system 开关：
 * 系统深色 + 应用浅色时，系统会画白色图标，叠在浅色页面上就表现为
 * “状态栏图标被白色背景盖住”。浏览器预览与测试环境没有该命令，静默忽略。
 */
const syncStatusBarAppearance = (): void => {
  const dark = document.documentElement.dataset.theme === 'dark'
  try {
    void invoke('set_status_bar_appearance', { dark }).catch(() => {})
  } catch {
    // No Tauri runtime (browser preview / unit tests): nothing to sync.
  }
}

const syncFromSystem = () => {
  const html = document.documentElement
  if (systemIsDark()) {
    html.dataset.theme = 'dark'
  } else {
    delete html.dataset.theme
  }
  syncStatusBarAppearance()
}

const onSystemChange = () => syncFromSystem()

const listenSystem = () => {
  if (!media) media = window.matchMedia('(prefers-color-scheme: dark)')
  if (!listening) {
    media.addEventListener('change', onSystemChange)
    listening = true
  }
}

const unlistenSystem = () => {
  if (media && listening) {
    media.removeEventListener('change', onSystemChange)
    listening = false
  }
}

/** Read the persisted theme; fall back to 'system' for missing or invalid values. */
export function getStoredTheme(): Theme {
  const v = localStorage.getItem(STORAGE_KEY)
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'system'
}

/**
 * Apply a theme to <html data-theme>. 'dark' sets the attribute, 'light'
 * removes it (:root defaults to light), and 'system' follows the OS
 * preference, live-updating on changes.
 */
export function applyTheme(theme: Theme): void {
  const html = document.documentElement
  if (theme === 'dark') {
    unlistenSystem()
    html.dataset.theme = 'dark'
    syncStatusBarAppearance()
    return
  }
  if (theme === 'light') {
    unlistenSystem()
    delete html.dataset.theme
    syncStatusBarAppearance()
    return
  }
  listenSystem()
  syncFromSystem()
}

/** Persist the theme choice and apply it immediately. */
export function setStoredTheme(theme: Theme): void {
  localStorage.setItem(STORAGE_KEY, theme)
  applyTheme(theme)
}
