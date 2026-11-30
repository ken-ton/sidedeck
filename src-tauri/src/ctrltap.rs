//! 右 Ctrl を単独で短く押したことの検出。RegisterHotKey は左右の区別も修飾キーだけの登録もできないので、フックを使う。
//! 入力は横取りせず、記録もしない。

use std::cell::{Cell, RefCell};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_RCONTROL};
use windows::Win32::UI::WindowsAndMessaging::*;

const TAP_MS: u32 = 300;

#[derive(Default)]
struct Tap {
    down: bool,
    /// 単独で押し始めた時刻。ほかの入力があれば None に戻す
    since: Option<u32>,
}

impl Tap {
    /// 単独のタップとして完了したら true
    fn key(&mut self, right_ctrl: bool, down: bool, time: u32, alone: impl FnOnce() -> bool) -> bool {
        if !right_ctrl {
            self.since = None;
            return false;
        }
        if down {
            if !self.down {
                self.down = true;
                self.since = alone().then_some(time);
            }
            return false;
        }
        self.down = false;
        self.since.take().is_some_and(|t| time.wrapping_sub(t) <= TAP_MS)
    }

    fn mouse(&mut self) {
        self.since = None;
    }
}

struct Ctx {
    tap: Tap,
    tx: Sender<()>,
}

thread_local! {
    static CTX: RefCell<Option<Ctx>> = const { RefCell::new(None) };
    static MOUSE: Cell<Option<HHOOK>> = const { Cell::new(None) };
}

static SUSPENDED: AtomicBool = AtomicBool::new(false);
static THREAD: Mutex<Option<u32>> = Mutex::new(None);

/// 日本語キーボードの英数・かな・半角/全角などは、離しても押されたままに見えることがある（VK 0x14〜0x1A と 0xF0 以降）
fn may_look_stuck(vk: i32) -> bool {
    matches!(vk, 0x14..=0x1A | 0xF0..)
}

fn others_held(held: impl Fn(i32) -> bool) -> bool {
    (1..0xFF).any(|vk| vk != VK_RCONTROL.0 as i32 && vk != VK_CONTROL.0 as i32 && !may_look_stuck(vk) && held(vk))
}

fn nothing_else_held() -> bool {
    !others_held(|vk| unsafe { GetAsyncKeyState(vk) } as u16 & 0x8000 != 0)
}

/// マウスの監視は全体の動きを重くしうるので、判定している間だけにする
fn watch_mouse(on: bool) {
    unsafe {
        if !on {
            if let Some(h) = MOUSE.take() {
                let _ = UnhookWindowsHookEx(h);
            }
        } else if MOUSE.get().is_none() {
            let module = GetModuleHandleW(None).ok();
            MOUSE.set(SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module.map(|m| m.into()), 0).ok());
        }
    }
}

fn with_ctx<T>(f: impl FnOnce(&mut Ctx) -> T) -> Option<T> {
    CTX.with(|c| c.try_borrow_mut().ok()?.as_mut().map(f))
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    unsafe {
        if code >= 0 && wparam.0 as u32 != WM_MOUSEMOVE {
            with_ctx(|c| c.tap.mouse());
            watch_mouse(false);
        }
        CallNextHookEx(None, code, wparam, lparam)
    }
}

unsafe extern "system" fn key_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    unsafe {
        if code >= 0 {
            let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            let down = matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
            // SideDeck やマクロが送った右 Ctrl では反応せず、判定の取り消しにだけ使う
            let injected = kb.flags.0 & LLKHF_INJECTED.0 != 0 && !cfg!(test);
            let right_ctrl = kb.vkCode == VK_RCONTROL.0 as u32 && !injected;
            let watching = with_ctx(|c| {
                if c.tap.key(right_ctrl, down, kb.time, nothing_else_held) && !SUSPENDED.load(Ordering::SeqCst) {
                    let _ = c.tx.send(());
                }
                c.tap.since.is_some()
            });
            watch_mouse(watching.unwrap_or(false));
        }
        CallNextHookEx(None, code, wparam, lparam)
    }
}

fn start() -> Result<(u32, Receiver<()>), String> {
    let (tx, rx) = channel();
    let (ready_tx, ready) = channel();
    std::thread::spawn(move || unsafe {
        CTX.set(Some(Ctx { tap: Tap::default(), tx }));
        let module = GetModuleHandleW(None).ok();
        let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(key_proc), module.map(|m| m.into()), 0) {
            Ok(h) => h,
            Err(e) => {
                let _ = ready_tx.send(Err(e.to_string()));
                return;
            }
        };
        let mut msg = MSG::default();
        // PostThreadMessageW が届くよう、先にメッセージキューを作る
        let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
        let _ = ready_tx.send(Ok(GetCurrentThreadId()));
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
        watch_mouse(false);
        let _ = UnhookWindowsHookEx(hook);
        CTX.set(None);
    });
    let tid = ready.recv_timeout(Duration::from_secs(3)).map_err(|_| "キーの監視を開始できませんでした".to_string())??;
    Ok((tid, rx))
}

fn stop(tid: u32) {
    unsafe {
        let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
    }
}

pub fn set_enabled(enabled: bool, on_tap: impl Fn() + Send + 'static) -> Result<(), String> {
    let mut thread = THREAD.lock().unwrap();
    if !enabled {
        if let Some(tid) = thread.take() {
            stop(tid);
        }
    } else if thread.is_none() {
        let (tid, rx) = start()?;
        *thread = Some(tid);
        std::thread::spawn(move || {
            for () in rx {
                on_tap();
            }
        });
    }
    Ok(())
}

pub fn suspend(suspended: bool) {
    SUSPENDED.store(suspended, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_only_a_lone_short_tap() {
        let yes = || true;
        let mut t = Tap::default();
        t.key(true, true, 0, yes);
        assert!(t.key(true, false, 100, yes));
        assert!(!t.key(true, false, 110, yes), "離すだけでは反応しない");

        t.key(true, true, 1000, yes);
        t.key(true, true, 1250, yes);
        assert!(!t.key(true, false, 1400, yes), "長押し（キーリピート）");

        t.key(true, true, 2000, yes);
        t.key(false, true, 2050, yes);
        t.key(false, false, 2080, yes);
        t.key(true, true, 2090, yes);
        assert!(!t.key(true, false, 2100, yes), "右 Ctrl + C");

        t.key(true, true, 3000, || false);
        assert!(!t.key(true, false, 3050, yes), "ほかのキーを押している");

        t.key(true, true, 4000, yes);
        t.mouse();
        assert!(!t.key(true, false, 4050, yes), "右 Ctrl + クリック");

        t.key(true, true, u32::MAX - 10, yes);
        assert!(t.key(true, false, 50, yes), "時刻の桁あふれ");
    }

    #[test]
    fn ignores_keys_that_look_stuck() {
        // 英数キーを押した後の状態（CapsLock と 0xF0 が押されたままに見える）
        assert!(!others_held(|vk| [0x14, 0xF0, 0x11, 0xA3].contains(&vk)));
        assert!(!others_held(|vk| vk == 0x19 || vk == 0xF3), "半角/全角");
        for vk in [0x01, 0x10, 0x12, 0x1B, 0x41, 0x5B, 0x70, 0xA2] {
            assert!(others_held(|k| k == vk), "{vk:#x}");
        }
    }

    /// 実際にキーを送るので、手動で実行する: cargo test ctrltap -- --ignored
    #[test]
    #[ignore]
    fn hook_sees_real_input() {
        use windows::Win32::UI::Input::KeyboardAndMouse::*;
        let (tid, rx) = start().unwrap();
        let send = |input: INPUT| {
            unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
            std::thread::sleep(Duration::from_millis(40));
        };
        let key = |vk: VIRTUAL_KEY, up: bool| {
            let mut flags = KEYBD_EVENT_FLAGS(0);
            if vk == VK_RCONTROL {
                flags |= KEYEVENTF_EXTENDEDKEY;
            }
            if up {
                flags |= KEYEVENTF_KEYUP;
            }
            let ki = KEYBDINPUT { wVk: vk, dwFlags: flags, ..Default::default() };
            send(INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki } });
        };
        // 0 は Windows が捨てるので、影響の出ない最小の回転量にする
        let wheel = || {
            let mi = MOUSEINPUT { mouseData: 1, dwFlags: MOUSEEVENTF_WHEEL, ..Default::default() };
            send(INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi } });
        };
        let fired = || rx.recv_timeout(Duration::from_millis(200)).is_ok();
        let mut seen = Vec::new();
        for vk in [VK_RCONTROL, VK_RCONTROL, VK_LCONTROL] {
            key(vk, false);
            key(vk, true);
            seen.push(fired());
        }
        key(VK_RCONTROL, false);
        key(VK_F24, false);
        key(VK_F24, true);
        key(VK_RCONTROL, true);
        seen.push(fired());
        key(VK_RCONTROL, false);
        wheel();
        key(VK_RCONTROL, true);
        seen.push(fired());
        key(VK_RCONTROL, false);
        std::thread::sleep(Duration::from_millis(400));
        key(VK_RCONTROL, true);
        seen.push(fired());
        stop(tid);
        // 監視をやめると送信側が破棄される
        let closed = matches!(rx.recv_timeout(Duration::from_secs(2)), Err(std::sync::mpsc::RecvTimeoutError::Disconnected));
        assert_eq!(seen, [true, true, false, false, false, false]);
        assert!(closed);
    }
}
