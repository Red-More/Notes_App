//! Android JNI 原语：edge-to-edge、系统栏/键盘 inset 与剪贴板图片。
//!
//! 全部走 `JNIEnv`，不改 `gen/android` 下生成的 Kotlin（那个目录被 gitignore，
//! 换机器 `tauri android init` 会重新生成，任何写进去的代码都会静默丢失）。
//!
//! 调用方只负责把闭包投递到 UI 线程（`with_webview().jni_handle().exec`）；
//! 这里每个函数的第一个参数都是 `&mut JNIEnv`，因此可以脱离 Tauri 单独
//! 交叉编译验证（`cargo check --target aarch64-linux-android`）。
//!
//! 注意：任何一次 JNI 调用失败都会在 JVM 里挂着一个 pending exception，
//! 后续调用行为未定义，所以每条可能失败的路径都要 `exception_clear()`。

use base64::Engine;
use jni::errors::Result as JniResult;
use jni::objects::{GlobalRef, JObject, JString, JValue};
use jni::sys::{jboolean, jbyte};
use jni::{JNIEnv, JavaVM};

/// `WindowInsets#getInsets(int)` 与 `WindowInsets.Type` 常量自 Android 11 可用。
const API_INSETS_TYPE: i32 = 30;
/// AndroidX 不可用时的平台兜底：SYSTEM_UI_FLAG_LAYOUT_STABLE (0x100)
/// | LAYOUT_HIDE_NAVIGATION (0x200) | LAYOUT_FULLSCREEN (0x400)。
const LEGACY_LAYOUT_FLAGS: i32 = 0x100 | 0x200 | 0x400;
/// API 30+ `WindowInsetsController#setSystemBarsAppearance` 的浅色图标标志。
const APPEARANCE_LIGHT_STATUS_BARS: i32 = 0x8;
const APPEARANCE_LIGHT_NAVIGATION_BARS: i32 = 0x10;
/// API 30 以下等价的 View 标志位。
const SYSTEM_UI_FLAG_LIGHT_STATUS_BAR: i32 = 0x2000;
const SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR: i32 = 0x10;
/// 剪贴板图片的字节上限（base64 后约 32MB，与 WebView 侧的处理能力相称）。
const MAX_CLIPBOARD_BYTES: usize = 24 * 1024 * 1024;
/// 读一次流的分块大小。
const READ_CHUNK: i32 = 64 * 1024;

/// androidx.core 由 appcompat 传递引入，它的兼容层在 Android 11 以下也能
/// 报出 IME 高度（平台 `WindowInsets.Type.ime()` 要 API 30+）。
const WINDOW_COMPAT: &str = "androidx/core/view/WindowCompat";
const INSETS_COMPAT_TYPE: &str = "androidx/core/view/WindowInsetsCompat$Type";

/// 已成功让内容铺满系统栏就不再重复那一步；系统栏颜色与 WebView 背景每次
/// 都会重设（幂等，且系统可能在 Activity resume / 主题切换时重置）。
static EDGE_TO_EDGE_FITTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 键盘读取失败只记一次日志（轮询频率高，重复告警没有信息量）。
static REPORTED_IME: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 等价于 Kotlin 侧的 `enableEdgeToEdge()`。
///
/// 刻意**不**把 Activity Window 背景设透明：窗口在首帧内容绘制前是可见的，
/// 透明 Window 会露出未绘制的黑色表面（启动黑屏）。保持主题的背景色，页面
/// 绘制后由 HTML 画布盖住它，观感一致。
///
/// 步骤：状态栏透明 → 导航栏透明 → 内容铺满 → WebView 透明。除"铺满"外
/// 每步都幂等、每次都重设。
pub fn ensure_edge_to_edge(env: &mut JNIEnv, activity: &JObject, webview: &JObject) {
    let Ok(window) = env
        .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])
        .and_then(|v| v.l())
    else {
        clear_exception(env);
        log::warn!("ensure_edge_to_edge: Activity.getWindow failed");
        return;
    };

    let mut painted = 0;

    // Step 1+2: 系统栏透明（幂等）。API 35+ 是 no-op。
    for setter in ["setStatusBarColor", "setNavigationBarColor"] {
        if env
            .call_method(&window, setter, "(I)V", &[JValue::Int(0)])
            .is_ok()
        {
            painted += 1;
        } else {
            clear_exception(env);
        }
    }

    // Step 3: 内容铺满到系统栏下。幂等，但只用 once guard 避免无意义的重调。
    if !EDGE_TO_EDGE_FITTED.load(std::sync::atomic::Ordering::Relaxed) {
        let args = [JValue::Object(&window), JValue::Bool(0 as jboolean)];
        let fitted = match env.call_static_method(
            WINDOW_COMPAT,
            "setDecorFitsSystemWindows",
            "(Landroid/view/Window;Z)V",
            &args,
        ) {
            Ok(_) => Some("WindowCompat"),
            Err(_) => {
                clear_exception(env);
                let decor = env
                    .call_method(&window, "getDecorView", "()Landroid/view/View;", &[])
                    .and_then(|v| v.l())
                    .ok();
                let flagged = decor.is_some_and(|decor| {
                    // OR the layout flags into the current set: setSystemUiVisibility
                    // replaces the whole flag set, so a plain overwrite would wipe the
                    // light-status-bar flags installed by the theme / appearance sync.
                    let current = env
                        .call_method(&decor, "getSystemUiVisibility", "()I", &[])
                        .and_then(|v| v.i())
                        .unwrap_or(0);
                    clear_exception(env);
                    env.call_method(
                        &decor,
                        "setSystemUiVisibility",
                        "(I)V",
                        &[JValue::Int(current | LEGACY_LAYOUT_FLAGS)],
                    )
                    .is_ok()
                });
                if !flagged {
                    clear_exception(env);
                }
                flagged.then_some("systemUiVisibility")
            }
        };
        match fitted {
            Some(source) => {
                EDGE_TO_EDGE_FITTED.store(true, std::sync::atomic::Ordering::Relaxed);
                log::info!("edge-to-edge fitted via {source}");
            }
            None => {
                log::warn!("edge-to-edge fit failed: neither WindowCompat nor View flags answered");
            }
        }
    }

    // Step 4: WebView 自身背景透明（幂等，每次都重设）。
    match env.call_method(webview, "setBackgroundColor", "(I)V", &[JValue::Int(0)]) {
        Ok(_) => painted += 1,
        Err(e) => {
            clear_exception(env);
            log::warn!("WebView.setBackgroundColor(0) failed: {e}");
        }
    }

    log::info!("edge-to-edge painted {painted} (2bars+fitted+webview)");
}

/// 在 Tauri 事件循环启动前，把状态栏与导航栏设为透明。
///
/// `with_webview` 与前端命令都排在事件循环上，而 setup 中的数据库初始化会
/// 阻塞事件循环约 1 秒；等它们执行时，窗口早已用 Material3 的默认状态栏
/// 颜色（紫色）画过。这里直接操作 Activity 的 Window，赶在首帧之前生效。
///
/// 调用点必须在 DecorView 创建之前（`run()` 刚进入时满足）：PhoneWindow
/// 会记住 forced 状态栏颜色，generateLayout 时不再套用主题默认值。
pub fn paint_system_bars_transparent_before_first_frame() {
    use tauri::tao::platform::android::prelude::main_android_context;

    let Some(ctx) = main_android_context() else {
        log::warn!("early system bar paint: no android context");
        return;
    };
    // SAFETY: AndroidContext 里的 JavaVM 与 Activity 全局引用由 tao 在
    // Activity onCreate 时注册，生命周期覆盖整个进程。
    let Ok(vm) = (unsafe { jni::JavaVM::from_raw(ctx.java_vm.cast()) }) else {
        log::warn!("early system bar paint: invalid JavaVM");
        return;
    };
    let Ok(mut env) = vm.attach_current_thread_as_daemon() else {
        log::warn!("early system bar paint: thread attach failed");
        return;
    };
    let activity = unsafe { JObject::from_raw(ctx.context_jobject.cast()) };
    let window = match env
        .call_method(&activity, "getWindow", "()Landroid/view/Window;", &[])
        .and_then(|v| v.l())
    {
        Ok(window) => window,
        Err(e) => {
            clear_exception(&mut env);
            log::warn!("early system bar paint: getWindow failed: {e}");
            return;
        }
    };

    let mut painted = 0;
    for setter in ["setStatusBarColor", "setNavigationBarColor"] {
        match env.call_method(&window, setter, "(I)V", &[JValue::Int(0)]) {
            Ok(_) => painted += 1,
            Err(e) => {
                clear_exception(&mut env);
                log::warn!("early system bar paint: {setter} failed: {e}");
            }
        }
    }

    // API 30+ 的 Window.setDecorFitsSystemWindows 只记录字段，ViewRootImpl
    // 尚未创建时不会触碰视图；这样 WebView 从第一次布局起就是 edge-to-edge，
    // 后续不再发生视口变化，也就没有整页上/下位移。API 35+ 系统强制该行为。
    let sdk = env
        .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")
        .and_then(|v| v.i())
        .unwrap_or(0);
    if sdk >= 30 {
        match env.call_method(
            &window,
            "setDecorFitsSystemWindows",
            "(Z)V",
            &[JValue::Bool(0 as jboolean)],
        ) {
            Ok(_) => {
                // 已由 Window 记录并在首次布局时生效，后续 ensure_edge_to_edge
                // 不必再申请一次，避免在首帧之后再触发 relayout。
                EDGE_TO_EDGE_FITTED.store(true, std::sync::atomic::Ordering::Relaxed);
                painted += 1;
            }
            Err(e) => {
                clear_exception(&mut env);
                log::warn!("early system bar paint: setDecorFitsSystemWindows failed: {e}");
            }
        }
    }
    log::info!("early system bar paint: {painted} window attributes applied");
}

/// 让系统栏（状态栏/导航栏）图标的明暗跟随**应用主题**，而不是系统主题。
///
/// Android 主题（values / values-night）只随系统暗色模式切换
/// `windowLightStatusBar`，但应用有自己的 light/dark/system 开关。当系统
/// 深色、应用浅色时，系统会画白图标，叠在浅色页面上就表现为“状态栏图标
/// 被白色背景盖住”。前端在每次主题生效后调用本命令，把真实明暗同步过来。
///
/// API 30+ 走 `WindowInsetsController#setSystemBarsAppearance`；更老的系统
/// 退到 `View#setSystemUiVisibility` 的 LIGHT_*_BAR 标志位。
pub fn set_status_bar_appearance(env: &mut JNIEnv, activity: &JObject, dark: bool) {
    let Ok(window) = env
        .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])
        .and_then(|v| v.l())
    else {
        clear_exception(env);
        log::warn!("set_status_bar_appearance: Activity.getWindow failed");
        return;
    };

    // API 30+: WindowInsetsController 是权威路径，且不受 legacy flag 覆盖影响。
    let controller = env
        .call_method(
            &window,
            "getInsetsController",
            "()Landroid/view/WindowInsetsController;",
            &[],
        )
        .and_then(|v| v.l())
        .ok()
        .filter(|c| !c.is_null());
    if let Some(controller) = controller {
        let mask = APPEARANCE_LIGHT_STATUS_BARS | APPEARANCE_LIGHT_NAVIGATION_BARS;
        // LIGHT_* 置位 = 深色图标，适用于浅色背景；深色主题则清零。
        let appearance = if dark { 0 } else { mask };
        if env
            .call_method(
                &controller,
                "setSystemBarsAppearance",
                "(II)V",
                &[JValue::Int(appearance), JValue::Int(mask)],
            )
            .is_ok()
        {
            log::info!(
                "system bar icons: {} (insets controller)",
                if dark { "light" } else { "dark" }
            );
            return;
        }
        clear_exception(env);
    } else {
        clear_exception(env);
    }

    // API 30 以下：legacy View 标志位。
    let Ok(decor) = env
        .call_method(&window, "getDecorView", "()Landroid/view/View;", &[])
        .and_then(|v| v.l())
    else {
        clear_exception(env);
        return;
    };
    let current = env
        .call_method(&decor, "getSystemUiVisibility", "()I", &[])
        .and_then(|v| v.i())
        .unwrap_or(0);
    clear_exception(env);
    let light = SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
    let flags = if dark { current & !light } else { current | light };
    if env
        .call_method(&decor, "setSystemUiVisibility", "(I)V", &[JValue::Int(flags)])
        .is_ok()
    {
        log::info!(
            "system bar icons: {} (legacy flags)",
            if dark { "light" } else { "dark" }
        );
    } else {
        clear_exception(env);
        log::warn!("set_status_bar_appearance: setSystemUiVisibility failed");
    }
}

/// 顶部状态栏、底部导航栏与键盘各占多少物理像素；`None` 表示当前读不到
/// （首次布局未完成）。
pub fn read_insets(env: &mut JNIEnv, activity: &JObject) -> JniResult<Option<(i32, i32, i32)>> {
    let window = env
        .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])?
        .l()?;
    let decor = env
        .call_method(&window, "getDecorView", "()Landroid/view/View;", &[])?
        .l()?;

    let top = match read_top(env, &decor)? {
        Some(v) => v,
        None => return Ok(None),
    };
    let bottom = match read_bottom(env, &decor)? {
        Some(v) => v,
        None => return Ok(None),
    };
    // 键盘读不到时按 0 处理：那是"没有键盘"，与"读不到系统栏"语义不同。
    let ime = read_ime(env, &decor).unwrap_or_else(|e| {
        clear_exception(env);
        // 键盘 inset 按 120ms 轮询，失败日志只报一次，避免刷满旋转日志。
        if !REPORTED_IME.swap(true, std::sync::atomic::Ordering::Relaxed) {
            log::warn!("ime inset read failed: {e}");
        }
        0
    });
    Ok(Some((top, bottom, ime)))
}

fn clear_exception(env: &mut JNIEnv) {
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
}

/// 装饰视图的根 insets；布局完成前为 null。
fn root_window_insets<'local>(
    env: &mut JNIEnv<'local>,
    decor: &JObject,
) -> JniResult<Option<JObject<'local>>> {
    let insets = env
        .call_method(
            decor,
            "getRootWindowInsets",
            "()Landroid/view/WindowInsets;",
            &[],
        )?
        .l()?;
    if insets.is_null() {
        Ok(None)
    } else {
        Ok(Some(insets))
    }
}

/// 顶部状态栏占用高度（含刘海/挖孔屏 cutout）。
fn read_top(env: &mut JNIEnv, decor: &JObject) -> JniResult<Option<i32>> {
    let Some(insets) = root_window_insets(env, decor)? else {
        return Ok(None);
    };
    let sdk = env
        .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
        .i()?;
    if sdk >= API_INSETS_TYPE {
        let bars = env
            .call_static_method(
                "android/view/WindowInsets$Type",
                "statusBars",
                "()I",
                &[],
            )?
            .i()?;
        let insets_obj = env
            .call_method(
                &insets,
                "getInsets",
                "(I)Landroid/graphics/Insets;",
                &[JValue::Int(bars)],
            )?
            .l()?;
        return Ok(Some(env.get_field(&insets_obj, "top", "I")?.i()?.max(0)));
    }
    Ok(Some(
        env.call_method(&insets, "getSystemWindowInsetTop", "()I", &[])?
            .i()?
            .max(0),
    ))
}

/// 底部被系统占用的高度：三键导航栏与手势条取大。
fn read_bottom(env: &mut JNIEnv, decor: &JObject) -> JniResult<Option<i32>> {
    let Some(insets) = root_window_insets(env, decor)? else {
        return Ok(None);
    };
    let sdk = env
        .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
        .i()?;
    if sdk >= API_INSETS_TYPE {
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
        return Ok(Some(env.get_field(&bars, "bottom", "I")?.i()?.max(0)));
    }
    let nav = env
        .call_method(&insets, "getSystemWindowInsetBottom", "()I", &[])?
        .i()?;
    let gesture = if sdk >= 29 {
        let g = env
            .call_method(
                &insets,
                "getSystemGestureInsets",
                "()Landroid/graphics/Insets;",
                &[],
            )?
            .l()?;
        env.get_field(&g, "bottom", "I")?.i()?
    } else {
        0
    };
    Ok(Some(nav.max(gesture).max(0)))
}

/// 键盘占用高度。AndroidX 兼容层优先（覆盖 API 30 以下）；它缺失或调用出错
/// 时清掉 pending exception 再退到平台 API，而不是把错误直接抛给调用方。
fn read_ime(env: &mut JNIEnv, decor: &JObject) -> JniResult<i32> {
    match read_ime_androidx(env, decor) {
        Ok(Some(px)) => return Ok(px),
        Ok(None) => {}
        Err(e) => {
            clear_exception(env);
            log::debug!("androidx ime inset unavailable: {e}");
        }
    }
    read_ime_platform(env, decor)
}

/// `(Landroid/view/View;)Landroidx/core/view/WindowInsetsCompat;`；类缺失时返回 Err。
fn read_ime_androidx(env: &mut JNIEnv, decor: &JObject) -> JniResult<Option<i32>> {
    let compat = env
        .call_static_method(
            WINDOW_COMPAT,
            "getRootWindowInsets",
            "(Landroid/view/View;)Landroidx/core/view/WindowInsetsCompat;",
            &[JValue::Object(decor)],
        )?
        .l()?;
    if compat.is_null() {
        return Ok(None);
    }
    let mask = env
        .call_static_method(INSETS_COMPAT_TYPE, "ime", "()I", &[])?
        .i()?;
    let insets = env
        .call_method(
            &compat,
            "getInsets",
            "(I)Landroidx/core/graphics/Insets;",
            &[JValue::Int(mask)],
        )?
        .l()?;
    if insets.is_null() {
        return Ok(None);
    }
    Ok(Some(env.get_field(&insets, "bottom", "I")?.i()?.max(0)))
}

fn read_ime_platform(env: &mut JNIEnv, decor: &JObject) -> JniResult<i32> {
    let sdk = env
        .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
        .i()?;
    if sdk < API_INSETS_TYPE {
        return Ok(0);
    }
    let Some(insets) = root_window_insets(env, decor)? else {
        return Ok(0);
    };
    let mask = env
        .call_static_method("android/view/WindowInsets$Type", "ime", "()I", &[])?
        .i()?;
    let ime = env
        .call_method(
            &insets,
            "getInsets",
            "(I)Landroid/graphics/Insets;",
            &[JValue::Int(mask)],
        )?
        .l()?;
    Ok(env.get_field(&ime, "bottom", "I")?.i()?.max(0))
}

/// 一次剪贴板图片读取的待办：UI 线程只负责取到引用，重活留给后台线程。
pub struct ClipboardImageJob {
    vm: JavaVM,
    resolver: GlobalRef,
    uri: GlobalRef,
    description_is_image: bool,
}

/// 在 UI 线程上取 `ContentResolver` 与剪贴条目的 `Uri`。
///
/// 只做常数级的 Binder 调用（拿剪贴数据、取 URI），不读流——IME 截图可能是
/// 几 MB，`openInputStream` 之后的读取会把 UI 线程卡住。
pub fn begin_clipboard_image(
    env: &mut JNIEnv,
    activity: &JObject,
) -> JniResult<Option<ClipboardImageJob>> {
    let service_name = JObject::from(env.new_string("clipboard")?);
    let clipboard = env
        .call_method(
            activity,
            "getSystemService",
            "(Ljava/lang/String;)Ljava/lang/Object;",
            &[JValue::Object(&service_name)],
        )?
        .l()?;
    if clipboard.is_null() {
        return Ok(None);
    }
    let clip = env
        .call_method(
            &clipboard,
            "getPrimaryClip",
            "()Landroid/content/ClipData;",
            &[],
        )?
        .l()?;
    if clip.is_null() {
        return Ok(None);
    }
    let count = env.call_method(&clip, "getItemCount", "()I", &[])?.i()?;
    if count < 1 {
        return Ok(None);
    }
    let item = env
        .call_method(
            &clip,
            "getItemAt",
            "(I)Landroid/content/ClipData$Item;",
            &[JValue::Int(0)],
        )?
        .l()?;
    let uri = env
        .call_method(&item, "getUri", "()Landroid/net/Uri;", &[])?
        .l()?;
    if uri.is_null() {
        // 文字剪贴板与纯 bitmap 条目都没有 URI，没有可读的流。
        return Ok(None);
    }
    // 有流可读时才问描述：纯文本粘贴会在这里提前返回，省掉两次 JNI 调用。
    let description_is_image = match clip_description_is_image(env, &clip) {
        Ok(v) => v,
        Err(e) => {
            clear_exception(env);
            log::warn!("clip description mime unavailable: {e}");
            false
        }
    };
    let resolver = env
        .call_method(
            activity,
            "getContentResolver",
            "()Landroid/content/ContentResolver;",
            &[],
        )?
        .l()?;
    Ok(Some(ClipboardImageJob {
        vm: env.get_java_vm()?,
        resolver: env.new_global_ref(&resolver)?,
        uri: env.new_global_ref(&uri)?,
        description_is_image,
    }))
}

fn clip_description_is_image(env: &mut JNIEnv, clip: &JObject) -> JniResult<bool> {
    let desc = env
        .call_method(
            clip,
            "getDescription",
            "()Landroid/content/ClipDescription;",
            &[],
        )?
        .l()?;
    if desc.is_null() {
        return Ok(false);
    }
    // hasMimeType() 是精确匹配（文档明确不接受通配符），只能逐项按前缀判断。
    let count = env
        .call_method(&desc, "getMimeTypeCount", "()I", &[])?
        .i()?;
    for index in 0..count {
        let mime = env
            .call_method(
                &desc,
                "getMimeType",
                "(I)Ljava/lang/String;",
                &[JValue::Int(index)],
            )?
            .l()?;
        let text: String = env
            .get_string(&JString::from(mime))
            .map(|s| s.into())
            .unwrap_or_default();
        if text.starts_with("image/") {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 后台线程：解析 MIME、读流并编码成 data URL。可安全地在任意线程调用。
pub fn read_clipboard_image(job: ClipboardImageJob) -> Option<String> {
    let mut env = job.vm.attach_current_thread().ok()?;
    let result = read_clipboard_data(&mut env, &job);
    // 任何失败的 JNI 调用都会留下 pending exception，detach 前必须清掉。
    clear_exception(&mut env);
    result
}

fn read_clipboard_data(env: &mut JNIEnv, job: &ClipboardImageJob) -> Option<String> {
    let uri = job.uri.as_ref();
    let mime = resolve_image_mime(env, job, uri)?;
    let stream = env
        .call_method(
            &job.resolver,
            "openInputStream",
            "(Landroid/net/Uri;)Ljava/io/InputStream;",
            &[JValue::Object(uri)],
        )
        .ok()?
        .l()
        .ok()?;
    if stream.is_null() {
        return None;
    }

    let data = read_stream(env, &stream);
    // 读失败时可能带着 pending exception：先清掉再 close，避免后续 JNI 调用未定义。
    clear_exception(env);
    let _ = env.call_method(&stream, "close", "()V", &[]);
    clear_exception(env);

    let data = data?;
    if data.is_empty() {
        return None;
    }
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&data)
    ))
}

/// 内容提供方报出的 MIME；报不出来时信任 UI 线程读到的剪贴描述。
fn resolve_image_mime(env: &mut JNIEnv, job: &ClipboardImageJob, uri: &JObject) -> Option<String> {
    let mime = env
        .call_method(
            &job.resolver,
            "getType",
            "(Landroid/net/Uri;)Ljava/lang/String;",
            &[JValue::Object(uri)],
        )
        .ok()?
        .l()
        .ok()?;
    if mime.is_null() {
        return job.description_is_image.then(|| "image/png".to_string());
    }
    let text: String = env
        .get_string(&JString::from(mime))
        .ok()
        .map(|s| s.into())
        .unwrap_or_default();
    text.starts_with("image/").then_some(text)
}

/// 分块读流。JNI `byte[]` 与中转缓冲只分配一次，避免大图逐块产生 64KB 临时对象；
/// 结束时直接交出累积缓冲，不再整体 clone 一份。
fn read_stream(env: &mut JNIEnv, stream: &JObject) -> Option<Vec<u8>> {
    let chunk = env.new_byte_array(READ_CHUNK).ok()?;
    let mut scratch = vec![0 as jbyte; READ_CHUNK as usize];
    let mut bytes: Vec<u8> = Vec::new();
    loop {
        let read = env
            .call_method(stream, "read", "([B)I", &[JValue::Object(&chunk)])
            .ok()?
            .i()
            .ok()?;
        if read < 0 {
            return Some(bytes);
        }
        if read == 0 {
            continue;
        }
        let size = read as usize;
        if bytes.len() + size > MAX_CLIPBOARD_BYTES {
            return None;
        }
        env.get_byte_array_region(&chunk, 0, &mut scratch[..size])
            .ok()?;
        bytes.extend(scratch[..size].iter().map(|&b| b as u8));
    }
}
