//! 系统栏 inset：Android WebView 在 edge-to-edge 下既不缩小视口，也不提供
//! `env(safe-area-inset-*)`，底部 TabBar 会被导航栏 / 手势条压住。这里通过
//! `with_webview().jni_handle()` 在 UI 线程上读真实 `WindowInsets`，交给前端写进
//! `--safe-bottom-native`。
//!
//! 注意不能用 `ndk_context::android_context()`：tao 初始化它时给的是
//! `getApplicationContext()`，那上面没有 `getWindow()`。
//!
//! 桌面目标没有系统栏概念，返回 `null`，前端因此保持 `0px`、布局不变。

use serde::Serialize;

/// 底部系统栏占用的高度，单位是**物理像素**（前端按 devicePixelRatio 折成 CSS px）。
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SafeAreaInsets {
    pub bottom: i32,
}

/// 返回 `None` 表示当前读不到（首次布局未完成，或非 Android 目标），
/// 前端应保留上一次的值而不是清零。
#[tauri::command]
pub async fn safe_area_insets(
    window: tauri::WebviewWindow,
) -> Result<Option<SafeAreaInsets>, String> {
    #[cfg(target_os = "android")]
    {
        android::bottom_inset(&window).await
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

    use jni::errors::Result as JniResult;
    use jni::objects::{JObject, JValue};
    use jni::JNIEnv;
    use tauri::WebviewWindow;

    use super::SafeAreaInsets;

    /// `WindowInsets#getInsets(int)` 自 Android 11 可用。
    const API_GET_INSETS: i32 = 30;
    /// `WindowInsets#getSystemGestureInsets()` 自 Android 10 可用。
    const API_GESTURE_INSETS: i32 = 29;
    /// 主线程繁忙时不无限等待：这一次当作读不到，前端沿用上一次的值。
    const TIMEOUT: Duration = Duration::from_millis(800);

    /// 只报告一次读取失败，避免每秒刷日志，又不会让故障彻底静默。
    static REPORTED: AtomicBool = AtomicBool::new(false);
    /// 上一次读到的值，用来把「值变化」记进日志（每秒一次的轮询不该刷屏）。
    static LAST_BOTTOM: AtomicI32 = AtomicI32::new(i32::MIN);

    pub async fn bottom_inset(
        window: &WebviewWindow,
    ) -> std::result::Result<Option<SafeAreaInsets>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<i32>>();
        window
            .with_webview(move |webview| {
                // exec 在 WebView 线程（即 UI 线程）上回调，并直接给出 Activity。
                webview.jni_handle().exec(move |env, activity, _webview| {
                    let bottom = read(env, activity).unwrap_or_else(|e| {
                        if !REPORTED.swap(true, Ordering::Relaxed) {
                            log::warn!("safe area insets unavailable: {e}");
                        }
                        None
                    });
                    let _ = tx.send(bottom);
                })
            })
            .map_err(|e| e.to_string())?;

        match tokio::time::timeout(TIMEOUT, rx).await {
            Ok(Ok(Some(bottom))) => {
                if LAST_BOTTOM.swap(bottom, Ordering::Relaxed) != bottom {
                    log::info!("safe area bottom inset: {bottom}px (physical)");
                }
                Ok(Some(SafeAreaInsets { bottom }))
            }
            // 读不到（首次布局未完成 / 超时）：让前端保留上一次的值。
            _ => Ok(None),
        }
    }

    /// 底部被系统占用的高度：三键导航栏与手势条是两类 inset，设备只给出其中一种
    /// 的真实高度，两者取大就是 TabBar 必须让出的空间。
    fn read(env: &mut JNIEnv, activity: &JObject) -> JniResult<Option<i32>> {
        let window = env
            .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])?
            .l()?;
        let decor = env
            .call_method(&window, "getDecorView", "()Landroid/view/View;", &[])?
            .l()?;
        // 只读属性，首次布局完成前为 null。
        let insets = env
            .call_method(
                &decor,
                "getRootWindowInsets",
                "()Landroid/view/WindowInsets;",
                &[],
            )?
            .l()?;
        if insets.is_null() {
            return Ok(None);
        }

        let sdk = env
            .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
            .i()?;
        let bottom = if sdk >= API_GET_INSETS {
            // 同一方向上的并集就是各 type 的最大值。
            let mask = env
                .call_static_method(
                    "android/view/WindowInsets$Type",
                    "navigationBars",
                    "()I",
                    &[],
                )?
                .i()?
                | env
                    .call_static_method(
                        "android/view/WindowInsets$Type",
                        "systemGestures",
                        "()I",
                        &[],
                    )?
                    .i()?;
            let bars = env
                .call_method(
                    &insets,
                    "getInsets",
                    "(I)Landroid/graphics/Insets;",
                    &[JValue::Int(mask)],
                )?
                .l()?;
            env.get_field(&bars, "bottom", "I")?.i()?
        } else {
            let nav = env
                .call_method(&insets, "getSystemWindowInsetBottom", "()I", &[])?
                .i()?;
            let gesture = if sdk >= API_GESTURE_INSETS {
                let gesture = env
                    .call_method(
                        &insets,
                        "getSystemGestureInsets",
                        "()Landroid/graphics/Insets;",
                        &[],
                    )?
                    .l()?;
                env.get_field(&gesture, "bottom", "I")?.i()?
            } else {
                0
            };
            nav.max(gesture)
        };
        Ok(Some(bottom.max(0)))
    }
}
