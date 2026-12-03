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

/// 系统栏与软键盘各占多少高度，单位是**物理像素**（前端按 devicePixelRatio
/// 折成 CSS px）。Android WebView 既不缩视口也不提供 env(safe-area-inset-*)，
/// 所以顶部状态栏和底部导航栏都需要从 WindowInsets 原生读取。
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SafeAreaInsets {
    /// 顶部状态栏（含刘海/挖孔屏）占用高度。
    pub top: i32,
    /// 底部导航栏（三键/手势条）占用高度。
    pub bottom: i32,
    /// 软键盘占用高度；0 表示键盘没弹起。
    pub ime: i32,
}

/// 返回 `None` 表示当前读不到（首次布局未完成，或非 Android 目标），
/// 前端应保留上一次的值而不是清零。
///
/// `timeout_ms` 只给首帧前的预读取用：那时 setup 里的数据库初始化还在阻塞
/// 事件循环，`with_webview` 要等它结束才会被处理，800ms 的轮询上限不够。
#[tauri::command]
pub async fn safe_area_insets(
    window: tauri::WebviewWindow,
    timeout_ms: Option<u64>,
) -> Result<Option<SafeAreaInsets>, String> {
    #[cfg(target_os = "android")]
    {
        android::read(&window, timeout_ms).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (window, timeout_ms);
        Ok(None)
    }
}

/// 让系统栏图标的明暗跟随应用主题（而不是系统主题）。应用有独立的
/// light/dark/system 主题开关，而 Android 主题只按系统暗色模式决定
/// `windowLightStatusBar`：系统深色 + 应用浅色时系统会画白图标，叠在
/// 浅色页面上就表现为“状态栏图标被白色背景盖住”。前端每次主题生效后调用。
#[tauri::command]
pub fn set_status_bar_appearance(window: tauri::WebviewWindow, dark: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android::apply_appearance(&window, dark)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (window, dark);
        Ok(())
    }
}

#[cfg(target_os = "android")]
mod android {
    use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
    use std::time::Duration;

    use tauri::WebviewWindow;

    use super::SafeAreaInsets;
    use crate::commands::android_jni;

    /// 轮询时主线程繁忙不无限等待：这一次当作读不到，前端沿用上一次的值。
    const TIMEOUT: Duration = Duration::from_millis(800);
    /// 首帧前预读取的上限放宽，足以覆盖 setup 里的数据库初始化；仍设上限，
    /// 避免事件循环异常时永远不返回。
    const MAX_TIMEOUT: Duration = Duration::from_secs(10);

    /// 只报告一次读取失败，避免每秒刷日志，又不会让故障彻底静默。
    static REPORTED: AtomicBool = AtomicBool::new(false);
    /// 上一次读到的值，用来把「值变化」记进日志（轮询不该刷屏）。
    static LAST_TOP: AtomicI32 = AtomicI32::new(i32::MIN);
    static LAST_BOTTOM: AtomicI32 = AtomicI32::new(i32::MIN);
    static LAST_IME: AtomicI32 = AtomicI32::new(i32::MIN);

    /// 把应用主题的明暗投递到 UI 线程上的系统栏图标同步（fire-and-forget，
    /// 不需要回传值；失败只影响图标对比度，不值得阻塞调用方）。
    pub fn apply_appearance(window: &WebviewWindow, dark: bool) -> Result<(), String> {
        window
            .with_webview(move |webview| {
                webview.jni_handle().exec(move |env, activity, _webview| {
                    android_jni::set_status_bar_appearance(env, &activity, dark);
                })
            })
            .map_err(|e| e.to_string())
    }

    pub async fn read(
        window: &WebviewWindow,
        timeout_ms: Option<u64>,
    ) -> Result<Option<SafeAreaInsets>, String> {
        let timeout = timeout_ms
            .map(|ms| Duration::from_millis(ms).min(MAX_TIMEOUT))
            .unwrap_or(TIMEOUT);
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<(i32, i32, i32)>>();
        window
            .with_webview(move |webview| {
                // exec 在 WebView 线程（即 UI 线程）上回调，并直接给出 Activity。
                webview.jni_handle().exec(move |env, activity, webview| {
                    // 系统栏透明 + 内容铺满 + WebView 背景透明，任何一步失败
                    // 都会记 warn 日志，不再静默吞异常。
                    android_jni::ensure_edge_to_edge(env, activity, webview);
                    let triple =
                        android_jni::read_insets(env, activity).unwrap_or_else(|e| {
                            if !REPORTED.swap(true, Ordering::Relaxed) {
                                log::warn!("window insets unavailable: {e}");
                            }
                            None
                        });
                    let _ = tx.send(triple);
                })
            })
            .map_err(|e| e.to_string())?;

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Some((top, bottom, ime)))) => {
                if LAST_TOP.swap(top, Ordering::Relaxed) != top {
                    log::info!("safe area top inset: {top}px (physical)");
                }
                if LAST_BOTTOM.swap(bottom, Ordering::Relaxed) != bottom {
                    log::info!("safe area bottom inset: {bottom}px (physical)");
                }
                if LAST_IME.swap(ime, Ordering::Relaxed) != ime {
                    log::info!("keyboard ime inset: {ime}px (physical)");
                }
                Ok(Some(SafeAreaInsets { top, bottom, ime }))
            }
            // 读不到（首次布局未完成 / 超时）：让前端保留上一次的值。
            _ => Ok(None),
        }
    }
}
