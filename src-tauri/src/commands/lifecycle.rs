//! 应用生命周期命令。
//!
//! 首屏协议同意页在用户拒绝时必须能真正退出应用：WebView 里没有任何可行的
//! 关闭宿主窗口的手段（Android 上 `window.close()` 是空操作），所以这个动作
//! 只能回到 Rust 侧执行。

/// 退出应用。
///
/// 走 `AppHandle::exit` 而不是 `std::process::exit`：前者会派发 ExitRequested
/// 事件，让数据库等资源的收尾逻辑有机会执行。
#[tauri::command]
pub fn exit_app(app: tauri::AppHandle) {
    log::info!("application exit requested by the frontend");
    app.exit(0);
}
