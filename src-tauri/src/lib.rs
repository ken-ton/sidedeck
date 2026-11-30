mod actions;
mod apps;
mod assistant;
mod appvolume;
mod audio;
mod config;
mod ctrltap;
mod display;
mod favicon;
mod foreground;
mod games;
mod icons;
mod input;
mod macros;
mod midi;
mod nowplaying;
mod plugins;
mod remote;
mod shortcuts;
mod stats;
mod stt;
mod update;
mod system;
mod winops;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WindowEvent};

use config::Config;
use display::{DisplayMode, MonitorInfo};

#[derive(Default)]
struct Deck {
    active: bool,
    /// Deck モニターの矩形（物理ピクセル）
    rect: (i32, i32, u32, u32),
    gamma: f32,
    /// マウスカーソルが最後に Deck モニターの外にあった位置
    cursor_outside: Option<(i32, i32)>,
}

impl Deck {
    fn contains(&self, x: i32, y: i32) -> bool {
        let (rx, ry, w, h) = self.rect;
        x >= rx && y >= ry && x < rx + w as i32 && y < ry + h as i32
    }
}

struct AppState {
    config: Mutex<Config>,
    config_path: PathBuf,
    deck: Mutex<Deck>,
    /// 起動時に伝えたいこと（設定ファイルを退避したなど）。画面が一度だけ受け取る
    startup_warning: Mutex<Option<String>>,
}

impl AppState {
    fn save(&self) -> Result<(), String> {
        self.config.lock().unwrap().save(&self.config_path)
    }

    fn deck_monitor(&self) -> Result<MonitorInfo, String> {
        let id = self
            .config
            .lock()
            .unwrap()
            .deck_monitor
            .clone()
            .ok_or("Deck 用のモニターがまだ設定されていません")?;
        display::list_monitors()
            .into_iter()
            .find(|m| m.device_path == id)
            .ok_or_else(|| "Deck 用のモニターが接続されていません".into())
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DeckStatus {
    active: bool,
    monitor_connected: bool,
}

fn status(app: &AppHandle) -> DeckStatus {
    let st = app.state::<AppState>();
    DeckStatus {
        active: st.deck.lock().unwrap().active,
        monitor_connected: st.deck_monitor().is_ok(),
    }
}

fn emit_status(app: &AppHandle) {
    let _ = app.emit("deck-status", status(app));
}

/// 表示・非表示や Deck モードを切り替えたあとに呼ぶ。
/// 隠れているウィンドウをタスクバーに足すとボタンだけが残り、Deck モード中はボタンを押すとデッキが最小化されるので、どちらでも出さない。
fn sync_taskbar(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else { return };
    let st = app.state::<AppState>();
    let wanted = st.config.lock().unwrap().show_in_taskbar;
    let active = st.deck.lock().unwrap().active;
    let show = wanted && !active && win.is_visible().unwrap_or(false);
    let _ = win.set_skip_taskbar(!show);
}

fn place_main_fullscreen(app: &AppHandle) {
    let (x, y, w, h) = app.state::<AppState>().deck.lock().unwrap().rect;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_decorations(false);
        let _ = win.set_position(PhysicalPosition::new(x, y));
        let _ = win.set_size(PhysicalSize::new(w, h));
        input::set_noactivate(&win, true);
        let _ = win.show();
    }
    sync_taskbar(app);
}

/// Deck モード中は前面／背面を切り替え、そうでなければウィンドウを開く。
pub(crate) fn toggle_deck_front(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else { return };
    let st = app.state::<AppState>();
    let (active, (x, y, w, h)) = {
        let d = st.deck.lock().unwrap();
        (d.active, d.rect)
    };
    if !active {
        show_main(app);
        return;
    }
    let Ok(hwnd) = win.hwnd() else { return };
    let area = windows::Win32::Foundation::RECT { left: x, top: y, right: x + w as i32, bottom: y + h as i32 };
    winops::toggle_front(windows::Win32::Foundation::HWND(hwnd.0 as _), area);
}

fn enter_deck(app: &AppHandle) -> Result<(), String> {
    let st = app.state::<AppState>();
    let mon = st.deck_monitor()?;
    {
        let mut d = st.deck.lock().unwrap();
        d.active = true;
        d.rect = (mon.x, mon.y, mon.width, mon.height);
    }
    place_main_fullscreen(app);
    emit_status(app);
    Ok(())
}

/// タッチすると Windows はカーソルをその位置へ動かす。タッチ後に戻せるよう、Deck モニターの外にあった位置を覚えておく。
fn spawn_cursor_watcher(app: AppHandle) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(30));
        let st = app.state::<AppState>();
        let mut d = st.deck.lock().unwrap();
        if !d.active {
            d.cursor_outside = None;
            continue;
        }
        let mut p = POINT::default();
        if unsafe { GetCursorPos(&mut p) }.is_ok() && !d.contains(p.x, p.y) {
            d.cursor_outside = Some((p.x, p.y));
        }
    });
}

#[tauri::command]
async fn restore_cursor(app: AppHandle) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};
    let st = app.state::<AppState>();
    let d = st.deck.lock().unwrap();
    let Some((x, y)) = d.cursor_outside.filter(|_| d.active) else { return };
    let mut p = POINT::default();
    if unsafe { GetCursorPos(&mut p) }.is_ok() && d.contains(p.x, p.y) {
        let _ = unsafe { SetCursorPos(x, y) };
    }
}

/// ソフトウェア減光は Windows に残り続けるので、Deck モードの終了時と SideDeck の終了時に元に戻す。
fn restore_gamma(app: &AppHandle) {
    let st = app.state::<AppState>();
    let dimmed = st.deck.lock().unwrap().gamma < 1.0;
    if dimmed {
        if let Ok(mon) = st.deck_monitor() {
            display::gamma_set(&mon.gdi_name, 1.0);
        }
        st.deck.lock().unwrap().gamma = 1.0;
    }
}

/// Windows に残ってしまうもの（減光と、押したままのキー）を元に戻す
fn cleanup(app: &AppHandle) {
    restore_gamma(app);
    input::release_all();
}

fn exit_deck(app: &AppHandle) -> Result<(), String> {
    restore_gamma(app);
    let st = app.state::<AppState>();
    st.deck.lock().unwrap().active = false;
    if let Some(win) = app.get_webview_window("main") {
        input::set_noactivate(&win, false);
        let _ = win.set_decorations(true);
        let _ = win.set_size(LogicalSize::new(1100.0, 720.0));
        let _ = win.center();
        let _ = win.show();
    }
    sync_taskbar(app);
    emit_status(app);
    Ok(())
}

fn spawn_monitor_watcher(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last: Option<bool> = None;
        loop {
            let st = app.state::<AppState>();
            let mon = st.deck_monitor().ok();
            let connected = mon.is_some();
            // 画面配置や解像度が変わったら、デッキの位置を合わせ直す
            if let Some(m) = &mon {
                let moved = {
                    let mut d = st.deck.lock().unwrap();
                    let rect = (m.x, m.y, m.width, m.height);
                    let moved = d.active && d.rect != rect;
                    if moved {
                        d.rect = rect;
                    }
                    moved
                };
                if moved {
                    place_main_fullscreen(&app);
                }
            }
            if last != Some(connected) {
                let first = last.is_none();
                last = Some(connected);
                let active = st.deck.lock().unwrap().active;
                let auto = st.config.lock().unwrap().auto_deck;
                if connected && auto && !active {
                    if let Err(e) = enter_deck(&app) {
                        eprintln!("Deck モード開始に失敗: {e}");
                    }
                } else if !connected && active {
                    let _ = exit_deck(&app);
                }
                if !first {
                    let _ = app.emit("monitors-changed", ());
                }
                emit_status(&app);
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    });
}

type CmdResult<T> = Result<T, String>;

#[tauri::command]
async fn list_monitors() -> Vec<MonitorInfo> {
    display::list_monitors()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigView {
    deck_monitor: Option<String>,
    deck_monitor_name: Option<String>,
    auto_deck: bool,
    show_in_taskbar: bool,
}

#[tauri::command]
async fn get_config(app: AppHandle) -> ConfigView {
    let c = app.state::<AppState>().config.lock().unwrap().clone();
    ConfigView {
        deck_monitor: c.deck_monitor,
        deck_monitor_name: c.deck_monitor_name,
        auto_deck: c.auto_deck,
        show_in_taskbar: c.show_in_taskbar,
    }
}

#[tauri::command]
async fn set_show_in_taskbar(app: AppHandle, enabled: bool) -> CmdResult<()> {
    let st = app.state::<AppState>();
    st.config.lock().unwrap().show_in_taskbar = enabled;
    sync_taskbar(&app);
    st.save()
}

#[tauri::command]
async fn set_deck_monitor(app: AppHandle, device_path: String, name: String) -> CmdResult<()> {
    let st = app.state::<AppState>();
    let changed = st.config.lock().unwrap().deck_monitor.as_deref() != Some(device_path.as_str());
    if changed {
        restore_gamma(&app);
    }
    {
        let mut c = st.config.lock().unwrap();
        c.deck_monitor = Some(device_path);
        c.deck_monitor_name = Some(name);
    }
    emit_status(&app);
    st.save()
}

#[tauri::command]
async fn set_auto_deck(app: AppHandle, enabled: bool) -> CmdResult<()> {
    let st = app.state::<AppState>();
    st.config.lock().unwrap().auto_deck = enabled;
    st.save()
}

#[tauri::command]
async fn deck_status(app: AppHandle) -> DeckStatus {
    status(&app)
}

#[tauri::command]
async fn deck_enter(app: AppHandle) -> CmdResult<()> {
    enter_deck(&app)
}

#[tauri::command]
async fn deck_exit(app: AppHandle) -> CmdResult<()> {
    exit_deck(&app)
}

/// Deck モードでないときは普通のウィンドウなので何もしない。
#[tauri::command]
async fn set_focusable(app: AppHandle, window: tauri::WebviewWindow, focusable: bool) {
    if !app.state::<AppState>().deck.lock().unwrap().active {
        return;
    }
    input::set_noactivate(&window, !focusable);
    if focusable {
        let _ = window.set_focus();
    }
}

/// Windows の「タッチ入力を行う画面の識別」ツールを開く。
/// このツールは管理者権限を要求するので、CreateProcess では ERROR_ELEVATION_REQUIRED (740) になる。
/// ShellExecute なら UAC の確認を出して起動できる。
#[tauri::command]
async fn open_touch_setup() -> CmdResult<()> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::w;
    let r = unsafe { ShellExecuteW(None, w!("open"), w!("MultiDigiMon.exe"), w!("-touch"), None, SW_SHOWNORMAL) };
    match r.0 as isize {
        n if n > 32 => Ok(()),
        // SE_ERR_ACCESSDENIED: UAC の確認で「いいえ」を選んだとき
        5 => Err("管理者権限の確認がキャンセルされました".into()),
        n => Err(format!("タッチ画面のセットアップを開けませんでした（code {n}）")),
    }
}

#[tauri::command]
async fn get_deck(app: AppHandle) -> Option<serde_json::Value> {
    app.state::<AppState>().config.lock().unwrap().deck.clone()
}

#[tauri::command]
async fn save_deck(app: AppHandle, deck: serde_json::Value) -> CmdResult<()> {
    let st = app.state::<AppState>();
    st.config.lock().unwrap().deck = Some(deck);
    st.save()
}

#[tauri::command]
async fn run_action(app: AppHandle, action: actions::Action, button_id: Option<String>) -> CmdResult<Option<String>> {
    actions::run(&app, action, button_id)
}

#[tauri::command]
async fn press_keys(keys: Vec<String>) -> CmdResult<()> {
    input::key_down(&keys)
}

#[tauri::command]
async fn release_keys(keys: Vec<String>) -> CmdResult<()> {
    input::key_up(&keys)
}

/// 再生する音声ファイルを読む。ファイルはユーザーが選んだもので、巨大なものだけ断る
#[tauri::command]
async fn read_sound(path: String) -> CmdResult<tauri::ipc::Response> {
    const MAX: u64 = 50 * 1024 * 1024;
    let meta = std::fs::metadata(&path).map_err(|e| format!("音声ファイルを開けません: {e}"))?;
    if meta.len() > MAX {
        return Err("音声ファイルが大きすぎます（50 MB まで）".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("音声ファイルを開けません: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn assistant_has_key() -> bool {
    assistant::has_key()
}

#[tauri::command]
async fn assistant_set_key(key: String) -> CmdResult<()> {
    assistant::set_key(&key)
}

#[tauri::command]
async fn assistant_chat(
    app: AppHandle,
    id: u64,
    model: String,
    system: String,
    messages: serde_json::Value,
    web_search: Option<assistant::Location>,
) -> CmdResult<()> {
    assistant::start_chat(app, id, model, system, messages, web_search)
}

#[tauri::command]
async fn assistant_cancel() {
    assistant::cancel_chat();
}

#[tauri::command]
async fn assistant_listen(app: AppHandle, device: String, model: String, id: u64) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || stt::listen(&app, &device, &model, id)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn midi_ports() -> CmdResult<midi::Ports> {
    tauri::async_runtime::spawn_blocking(midi::ports).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn midi_send(port: String, data: Vec<u8>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || midi::send(&port, &data)).await.map_err(|e| e.to_string())?
}

/// ボタンを光らせるために受信するポート（空ならすべて閉じる）
#[tauri::command]
async fn midi_listen(app: AppHandle, ports: Vec<String>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || midi::set_listening(&app, "app", ports)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn plugin_key_up(app: AppHandle, plugin_id: String, action_id: String, context: String, settings: serde_json::Value) -> CmdResult<()> {
    plugins::key_up(&app, &plugin_id, &action_id, &context, settings)
}

#[tauri::command]
async fn mic_level() -> stt::Level {
    stt::level()
}

#[tauri::command]
async fn assistant_stop_listening(id: u64) {
    stt::stop(id);
}

#[tauri::command]
async fn list_audio_inputs() -> CmdResult<Vec<stt::InputDevice>> {
    tauri::async_runtime::spawn_blocking(stt::list_inputs).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn whisper_models(app: AppHandle) -> stt::ModelStatus {
    stt::model_status(&app)
}

#[tauri::command]
async fn download_whisper_model(app: AppHandle, model: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || stt::download_model(&app, &model)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn voicevox_speakers(url: String) -> CmdResult<Vec<assistant::VoicevoxStyle>> {
    tauri::async_runtime::spawn_blocking(move || assistant::voicevox_speakers(&url)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn voicevox_synthesize(url: String, speaker: i64, text: String) -> CmdResult<tauri::ipc::Response> {
    let wav = tauri::async_runtime::spawn_blocking(move || assistant::voicevox_synthesize(&url, speaker, &text)).await.map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(wav))
}

#[tauri::command]
async fn start_key_recording() -> CmdResult<()> {
    macros::start_recording()
}

#[tauri::command]
async fn stop_key_recording(keep_timing: bool) -> Vec<macros::Step> {
    macros::stop_recording(keep_timing)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct States {
    mic_muted: Option<bool>,
    default_output: Option<String>,
}

#[tauri::command]
async fn set_shortcuts(app: AppHandle, entries: Vec<shortcuts::Entry>) -> Vec<shortcuts::EntryResult> {
    shortcuts::set_all(&app, entries)
}

#[tauri::command]
async fn suspend_shortcuts(app: AppHandle, suspended: bool) {
    shortcuts::suspend(&app, suspended);
}

#[tauri::command]
async fn set_right_ctrl_toggle(app: AppHandle, enabled: bool) -> Result<(), String> {
    ctrltap::set_enabled(enabled, move || {
        input::wait_modifiers_released(Duration::from_secs(1));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || toggle_deck_front(&handle));
    })
}

#[tauri::command]
async fn check_shortcut(app: AppHandle, keys: Vec<String>) -> Option<String> {
    shortcuts::check(&app, &keys)
}

const AUTOSTART_ARG: &str = "--autostart";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Autostart {
    enabled: bool,
    /// 開発版では実行ファイルが target/debug にあるので、登録しても意味がない
    dev_build: bool,
}

#[tauri::command]
async fn get_autostart(app: AppHandle) -> Autostart {
    use tauri_plugin_autostart::ManagerExt;
    Autostart { enabled: app.autolaunch().is_enabled().unwrap_or(false), dev_build: cfg!(debug_assertions) }
}

#[tauri::command]
async fn set_autostart(app: AppHandle, enabled: bool) -> CmdResult<()> {
    use tauri_plugin_autostart::ManagerExt;
    let a = app.autolaunch();
    if enabled { a.enable() } else { a.disable() }.map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_plugins(app: AppHandle) -> Vec<plugins::PluginInfo> {
    plugins::list(&app)
}

#[tauri::command]
async fn plugin_get_options(app: AppHandle, plugin_id: String, source: String, settings: serde_json::Value) -> CmdResult<serde_json::Value> {
    let v = plugins::request(&app, &plugin_id, serde_json::json!({ "event": "getOptions", "source": source, "settings": settings })).await?;
    Ok(v["options"].clone())
}

#[tauri::command]
async fn set_plugin_buttons(app: AppHandle, buttons: Vec<plugins::PluginButton>) {
    plugins::set_buttons(&app, buttons);
}

#[tauri::command]
async fn reload_plugins(app: AppHandle) {
    plugins::reload(&app);
}

#[tauri::command]
async fn check_update(app: AppHandle) -> CmdResult<Option<update::Update>> {
    let current = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || update::check(&current)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    cleanup(&app);
    app.exit(0);
}

#[tauri::command]
async fn open_plugins_folder(app: AppHandle) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let dir = plugins::dir(&app);
    app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
async fn take_startup_warning(app: AppHandle) -> Option<String> {
    app.state::<AppState>().startup_warning.lock().unwrap().take()
}

/// ページのエクスポート・インポート用。パスはユーザーがダイアログで選んだもの
#[tauri::command]
async fn write_text_file(path: String, contents: String) -> CmdResult<()> {
    std::fs::write(&path, contents).map_err(|e| format!("保存できません: {e}"))
}

#[tauri::command]
async fn read_text_file(path: String) -> CmdResult<String> {
    const MAX: u64 = 50 * 1024 * 1024;
    let len = std::fs::metadata(&path).map_err(|e| format!("開けません: {e}"))?.len();
    if len > MAX {
        return Err("ファイルが大きすぎます".into());
    }
    std::fs::read_to_string(&path).map_err(|e| format!("開けません: {e}"))
}

#[tauri::command]
async fn list_app_volumes() -> CmdResult<Vec<appvolume::AppVolume>> {
    appvolume::list()
}

#[tauri::command]
async fn set_app_volume(key: String, level: Option<f32>, muted: Option<bool>) -> CmdResult<()> {
    appvolume::set(&key, level, muted)
}

#[tauri::command]
async fn get_stats() -> stats::Stats {
    tauri::async_runtime::spawn_blocking(stats::get).await.unwrap_or_default()
}

#[tauri::command]
async fn get_now_playing() -> CmdResult<Option<nowplaying::NowPlaying>> {
    tauri::async_runtime::spawn_blocking(nowplaying::get).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_states() -> CmdResult<States> {
    tauri::async_runtime::spawn_blocking(|| States { mic_muted: audio::mic_muted(), default_output: audio::default_output_id() }).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_audio_outputs() -> CmdResult<Vec<audio::AudioDevice>> {
    tauri::async_runtime::spawn_blocking(audio::list_outputs).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_icon(target: String) -> Option<String> {
    // URL のときはサイトに取りに行くので、待っている間ほかのコマンドを止めない
    tauri::async_runtime::spawn_blocking(move || icons::icon_for(&target)).await.ok().flatten()
}

#[tauri::command]
async fn get_foreground_app(app: AppHandle) -> Option<foreground::WindowApp> {
    app.state::<foreground::LastForeground>().0.lock().unwrap().clone()
}

#[tauri::command]
async fn list_window_apps() -> Vec<foreground::WindowApp> {
    foreground::list_window_apps()
}

#[tauri::command]
async fn list_installed_games() -> Vec<games::Game> {
    games::list_games()
}

#[tauri::command]
async fn list_start_apps() -> Vec<apps::StartApp> {
    tauri::async_runtime::spawn_blocking(apps::list).await.unwrap_or_default()
}

#[tauri::command]
async fn get_volume() -> CmdResult<system::Volume> {
    system::get_volume()
}

#[tauri::command]
async fn set_volume(level: f32) -> CmdResult<()> {
    system::set_volume(level)
}

#[tauri::command]
async fn set_mute(muted: bool) -> CmdResult<()> {
    system::set_mute(muted)
}

#[derive(Serialize)]
struct Brightness {
    /// "ddc"（モニター本体の明るさ）| "gamma"（ソフトウェア減光）
    method: &'static str,
    value: u32,
    min: u32,
}

#[tauri::command]
async fn get_brightness(app: AppHandle) -> CmdResult<Brightness> {
    let st = app.state::<AppState>();
    let mon = st.deck_monitor()?;
    Ok(match display::ddc_get_brightness(&mon.gdi_name) {
        Some(v) => Brightness { method: "ddc", value: v, min: 0 },
        None => {
            let g = st.deck.lock().unwrap().gamma;
            Brightness { method: "gamma", value: (g * 100.0) as u32, min: 50 }
        }
    })
}

#[tauri::command]
async fn set_brightness(app: AppHandle, value: u32) -> CmdResult<()> {
    let st = app.state::<AppState>();
    let mon = st.deck_monitor()?;
    if display::ddc_set_brightness(&mon.gdi_name, value) {
        return Ok(());
    }
    let level = value as f32 / 100.0;
    if display::gamma_set(&mon.gdi_name, level) {
        st.deck.lock().unwrap().gamma = level.clamp(0.5, 1.0);
        Ok(())
    } else {
        Err("明るさを変更できませんでした".into())
    }
}

#[derive(Serialize)]
struct Modes {
    current: DisplayMode,
    modes: Vec<DisplayMode>,
}

#[tauri::command]
async fn list_modes(app: AppHandle) -> CmdResult<Modes> {
    let mon = app.state::<AppState>().deck_monitor()?;
    Ok(Modes {
        current: DisplayMode { width: mon.width, height: mon.height, refresh: mon.refresh },
        modes: display::list_modes(&mon.gdi_name),
    })
}

#[tauri::command]
async fn set_mode(app: AppHandle, mode: DisplayMode) -> CmdResult<()> {
    let st = app.state::<AppState>();
    let mon = st.deck_monitor()?;
    display::set_mode(&mon.gdi_name, mode)?;
    std::thread::sleep(Duration::from_millis(400));
    let mon = st.deck_monitor()?;
    let active = {
        let mut d = st.deck.lock().unwrap();
        d.rect = (mon.x, mon.y, mon.width, mon.height);
        d.active
    };
    if active {
        place_main_fullscreen(&app);
    }
    Ok(())
}

#[tauri::command]
async fn list_power_plans() -> Vec<system::PowerPlan> {
    system::list_power_plans()
}

#[tauri::command]
async fn set_power_plan(id: String) -> CmdResult<()> {
    system::set_power_plan(&id)
}

// タスクバーに出さない設定だと、最小化されたままでは戻す手段がない
fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    sync_taskbar(app);
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let enter = MenuItem::with_id(app, "enter", "Deck モード開始", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "Deck モード終了", true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "ウィンドウを開く", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "SideDeck を終了", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&enter, &exit, &open, &quit])?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip(format!("SideDeck {}", app.package_info().version))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                show_main(tray.app_handle());
            }
        })
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "enter" => {
                if let Err(e) = enter_deck(app) {
                    eprintln!("{e}");
                    let _ = app.emit("deck-error", e);
                }
            }
            "exit" => {
                let _ = exit_deck(app);
            }
            "open" => show_main(app),
            "quit" => {
                cleanup(app);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(shortcuts::plugin())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let config_path = config_dir.join("config.json");
            let (mut config, mut startup_warning) = Config::load(&config_path);

            // 旧バージョンが変更した画面配置が残っていたら元に戻す
            if let Some(layout) = config.saved_layout.take() {
                if let Err(e) = display::restore_layout(&layout) {
                    eprintln!("画面配置の復元に失敗: {e}");
                }
                if let Err(e) = config.save(&config_path) {
                    startup_warning.get_or_insert(e);
                }
            }

            app.manage(AppState {
                config: Mutex::new(config),
                startup_warning: Mutex::new(startup_warning),
                config_path,
                deck: Mutex::new(Deck { gamma: 1.0, ..Default::default() }),
            });

            app.manage(foreground::LastForeground::default());
            app.manage(shortcuts::Registered::default());
            app.manage(shortcuts::LastEntries::default());

            // 自動起動のときはトレイに常駐するだけにする（Deck モードに入る場合はそこで表示される）
            if !std::env::args().any(|a| a == AUTOSTART_ARG) {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                }
                sync_taskbar(app.handle());
            }

            plugins::init(app.handle(), config_dir.join("plugins"));
            remote::init(app.handle());

            build_tray(app)?;
            spawn_monitor_watcher(app.handle().clone());
            spawn_cursor_watcher(app.handle().clone());
            foreground::spawn_watcher(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                    sync_taskbar(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_monitors,
            get_config,
            set_deck_monitor,
            set_auto_deck,
            set_show_in_taskbar,
            deck_status,
            deck_enter,
            deck_exit,
            set_focusable,
            restore_cursor,
            open_touch_setup,
            get_deck,
            save_deck,
            run_action,
            press_keys,
            release_keys,
            read_sound,
            set_shortcuts,
            take_startup_warning,
            suspend_shortcuts,
            set_right_ctrl_toggle,
            list_plugins,
            plugin_get_options,
            set_plugin_buttons,
            reload_plugins,
            open_plugins_folder,
            quit_app,
            check_update,
            get_autostart,
            set_autostart,
            check_shortcut,
            start_key_recording,
            stop_key_recording,
            get_states,
            get_now_playing,
            get_stats,
            assistant_has_key,
            assistant_set_key,
            assistant_chat,
            assistant_cancel,
            assistant_listen,
            assistant_stop_listening,
            mic_level,
            midi_ports,
            midi_send,
            midi_listen,
            plugin_key_up,
            list_audio_inputs,
            whisper_models,
            download_whisper_model,
            voicevox_speakers,
            voicevox_synthesize,
            list_app_volumes,
            write_text_file,
            read_text_file,
            set_app_volume,
            list_audio_outputs,
            get_icon,
            list_installed_games,
            list_start_apps,
            get_foreground_app,
            list_window_apps,
            get_volume,
            set_volume,
            set_mute,
            get_brightness,
            set_brightness,
            list_modes,
            set_mode,
            list_power_plans,
            set_power_plan,
            remote::remote_info,
            remote::remote_set_enabled,
            remote::remote_start_pairing,
            remote::remote_cancel_pairing,
            remote::remote_revoke,
            remote::remote_publish,
            remote::remote_toast,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                cleanup(app);
            }
        });
}

#[cfg(test)]
mod smoke {
    //! 実機の状態を読むだけのスモークテスト。画面配置や音声デバイスは変更しない。

    #[test]
    #[ignore = "実機のモニターや音声デバイスが必要（CI では動かない）"]
    fn reads_system_state() {
        let mons = crate::display::list_monitors();
        assert!(!mons.is_empty(), "アクティブなモニターが 1 つも取得できない");
        assert_eq!(mons.iter().filter(|m| m.primary).count(), 1);
        for m in &mons {
            println!("{m:?} modes={}", crate::display::list_modes(&m.gdi_name).len());
        }
        for p in crate::system::list_power_plans() {
            println!("power: {} {} active={}", p.id, p.name, p.active);
        }
        println!("volume ok = {}", crate::system::get_volume().is_ok());
        println!("mic muted = {:?}", crate::audio::mic_muted());
        for d in crate::audio::list_outputs().unwrap_or_default() {
            println!("output: {} default={} id={}", d.name, d.is_default, d.id);
        }
        // 既定デバイスを同じデバイスに設定し直す（実質変化なし）ことで、IPolicyConfig の呼び出しを確認する
        if let Some(id) = crate::audio::default_output_id() {
            let r = crate::audio::set_default_output(&id);
            println!("set_default_output(既定のまま) = {r:?}");
            assert!(r.is_ok());
            assert_eq!(crate::audio::default_output_id().as_deref(), Some(id.as_str()));
        }
        for w in crate::foreground::list_window_apps() {
            println!("window app: {} | {}", w.name, w.title);
        }
        let n = crate::games::list_games().len();
        println!("installed games = {n}");
        let notepad = r"C:\Windows\System32\notepad.exe";
        let icon = crate::icons::icon_for(notepad);
        println!("notepad icon = {:?}", icon.as_ref().map(|s| s.len()));
        assert!(icon.is_some_and(|s| s.starts_with("data:image/png;base64,")), "exe のアイコンが取れない");
    }
}
