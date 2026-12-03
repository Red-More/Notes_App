// Runs before the first paint so the launch screen and the app agree on the
// light/dark background. Mirrors getStoredTheme + applyTheme in src/theme.ts:
// 'system' — and any unknown or missing value — follows the OS preference.
;(function () {
  try {
    var stored = localStorage.getItem('notes:theme')
    var theme =
      stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system'
    var dark =
      theme === 'dark' ||
      (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    if (dark) {
      document.documentElement.dataset.theme = 'dark'
    } else {
      delete document.documentElement.dataset.theme
    }
  } catch {
    // Storage blocked: the default light styles still apply.
  }
})()
