//! 剪贴板图片读取。
//!
//! 手机输入法常把图片只作为 `content://` URI 放进剪贴板：WebView 的 paste 事件
//! 里既没有 `clipboardData.files`，也读不到字节，长按粘贴因此丢图。Tauri 的
//! clipboard-manager 插件在 Android 上明确不支持 `readImage`，所以这里自己走
//! JNI：`ClipboardManager` → `ClipData.Item.uri` → `ContentResolver`。
//!
//! 分两步是有原因的：取 URI 必须在 UI 线程（`jni_handle().exec` 给的就是它），
//! 但真正打开流、读几 MB 并 base64 编码不能压在 UI 线程上——上游内容提供方
//! 可能很慢。于是 UI 线程只交出 `ContentResolver` 与 `Uri` 的 GlobalRef，
//! 读取在 blocking 线程上 attach 回 JVM 完成。

use serde::Serialize;

/// data URL（`data:image/png;base64,…`）；`None` 表示剪贴板里没有图片。
/// 前端把它交给 `fileFromDataUrl` 还原成 File。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImage {
    pub data_url: String,
}

#[tauri::command]
pub async fn clipboard_image(
    window: tauri::WebviewWindow,
) -> Result<Option<ClipboardImage>, String> {
    #[cfg(target_os = "android")]
    {
        android::read_image(&window).await
    }
    #[cfg(not(target_os = "android"))]
    {
        // 桌面与 iOS 上 paste 事件自带文件，或走浏览器异步剪贴板 API，无需桥接。
        let _ = window;
        Ok(None)
    }
}

#[cfg(target_os = "android")]
mod android {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use tauri::WebviewWindow;

    use super::ClipboardImage;
    use crate::commands::android_jni::{self, ClipboardImageJob};

    /// UI 线程繁忙时不无限等待：当作剪贴板里没有图片。
    const UI_TIMEOUT: Duration = Duration::from_millis(1500);

    static REPORTED: AtomicBool = AtomicBool::new(false);

    pub async fn read_image(window: &WebviewWindow) -> Result<Option<ClipboardImage>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<ClipboardImageJob>>();
        window
            .with_webview(move |webview| {
                webview.jni_handle().exec(move |env, activity, _webview| {
                    let job =
                        android_jni::begin_clipboard_image(env, activity).unwrap_or_else(|e| {
                            if !REPORTED.swap(true, Ordering::Relaxed) {
                                log::warn!("clipboard bridge unavailable: {e}");
                            }
                            None
                        });
                    let _ = tx.send(job);
                })
            })
            .map_err(|e| e.to_string())?;

        let job = match tokio::time::timeout(UI_TIMEOUT, rx).await {
            Ok(Ok(Some(job))) => job,
            // 超时 / 没图片 / 页面已关闭：静默按“读不到”处理，粘贴回落到默认行为。
            _ => return Ok(None),
        };

        // 读流与编码放到 blocking 线程，UI 线程不受上游内容提供方拖累。
        let data = tokio::task::spawn_blocking(move || android_jni::read_clipboard_image(job))
            .await
            .map_err(|e| e.to_string())?;
        Ok(data.map(|data_url| ClipboardImage { data_url }))
    }
}
