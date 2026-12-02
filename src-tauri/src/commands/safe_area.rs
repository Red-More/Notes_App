//! 系统栏与键盘 inset：Android WebView 在 edge-to-edge 下既不缩小视口，也不提供
//! `env(safe-area-inset-*)`，底部 TabBar 会被导航栏 / 手势条压住；软键盘弹起时
//! 视口同样不动，所以贴底的输入区也感受不到遮挡。这里通过
//! `with_webview().jni_handle()` 在 UI 线程上读真实 `WindowInsets`，交给前端写进
//! `--safe-bottom-native` 与 `notes-keyboard-inset`。
//!
//! edge-to-edge 本身也在这里申请（见 `android_jni::ensure_edge_to_edge`）：以前
//! 由手写的 `MainActivity.kt` 调 `enableEdgeToEdge()`，而 `gen/android` 被
//! gitignore，换机器重新 `tauri android init` 就会丢掉那行 Kotlin。
//!
//! 注意不能用 `ndk_context::android_context()`：tao 初始化它时给的是
//! `getApplicationContext()`，那上面没有 `getWindow()`。
//!
//! 桌面目标没有系统栏与软键盘 inset 的概念，返回 `null`，前端因此保持 `0px`、
//! 布局不变。

use serde::Serialize;

/// 底部系统栏与软键盘各占多少高度，单位是**物理像素**（前端按 devicePixelRatio
/// 折成 CSS px）。
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SafeAreaInsets {
    pub bottom: i32,
    /// 软键盘占用高度；0 表示键盘没弹起。
    pub ime: i32,
}

/// 返回 `None` 表示当前读不到（首次布局未完成，或非 Android 目标），
/// 前端应保留上一次的值而不是清零。
#[tauri::command]
pub async fn safe_area_insets(
    window: tauri::WebviewWindow,
) -> Result<Option<SafeAreaInsets>, String> {
    #[cfg(target_os = "android")]
    {
        android::read(&window).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = window;
        Ok(None)
    }
}

#[cfg(target_os = "android")]
mod android {
    use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
    use std::time::Duration;

    use tauri::WebviewWindow;

    use super::SafeAreaInsets;
    use crate::commands::android_jni;

    /// 主线程繁忙时不无限等待：这一次当作读不到，前端沿用上一次的值。
    const TIMEOUT: Duration = Duration::from_millis(800);

    /// 只报告一次读取失败，避免每秒刷日志，又不会让故障彻底静默。
    static REPORTED: AtomicBool = AtomicBool::new(false);
    /// 上一次读到的值，用来把「值变化」记进日志（轮询不该刷屏）。
    static LAST_BOTTOM: AtomicI32 = AtomicI32::new(i32::MIN);
    static LAST_IME: AtomicI32 = AtomicI32::new(i32::MIN);

    pub async fn read(window: &WebviewWindow) -> Result<Option<SafeAreaInsets>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<(i32, i32)>>();
        window
            .with_webview(move |webview| {
                // exec 在 WebView 线程（即 UI 线程）上回调，并直接给出 Activity。
                webview.jni_handle().exec(move |env, activity, _webview| {
                    // 顺带将 edge-to-edge 申请上；内部有 once 标记，不会重复执行。
                    android_jni::ensure_edge_to_edge(env, activity);
                    let pair =
                        android_jni::read_bottom_and_ime(env, activity).unwrap_or_else(|e| {
                            if !REPORTED.swap(true, Ordering::Relaxed) {
                                log::warn!("window insets unavailable: {e}");
                            }
                            None
                        });
                    let _ = tx.send(pair);
                })
            })
            .map_err(|e| e.to_string())?;

        match tokio::time::timeout(TIMEOUT, rx).await {
            Ok(Ok(Some((bottom, ime)))) => {
                if LAST_BOTTOM.swap(bottom, Ordering::Relaxed) != bottom {
                    log::info!("safe area bottom inset: {bottom}px (physical)");
                }
                if LAST_IME.swap(ime, Ordering::Relaxed) != ime {
                    log::info!("keyboard ime inset: {ime}px (physical)");
                }
                Ok(Some(SafeAreaInsets { bottom, ime }))
            }
            // 读不到（首次布局未完成 / 超时）：让前端保留上一次的值。
            _ => Ok(None),
        }
    }
}
