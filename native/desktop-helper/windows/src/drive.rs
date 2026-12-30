//! 真实键鼠驱动（Windows drive）与低级钩子输入守卫（InputGuard）：
//! - 使用进程唯一 SELF_EVENT_MAGIC 写入 dwExtraInfo，钩子回调仅排除
//!   「带 INJECTED 标志且 dwExtraInfo == SELF_EVENT_MAGIC」的本组件事件；
//! - 任何其他输入（真实用户或其他注入来源）均视为外部输入，触发 user_input 或两次 Escape 急停；
//! - 始终调用 CallNextHookEx，不拦截用户正常输入；
//! - 停止或退出时仅释放本组件当前按住的按键与鼠标按钮。

use crate::capture::{collect_secure_rects, window_scale};
use crate::{emit, err, now_ms, str_of, Ctx, RpcError, Win, INVALID_REQUEST};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP, MOUSEINPUT,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_VIRTUALDESK, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
    VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8,
    VK_F9, VK_HOME, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT,
    VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, CallNextHookEx, GetAncestor, GetCursorPos, GetForegroundWindow,
    GetMessageW, GetSystemMetrics, SetForegroundWindow, SetWindowsHookExW, UnhookWindowsHookEx,
    WindowFromPoint, GA_ROOT, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_MOUSEHWHEEL,
    WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_SYSKEYDOWN,
};

#[derive(Clone, Copy)]
struct GuardEvent {
    emergency: bool,
    src: &'static str,
    flags: u32,
    injected: bool,
    magic_match: bool,
    dist: u32,
}

/// 32 位安全非零进程魔数：即使底层钩子/虚拟化/远程桌面驱动截断 dwExtraInfo 高 32 位仍可稳定匹配。
fn self_magic() -> usize {
    ((0x4352_0000u32 ^ (std::process::id() & 0xFFFF)) | 0x2000_0000) as usize
}

/// 严格判定是否为本组件注入事件：必须同时带 INJECTED 标志且魔数匹配（支持低 32 位透传）。
/// 未带 INJECTED 标志或魔数不符（含其他程序注入）一律判定为外部输入。
fn is_self_injected(flags: u32, injected_bit: u32, extra_info: usize, magic: usize) -> bool {
    if (flags & injected_bit) == 0 {
        return false;
    }
    extra_info == magic || (extra_info as u32) == (magic as u32)
}

static GUARD_STARTED: AtomicBool = AtomicBool::new(false);
static GUARD_ACTIVE: AtomicBool = AtomicBool::new(false);
static DRIVE_ACTIVE: AtomicBool = AtomicBool::new(false);
static DRIVE_ABORTED: AtomicBool = AtomicBool::new(false);
static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);
static LAST_ESCAPE_MS: AtomicI64 = AtomicI64::new(0);
static LAST_MOUSE: OnceLock<Mutex<Option<(i32, i32)>>> = OnceLock::new();
static LAST_SELF_MOUSE: OnceLock<Mutex<Option<(i32, i32, i64)>>> = OnceLock::new();
static HELD_KEYS: OnceLock<Mutex<Vec<u16>>> = OnceLock::new();
static HELD_LEFT_BUTTON: AtomicBool = AtomicBool::new(false);
static EVENT_TX: OnceLock<Mutex<Option<Sender<GuardEvent>>>> = OnceLock::new();

fn held_keys() -> &'static Mutex<Vec<u16>> {
    HELD_KEYS.get_or_init(|| Mutex::new(Vec::new()))
}

fn last_mouse() -> &'static Mutex<Option<(i32, i32)>> {
    LAST_MOUSE.get_or_init(|| Mutex::new(None))
}

fn last_self_mouse() -> &'static Mutex<Option<(i32, i32, i64)>> {
    LAST_SELF_MOUSE.get_or_init(|| Mutex::new(None))
}

fn event_tx() -> &'static Mutex<Option<Sender<GuardEvent>>> {
    EVENT_TX.get_or_init(|| Mutex::new(None))
}

/// 仅通过非阻塞 channel 投递守卫事件，绝不在低级钩子回调内调用 SendInput 或抢占 stdout 锁。
fn post_guard_event(event: GuardEvent) {
    if let Ok(guard) = event_tx().try_lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(event);
        }
    }
}

unsafe extern "system" fn keyboard_hook(ncode: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if ncode >= 0 {
        let msg = wparam.0 as u32;
        if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
            let kb = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
            let magic = self_magic();
            let flags = kb.flags.0;
            let injected = (flags & LLKHF_INJECTED.0) != 0;
            let magic_match = kb.dwExtraInfo == magic || (kb.dwExtraInfo as u32) == (magic as u32);
            let is_self = is_self_injected(flags, LLKHF_INJECTED.0, kb.dwExtraInfo, magic);
            if !is_self {
                let now = now_ms();
                if kb.vkCode == u32::from(VK_ESCAPE.0) {
                    let prev = LAST_ESCAPE_MS.swap(now, Ordering::SeqCst);
                    if prev > 0 && now - prev <= 500 {
                        LAST_ESCAPE_MS.store(0, Ordering::SeqCst);
                        DRIVE_ABORTED.store(true, Ordering::SeqCst);
                        DRIVE_ACTIVE.store(false, Ordering::SeqCst);
                        post_guard_event(GuardEvent { emergency: true, src: "key", flags, injected, magic_match, dist: 0 });
                    } else if DRIVE_ACTIVE.load(Ordering::SeqCst) {
                        DRIVE_ABORTED.store(true, Ordering::SeqCst);
                        DRIVE_ACTIVE.store(false, Ordering::SeqCst);
                        post_guard_event(GuardEvent { emergency: false, src: "key", flags, injected, magic_match, dist: 0 });
                    }
                } else if DRIVE_ACTIVE.load(Ordering::SeqCst) {
                    DRIVE_ABORTED.store(true, Ordering::SeqCst);
                    DRIVE_ACTIVE.store(false, Ordering::SeqCst);
                    post_guard_event(GuardEvent { emergency: false, src: "key", flags, injected, magic_match, dist: 0 });
                }
            }
        }
    }
    unsafe { CallNextHookEx(None, ncode, wparam, lparam) }
}

unsafe extern "system" fn mouse_hook(ncode: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if ncode >= 0 {
        let ms = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let magic = self_magic();
        let flags = ms.flags;
        let injected = (flags & LLMHF_INJECTED) != 0;
        let magic_match = ms.dwExtraInfo == magic || (ms.dwExtraInfo as u32) == (magic as u32);
        let is_self = is_self_injected(flags, LLMHF_INJECTED, ms.dwExtraInfo, magic);
        let msg = wparam.0 as u32;
        if is_self {
            // 本组件注入的鼠标事件均同步最新光标位置，避免后续位移基线错位。
            if let Ok(mut guard) = last_mouse().try_lock() {
                *guard = Some((ms.pt.x, ms.pt.y));
            }
        } else {
            let active = DRIVE_ACTIVE.load(Ordering::SeqCst);
            if msg == WM_MOUSEMOVE {
                // 抑制 300ms 内落在最近注入坐标 16px 范围内的系统/远程桌面光标同步回显。
                let now = now_ms();
                let self_echo = last_self_mouse()
                    .try_lock()
                    .ok()
                    .and_then(|guard| *guard)
                    .is_some_and(|(sx, sy, ts)| {
                        now - ts <= 300 && (f64::from(ms.pt.x - sx).hypot(f64::from(ms.pt.y - sy)) <= 16.0)
                    });
                if self_echo {
                    if let Ok(mut guard) = last_mouse().try_lock() {
                        *guard = Some((ms.pt.x, ms.pt.y));
                    }
                } else if let Ok(mut guard) = last_mouse().try_lock() {
                    if active {
                        if let Some((px, py)) = *guard {
                            let dist = f64::from(ms.pt.x - px).hypot(f64::from(ms.pt.y - py));
                            if dist > 16.0 {
                                DRIVE_ABORTED.store(true, Ordering::SeqCst);
                                DRIVE_ACTIVE.store(false, Ordering::SeqCst);
                                drop(guard);
                                post_guard_event(GuardEvent {
                                    emergency: false, src: "mouse_move", flags, injected, magic_match,
                                    dist: dist.round() as u32,
                                });
                                return unsafe { CallNextHookEx(None, ncode, wparam, lparam) };
                            }
                        } else {
                            *guard = Some((ms.pt.x, ms.pt.y));
                        }
                    } else {
                        *guard = Some((ms.pt.x, ms.pt.y));
                    }
                }
            } else if active && matches!(msg, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_MOUSEWHEEL | WM_MOUSEHWHEEL) {
                DRIVE_ABORTED.store(true, Ordering::SeqCst);
                DRIVE_ACTIVE.store(false, Ordering::SeqCst);
                post_guard_event(GuardEvent { emergency: false, src: "mouse_button", flags, injected, magic_match, dist: 0 });
            }
        }
    }
    unsafe { CallNextHookEx(None, ncode, wparam, lparam) }
}

/// 启动低级键鼠输入守卫线程与异步事件派发线程；失败时如实返回 false。
pub(crate) fn ensure_input_guard() -> bool {
    if GUARD_ACTIVE.load(Ordering::SeqCst) {
        return true;
    }
    if GUARD_STARTED.swap(true, Ordering::SeqCst) {
        return GUARD_ACTIVE.load(Ordering::SeqCst);
    }
    // 异步派发线程：在钩子回调之外安全释放本组件持有输入、记录脱敏诊断并向 stdout 输出事件。
    let (ev_tx, ev_rx) = std::sync::mpsc::channel::<GuardEvent>();
    if let Ok(mut guard) = event_tx().lock() {
        *guard = Some(ev_tx);
    }
    std::thread::spawn(move || {
        while let Ok(event) = ev_rx.recv() {
            let kind = if event.emergency { "emergency_stop" } else { "user_input" };
            eprintln!(
                "[drive-guard] event={kind} src={} flags=0x{:x} injected={} magic={} dist={}",
                event.src, event.flags, event.injected, event.magic_match, event.dist
            );
            release_held_input();
            emit(json!({ "type": kind }));
        }
    });

    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    std::thread::spawn(move || unsafe {
        let hmod: Option<HINSTANCE> = GetModuleHandleW(None).ok().map(HINSTANCE::from);
        let kb = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), hmod, 0);
        let ms = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), hmod, 0);
        let (kb_hook, ms_hook) = match (kb, ms) {
            (Ok(k), Ok(m)) => (k, m),
            (kb_res, ms_res) => {
                if let Ok(h) = kb_res {
                    let _ = UnhookWindowsHookEx(h);
                }
                if let Ok(h) = ms_res {
                    let _ = UnhookWindowsHookEx(h);
                }
                GUARD_ACTIVE.store(false, Ordering::SeqCst);
                GUARD_STARTED.store(false, Ordering::SeqCst);
                let _ = tx.send(false);
                return;
            }
        };
        GUARD_ACTIVE.store(true, Ordering::SeqCst);
        let _ = tx.send(true);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
        let _ = UnhookWindowsHookEx(kb_hook);
        let _ = UnhookWindowsHookEx(ms_hook);
        GUARD_ACTIVE.store(false, Ordering::SeqCst);
        GUARD_STARTED.store(false, Ordering::SeqCst);
    });
    rx.recv_timeout(Duration::from_millis(1500)).unwrap_or(false)
}

pub(crate) fn in_flight_count() -> usize {
    IN_FLIGHT.load(Ordering::SeqCst)
}

pub(crate) fn stop_drive_and_release() {
    DRIVE_ACTIVE.store(false, Ordering::SeqCst);
    DRIVE_ABORTED.store(false, Ordering::SeqCst);
    LAST_ESCAPE_MS.store(0, Ordering::SeqCst);
    release_held_input();
}

fn send_key_input(vk: u16, key_up: bool) -> u32 {
    let flags = if key_up { KEYEVENTF_KEYUP } else { Default::default() };
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: self_magic(),
            },
        },
    };
    unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) }
}

fn send_mouse_abs(screen_x: i32, screen_y: i32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> u32 {
    if let Ok(mut guard) = last_self_mouse().lock() {
        *guard = Some((screen_x, screen_y, now_ms()));
    }
    let vx = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let vy = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let vw = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1);
    let vh = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1);
    let dx = (((screen_x - vx) as f64) * 65535.0 / ((vw - 1).max(1) as f64)).round().clamp(0.0, 65535.0) as i32;
    let dy = (((screen_y - vy) as f64) * 65535.0 / ((vh - 1).max(1) as f64)).round().clamp(0.0, 65535.0) as i32;
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: 0,
                dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: self_magic(),
            },
        },
    };
    unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) }
}

/// 仅释放本组件当前按住的按键与鼠标左键。
pub(crate) fn release_held_input() {
    if HELD_LEFT_BUTTON.swap(false, Ordering::SeqCst) {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_LEFTUP,
                    time: 0,
                    dwExtraInfo: self_magic(),
                },
            },
        };
        unsafe {
            let _ = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        }
    }
    let keys: Vec<u16> = if let Ok(mut guard) = held_keys().lock() {
        guard.drain(..).rev().collect()
    } else {
        Vec::new()
    };
    for vk in keys {
        let _ = send_key_input(vk, true);
    }
}

fn drive_refused(reason: &str) -> Value {
    json!({ "state": "not_dispatched", "reason": reason })
}

fn ensure_foreground(win: &Win) -> bool {
    unsafe {
        if GetForegroundWindow() == win.hwnd {
            return true;
        }
        let _ = SetForegroundWindow(win.hwnd);
        if GetForegroundWindow() != win.hwnd {
            let _ = BringWindowToTop(win.hwnd);
            let _ = SetForegroundWindow(win.hwnd);
        }
        let deadline = Instant::now() + Duration::from_millis(300);
        while Instant::now() < deadline {
            if GetForegroundWindow() == win.hwnd {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        GetForegroundWindow() == win.hwnd
    }
}

fn parse_key_spec(raw: &str) -> Option<(Vec<u16>, u16)> {
    let parts: Vec<String> = raw
        .split('+')
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect();
    let main_name = parts.last()?;
    let main_vk: u16 = match main_name.as_str() {
        "enter" | "return" => VK_RETURN.0,
        "tab" => VK_TAB.0,
        "escape" | "esc" => VK_ESCAPE.0,
        "space" => VK_SPACE.0,
        "backspace" => VK_BACK.0,
        "delete" | "forwarddelete" => VK_DELETE.0,
        "arrowleft" | "left" => VK_LEFT.0,
        "arrowright" | "right" => VK_RIGHT.0,
        "arrowup" | "up" => VK_UP.0,
        "arrowdown" | "down" => VK_DOWN.0,
        "home" => VK_HOME.0,
        "end" => VK_END.0,
        "pageup" => VK_PRIOR.0,
        "pagedown" => VK_NEXT.0,
        "f1" => VK_F1.0,
        "f2" => VK_F2.0,
        "f3" => VK_F3.0,
        "f4" => VK_F4.0,
        "f5" => VK_F5.0,
        "f6" => VK_F6.0,
        "f7" => VK_F7.0,
        "f8" => VK_F8.0,
        "f9" => VK_F9.0,
        "f10" => VK_F10.0,
        "f11" => VK_F11.0,
        "f12" => VK_F12.0,
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_lowercase() {
                u16::from(b.to_ascii_uppercase())
            } else if b.is_ascii_digit() {
                u16::from(b)
            } else {
                return None;
            }
        }
        _ => return None,
    };
    let mut mods = Vec::new();
    for m in &parts[..parts.len() - 1] {
        match m.as_str() {
            "ctrl" | "control" => mods.push(VK_CONTROL.0),
            "alt" | "option" => mods.push(VK_MENU.0),
            "shift" => mods.push(VK_SHIFT.0),
            "win" | "meta" | "super" | "cmd" | "command" => mods.push(VK_LWIN.0),
            _ => return None,
        }
    }
    Some((mods, main_vk))
}

/// 纯鼠标按键注入（不带 ABSOLUTE/VIRTUALDESK），避免无 MOVE 时部分驱动触发 (0,0) 坐标回跳。
fn send_mouse_button(flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> u32 {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: self_magic(),
            },
        },
    };
    unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) }
}

/// 核对屏幕目标点命中的顶层窗口仍为授权窗口，防止被置顶弹窗或输入法悬浮窗遮挡误点。
fn point_hits_window(win: &Win, screen_x: i32, screen_y: i32) -> bool {
    let hit = unsafe { WindowFromPoint(POINT { x: screen_x, y: screen_y }) };
    if hit.0.is_null() {
        return false;
    }
    let root = unsafe { GetAncestor(hit, GA_ROOT) };
    root == win.hwnd || hit == win.hwnd
}

/// 核对当前焦点控件是否为密码框，防止 press 把按键内容注入敏感输入控件。
fn focused_element_is_password(ctx: &mut Ctx) -> bool {
    let Ok((automation, _)) = ctx.uia() else {
        return false;
    };
    let Ok(focused) = (unsafe { automation.GetFocusedElement() }) else {
        return false;
    };
    unsafe { focused.CurrentIsPassword() }.map(|v| v.as_bool()).unwrap_or(false)
}

/// 在即将进入键鼠注入前同步当前真实光标坐标并激活守卫窗口。
fn enter_drive_window() {
    let mut pt = POINT::default();
    if unsafe { GetCursorPos(&mut pt) }.is_ok() {
        if let Ok(mut guard) = last_mouse().lock() {
            *guard = Some((pt.x, pt.y));
        }
    }
    DRIVE_ACTIVE.store(true, Ordering::SeqCst);
}

/// 执行真实键鼠动作：仅支持 click_point 与 press，受输入守卫、窗口边界与敏感区域保护。
pub(crate) fn execute_drive_action(ctx: &mut Ctx, win: &Win, action: &Map<String, Value>) -> Result<Value, RpcError> {
    if !ensure_input_guard() {
        return Ok(drive_refused("unsupported_action"));
    }
    if DRIVE_ABORTED.load(Ordering::SeqCst) {
        return Ok(drive_refused("user_took_over"));
    }
    if win.minimized || !win.on_screen {
        return Ok(drive_refused("window_changed"));
    }
    let kind = str_of(action, "kind").unwrap_or("");
    if kind != "click_point" && kind != "press" {
        return Ok(drive_refused("unsupported_action"));
    }

    IN_FLIGHT.fetch_add(1, Ordering::SeqCst);
    struct FlightGuard;
    impl Drop for FlightGuard {
        fn drop(&mut self) {
            release_held_input();
            if IN_FLIGHT.fetch_sub(1, Ordering::SeqCst) == 1 {
                DRIVE_ACTIVE.store(false, Ordering::SeqCst);
            }
        }
    }
    let _flight = FlightGuard;

    if kind == "click_point" {
        let point = action
            .get("point")
            .and_then(Value::as_object)
            .ok_or_else(|| err(INVALID_REQUEST, "invalid_point"))?;
        let x = point.get("x").and_then(Value::as_f64).ok_or_else(|| err(INVALID_REQUEST, "invalid_point"))?;
        let y = point.get("y").and_then(Value::as_f64).ok_or_else(|| err(INVALID_REQUEST, "invalid_point"))?;
        if !x.is_finite() || !y.is_finite() {
            return Err(err(INVALID_REQUEST, "invalid_point"));
        }
        let scale = window_scale(win);
        let screen_x = win.rect.left + (x * scale).round() as i32;
        let screen_y = win.rect.top + (y * scale).round() as i32;
        if screen_x < win.rect.left || screen_x >= win.rect.right || screen_y < win.rect.top || screen_y >= win.rect.bottom {
            return Ok(drive_refused("not_operable"));
        }
        let scan = collect_secure_rects(ctx, &win)?;
        if !scan.complete {
            return Ok(drive_refused("sensitive_target"));
        }
        if scan.rects.iter().any(|r| screen_x >= r.left && screen_x < r.right && screen_y >= r.top && screen_y < r.bottom) {
            return Ok(drive_refused("sensitive_target"));
        }
        crate::check_cancelled()?;
        if !ensure_foreground(win) {
            return Ok(drive_refused("window_changed"));
        }
        if !point_hits_window(win, screen_x, screen_y) {
            return Ok(drive_refused("window_changed"));
        }
        if DRIVE_ABORTED.load(Ordering::SeqCst) {
            return Ok(drive_refused("user_took_over"));
        }
        crate::check_cancelled()?;
        enter_drive_window();
        if send_mouse_abs(screen_x, screen_y, MOUSEEVENTF_MOVE) == 0 {
            return Ok(drive_refused("not_operable"));
        }
        if crate::cancelled() { return Ok(json!({ "state": "unknown" })); }
        HELD_LEFT_BUTTON.store(true, Ordering::SeqCst);
        if send_mouse_button(MOUSEEVENTF_LEFTDOWN) == 0 {
            HELD_LEFT_BUTTON.store(false, Ordering::SeqCst);
            return Ok(drive_refused("not_operable"));
        }
        std::thread::sleep(Duration::from_millis(25));
        let _ = send_mouse_button(MOUSEEVENTF_LEFTUP);
        HELD_LEFT_BUTTON.store(false, Ordering::SeqCst);
        return Ok(json!({ "state": if DRIVE_ABORTED.load(Ordering::SeqCst) { "unknown" } else { "dispatched" } }));
    }

    // kind == "press"
    let key = str_of(action, "key").ok_or_else(|| err(INVALID_REQUEST, "invalid_key"))?;
    let Some((mods, main_vk)) = parse_key_spec(key) else {
        return Ok(drive_refused("unsupported_action"));
    };
    crate::check_cancelled()?;
    if !ensure_foreground(win) {
        return Ok(drive_refused("window_changed"));
    }
    if focused_element_is_password(ctx) {
        return Ok(drive_refused("sensitive_target"));
    }
    if DRIVE_ABORTED.load(Ordering::SeqCst) {
        return Ok(drive_refused("user_took_over"));
    }
    crate::check_cancelled()?;
    enter_drive_window();
    for &mod_vk in &mods {
        if crate::cancelled() { return Ok(json!({ "state": "unknown" })); }
        if let Ok(mut guard) = held_keys().lock() {
            guard.push(mod_vk);
        }
        if send_key_input(mod_vk, false) == 0 {
            return Ok(drive_refused("not_operable"));
        }
    }
    if crate::cancelled() { return Ok(json!({ "state": "unknown" })); }
    if let Ok(mut guard) = held_keys().lock() {
        guard.push(main_vk);
    }
    if send_key_input(main_vk, false) == 0 {
        return Ok(drive_refused("not_operable"));
    }
    std::thread::sleep(Duration::from_millis(20));
    let _ = send_key_input(main_vk, true);
    if let Ok(mut guard) = held_keys().lock() {
        guard.retain(|&vk| vk != main_vk);
    }
    for &mod_vk in mods.iter().rev() {
        let _ = send_key_input(mod_vk, true);
        if let Ok(mut guard) = held_keys().lock() {
            guard.retain(|&vk| vk != mod_vk);
        }
    }
    Ok(json!({ "state": if DRIVE_ABORTED.load(Ordering::SeqCst) { "unknown" } else { "dispatched" } }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_self_injected_requires_flag_and_magic() {
        let magic = self_magic();
        // 同时带 INJECTED 标志与完整魔数 -> 确认为本组件事件。
        assert!(is_self_injected(LLMHF_INJECTED, LLMHF_INJECTED, magic, magic));
        // 低 32 位透传 -> 仍匹配（兼容截断高 32 位的钩子/远程桌面驱动）。
        assert!(is_self_injected(LLMHF_INJECTED, LLMHF_INJECTED, (magic as u32) as usize, magic));
        // 未带 INJECTED 标志（真实用户输入）-> 绝不放行。
        assert!(!is_self_injected(0, LLMHF_INJECTED, magic, magic));
        // 带 INJECTED 标志但魔数不同（其他程序注入）-> 绝不放行。
        assert!(!is_self_injected(LLMHF_INJECTED, LLMHF_INJECTED, magic ^ 1, magic));
        assert!(!is_self_injected(LLKHF_INJECTED.0, LLKHF_INJECTED.0, 0, magic));
    }
}
