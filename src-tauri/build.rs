use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Android launch theme resources.
///
/// `gen/android` is gitignored, so the launch theme cannot live there by hand.
/// Patching it from the build script keeps it applied after every
/// `tauri android init` / regeneration, without changing the tracked project.
const VALUES_LIGHT: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="notes_splash_background">#FFF7F7F9</color>
    <bool name="notes_splash_light_system_bars">true</bool>
</resources>
"#;

const VALUES_DARK: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="notes_splash_background">#FF17181C</color>
    <bool name="notes_splash_light_system_bars">false</bool>
</resources>
"#;

/// Pre-SplashScreen-API theme (Android 8-11): the starting window uses
/// `windowBackground` and the system bars use the splash colors.
const THEME_BASE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.app.Splash" parent="Theme.app">
        <item name="android:windowBackground">@drawable/notes_splash_window</item>
        <item name="android:statusBarColor">@color/notes_splash_background</item>
        <item name="android:navigationBarColor">@color/notes_splash_background</item>
        <item name="android:windowDrawsSystemBarBackgrounds">true</item>
        <item name="android:windowLightStatusBar">@bool/notes_splash_light_system_bars</item>
        <item name="android:windowLightNavigationBar">@bool/notes_splash_light_system_bars</item>
    </style>
</resources>
"#;

/// Android 12+ system splash. Values are resolved per light/dark mode via the
/// color and bool resources above.
const THEME_V31: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.app.Splash" parent="Theme.app">
        <item name="android:windowBackground">@drawable/notes_splash_window</item>
        <item name="android:statusBarColor">@color/notes_splash_background</item>
        <item name="android:navigationBarColor">@color/notes_splash_background</item>
        <item name="android:windowDrawsSystemBarBackgrounds">true</item>
        <item name="android:windowLightStatusBar">@bool/notes_splash_light_system_bars</item>
        <item name="android:windowLightNavigationBar">@bool/notes_splash_light_system_bars</item>
        <item name="android:windowSplashScreenBackground">@color/notes_splash_background</item>
        <item name="android:windowSplashScreenAnimatedIcon">@drawable/notes_splash_logo</item>
        <item name="android:windowSplashScreenIconBackgroundColor">@android:color/transparent</item>
    </style>
</resources>
"#;

const WINDOW_BACKGROUND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
    <item android:drawable="@color/notes_splash_background" />
    <item
        android:width="96dp"
        android:height="96dp"
        android:gravity="center">
        <bitmap
            android:gravity="fill"
            android:src="@drawable/notes_splash_logo" />
    </item>
</layer-list>
"#;

fn main() {
    patch_android_launch_theme()
        .unwrap_or_else(|error| panic!("Android launch theme setup failed: {error}"));
    tauri_build::build();
}

fn patch_android_launch_theme() -> io::Result<()> {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let android_dir = manifest_dir.join("gen/android/app/src/main");
    if !android_dir.is_dir() {
        // Desktop-only checkout or CI: nothing to patch.
        return Ok(());
    }

    let res = android_dir.join("res");
    write_if_changed(&res.join("values/notes_splash.xml"), VALUES_LIGHT)?;
    write_if_changed(&res.join("values-night/notes_splash.xml"), VALUES_DARK)?;
    write_if_changed(&res.join("values/notes_splash_theme.xml"), THEME_BASE)?;
    write_if_changed(&res.join("values-night/notes_splash_theme.xml"), THEME_BASE)?;
    // `night` outranks `v31` during resource selection, so both v31 folders are needed.
    write_if_changed(&res.join("values-v31/notes_splash_theme.xml"), THEME_V31)?;
    write_if_changed(
        &res.join("values-night-v31/notes_splash_theme.xml"),
        THEME_V31,
    )?;
    write_if_changed(
        &res.join("drawable/notes_splash_window.xml"),
        WINDOW_BACKGROUND,
    )?;

    let logo_src = manifest_dir.join("icons/128x128.png");
    if !logo_src.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("splash logo source not found: {}", logo_src.display()),
        ));
    }
    copy_if_changed(&logo_src, &res.join("drawable-nodpi/notes_splash_logo.png"))?;
    println!("cargo:rerun-if-changed={}", logo_src.display());

    let manifest = android_dir.join("AndroidManifest.xml");
    patch_manifest(&manifest)?;
    println!("cargo:rerun-if-changed={}", manifest.display());
    println!("cargo:rerun-if-changed={}", res.display());
    Ok(())
}

/// Route the activity through the launch theme. The application theme stays
/// untouched so anything created before the activity is unaffected.
fn patch_manifest(manifest: &Path) -> io::Result<()> {
    let xml = fs::read_to_string(manifest).map_err(|error| path_error(manifest, &error))?;
    if xml.contains("Theme.app.Splash") {
        return Ok(());
    }
    let patched = xml.replacen(
        "android:name=\".MainActivity\"",
        "android:name=\".MainActivity\"\n            android:theme=\"@style/Theme.app.Splash\"",
        1,
    );
    if patched == xml {
        println!(
            "cargo:warning={} has no .MainActivity entry; launch theme not applied",
            manifest.display()
        );
        return Ok(());
    }
    fs::write(manifest, patched).map_err(|error| path_error(manifest, &error))
}

fn write_if_changed(path: &Path, content: &str) -> io::Result<()> {
    if fs::read_to_string(path).is_ok_and(|current| current == content) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| path_error(parent, &error))?;
    }
    fs::write(path, content).map_err(|error| path_error(path, &error))
}

fn copy_if_changed(source: &Path, target: &Path) -> io::Result<()> {
    if let (Ok(a), Ok(b)) = (fs::read(source), fs::read(target)) {
        if a == b {
            return Ok(());
        }
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| path_error(parent, &error))?;
    }
    fs::copy(source, target).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("{} -> {}: {error}", source.display(), target.display()),
        )
    })?;
    Ok(())
}

fn path_error(path: &Path, error: &io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("{}: {error}", path.display()))
}
