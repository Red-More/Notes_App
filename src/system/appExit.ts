/**
 * Native application exit.
 *
 * A WebView cannot close its own host (`window.close()` is inert on Android),
 * so the consent gate's "退出应用" has to hand the decision to Rust. The
 * `exit_app` command calls `AppHandle::exit`, which runs the ExitRequested
 * handlers instead of killing the process outright.
 */

import { invoke } from '@tauri-apps/api/core'

/**
 * Ask the native app to terminate. Resolves `false` when there is no native
 * host (browser preview) or the command is unavailable, so the caller can say
 * so instead of leaving the user staring at an unresponsive button.
 */
export async function exitApp(): Promise<boolean> {
  try {
    await invoke('exit_app')
    return true
  } catch {
    return false
  }
}
