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
/// 剪贴板图片的字节上限（base64 后约 32MB，与 WebView 侧的处理能力相称）。
const MAX_CLIPBOARD_BYTES: usize = 24 * 1024 * 1024;
/// 读一次流的分块大小。
const READ_CHUNK: i32 = 64 * 1024;

/// androidx.core 由 appcompat 传递引入，它的兼容层在 Android 11 以下也能
/// 报出 IME 高度（平台 `WindowInsets.Type.ime()` 要 API 30+）。
const WINDOW_COMPAT: &str = "androidx/core/view/WindowCompat";
const INSETS_COMPAT_TYPE: &str = "androidx/core/view/WindowInsetsCompat$Type";

/// 已申请过一次 edge-to-edge 就不再重复申请。
static EDGE_TO_EDGE_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 键盘读取失败只记一次日志（轮询频率高，重复告警没有信息量）。
static REPORTED_IME: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 等价于 Kotlin 侧的 `enableEdgeToEdge()`：让内容铺满系统栏，系统栏透明。
///
/// 透明色与"铺满"分两步无条件执行：早先版本铺满调用一失败就 `return`，连透明色
/// 都没设上，状态栏退回 `Theme.Material3` 的默认底色（整机表现为紫色状态栏）。
///
/// 只在成功时置位；失败保持未置位，下一次读 inset 时还会再试。
pub fn ensure_edge_to_edge(env: &mut JNIEnv, activity: &JObject) {
    if EDGE_TO_EDGE_DONE.load(std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let Ok(window) = env
        .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])
        .and_then(|v| v.l())
    else {
        clear_exception(env);
        return;
    };

    // 第一步：系统栏透明。API 35 起是 no-op（系统已强制 edge-to-edge）。
    let mut painted = 0;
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

    // 第二步：内容铺满到系统栏下。优先 AndroidX 兼容层，它不可用再退到 View 的
    // 平台 flag（API 30 起弃用但仍生效；API 35+ 本就直接铺满，无需生效）。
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
                env.call_method(
                    &decor,
                    "setSystemUiVisibility",
                    "(I)V",
                    &[JValue::Int(LEGACY_LAYOUT_FLAGS)],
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
            EDGE_TO_EDGE_DONE.store(true, std::sync::atomic::Ordering::Relaxed);
            log::info!("edge-to-edge applied via {source} (system bars painted: {painted}/2)");
        }
        None => {
            log::warn!("edge-to-edge request failed: neither androidx.core nor View flags answered")
        }
    }
}

/// 底部系统栏与键盘各占多少物理像素；`None` 表示当前读不到（首次布局未完成）。
pub fn read_bottom_and_ime(env: &mut JNIEnv, activity: &JObject) -> JniResult<Option<(i32, i32)>> {
    let window = env
        .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])?
        .l()?;
    let decor = env
        .call_method(&window, "getDecorView", "()Landroid/view/View;", &[])?
        .l()?;

    let bottom = match read_bottom(env, &decor)? {
        Some(v) => v,
        None => return Ok(None),
    };
    // 键盘读不到时按 0 处理：那是"没有键盘"，与"读不到底部栏"语义不同。
    let ime = read_ime(env, &decor).unwrap_or_else(|e| {
        clear_exception(env);
        // 键盘 inset 按 120ms 轮询，失败日志只报一次，避免刷满旋转日志。
        if !REPORTED_IME.swap(true, std::sync::atomic::Ordering::Relaxed) {
            log::warn!("ime inset read failed: {e}");
        }
        0
    });
    Ok(Some((bottom, ime)))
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
