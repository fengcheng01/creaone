//! 电脑操作原生 helper（Windows）：经 stdio 按行传输 JSON-RPC，只实现白名单内的语义读取与后台动作。
//! 设计参考 Freefall（MIT License, Copyright (c) 2026 Freefall contributors）的边界划分，本文件为独立实现。
//! 协议见 src/integrations/computer-use/protocol.ts。
//!
//! 安全边界：
//! - 不提供通用命令执行、不读写文件、不联网；只访问宿主明确指定的窗口与控件；
//! - 按需目标窗口捕获：经 capture.rs 使用 PrintWindow(PW_RENDERFULLCONTENT) 并遮罩密码框，绝不回退全屏；
//! - 密码框的值在源头就不回传；输入类字段的值只在宿主要求时读取；
//! - 默认后台语义操作（background）；仅在低级输入守卫成功启动时才对外开放真实键鼠（drive）。

mod capture;
mod drive;
mod request_state;
use request_state::{cancelled, Requests};

use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::core::{BSTR, Error as ComError, HRESULT, Interface, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONULL};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    IUIAutomation, IUIAutomationElement, IUIAutomationGridPattern, IUIAutomationInvokePattern,
    IUIAutomationScrollItemPattern, IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern,
    IUIAutomationTextPattern, IUIAutomationTogglePattern, IUIAutomationTreeWalker, IUIAutomationValuePattern,
    CUIAutomation, ToggleState_Off, ToggleState_On, UIA_GridPatternId, UIA_InvokePatternId, UIA_ScrollItemPatternId,
    UIA_ScrollPatternId, UIA_ScrollPatternNoScroll, UIA_SelectionItemPatternId, UIA_TextPatternId,
    UIA_TogglePatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::Input::KeyboardAndMouse::{MapVirtualKeyW, MAPVK_VK_TO_VSC, VK_RETURN};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, GetWindowTextLengthW,
    GetWindowTextW, IsIconic, IsWindow, IsWindowVisible, PostMessageW, GWL_EXSTYLE, WM_CHAR, WM_KEYDOWN, WM_KEYUP,
    WS_EX_TOOLWINDOW,
};

fn check_cancelled() -> Result<(), RpcError> {
    if cancelled() { Err(err(NOT_DISPATCHED, "cancelled")) } else { Ok(()) }
}

const TEXT_ELEMENT: i32 = 50020;

/// 在文档子树内轻量收集可见文本（跳过密码框），供 Edge/Chromium 文档控件 TextPattern 不可用或为空时回退。
fn collect_document_text(walker: &IUIAutomationTreeWalker, root: &IUIAutomationElement, max_nodes: usize, max_bytes: usize) -> (String, Option<&'static str>) {
    let mut parts = Vec::new();
    let mut bytes = 0;
    let mut reason = None;
    let mut queue = vec![(root.clone(), 0usize)];
    let mut cursor = 0;
    while cursor < queue.len() && !cancelled() {
        let (el, depth) = queue[cursor].clone();
        cursor += 1;
        if depth > 0 {
            if unsafe { el.CurrentIsPassword() }.map(|v| v.as_bool()).unwrap_or(true) {
                continue;
            }
            if matches!(control_of(&el), TEXT_ELEMENT | BUTTON | 50005) {
                if let Ok(name) = unsafe { el.CurrentName() } {
                    let text = name.to_string();
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        bytes += trimmed.len() + usize::from(!parts.is_empty());
                        if bytes > max_bytes {
                            reason = Some("byte_limit");
                            break;
                        }
                        parts.push(trimmed.to_string());
                    }
                }
            }
        }
        // 多探一个节点，区分正好读满与还有子节点未读。根节点不占用正文预算。
        let room = if depth >= 24 { 0 } else { (max_nodes + 1 - queue.len()).min(64) };
        let children = children(walker, &el, room + 1);
        if children.len() > room {
            reason.get_or_insert(if depth >= 24 { "depth_limit" } else { "node_limit" });
        }
        queue.extend(children.into_iter().take(room).map(|child| (child, depth + 1)));
    }
    (parts.join("\n"), reason)
}

const HELPER_VERSION: &str = "0.1.0";
const PROTOCOL_VERSION: i64 = 1;
const INVALID_REQUEST: i32 = -32602;
const METHOD_NOT_FOUND: i32 = -32601;
const NOT_DISPATCHED: i32 = 4001;
const UNKNOWN_OUTCOME: i32 = 4002;
const PERMISSION_MISSING: i32 = 4003;
const UNSUPPORTED: i32 = 4004;
/// UIA_E_TIMEOUT：请求已交给目标应用但没有得到答复，结果无法确认。
const UIA_TIMEOUT: HRESULT = HRESULT(0x8013_1505u32 as i32);
/// 观察单次调用的时间预算：超过后停止并如实标注为能力受限。
const OBSERVE_BUDGET: Duration = Duration::from_secs(6);
/** 正文 UTF-8 字节预算上限：超出部分按「部分」如实标注，宿主再按 maxChars 分页读取。 */
const TEXT_BYTE_LIMIT: usize = 256 * 1024;
/// Chromium/Gecko 的网页文档无障碍树会在窗口出现后异步初始化；浏览器窗口未见 web_area 时短轮询重试。
const BROWSER_DOCUMENT_POLLS: usize = 8;
const BROWSER_DOCUMENT_POLL_INTERVAL: Duration = Duration::from_millis(80);
const BROWSER_PROCESSES: &[&str] = &[
    "msedge.exe", "chrome.exe", "brave.exe", "opera.exe", "vivaldi.exe", "arc.exe", "firefox.exe",
];

/// 仅按可执行文件名判断是否浏览器进程；用于区分浏览器异步网页文档与普通桌面应用。
fn is_browser_process(exe_name: &str) -> bool {
    let lower = exe_name.to_ascii_lowercase();
    BROWSER_PROCESSES.contains(&lower.as_str())
}

/// 可以经 Invoke 或 SelectionItem 执行点击的角色。
const CLICKABLE: &[&str] = &[
    "button", "checkbox", "radio", "tab", "link", "menu_item", "row", "tree_item", "cell", "toolbar_item_toggle",
];
/// 输入类字段：默认不回传值，宿主显式要求时才读取。
const FIELD_ROLES: &[&str] = &["text_field", "textarea", "search_field", "combobox", "date_field", "spinner"];
// UI Automation 控件类型（UIA_*ControlTypeId）。
const BUTTON: i32 = 50000;
const LIST_ITEM: i32 = 50007;
const SCROLL_BAR: i32 = 50014;
const LIST: i32 = 50008;
const TREE: i32 = 50023;
const TREE_ITEM: i32 = 50024;
const DATA_GRID: i32 = 50028;
const DATA_ITEM: i32 = 50029;
const DOCUMENT: i32 = 50030;
const HEADER: i32 = 50034;
const HEADER_ITEM: i32 = 50035;
const TABLE: i32 = 50036;

struct RpcError(i32, String);

fn err(code: i32, message: &str) -> RpcError {
    RpcError(code, message.to_string())
}

/// UIA 调用失败：超时意味着结果未知，其余失败按「目标应用没有处理」对待。
fn com(error: ComError) -> RpcError {
    if error.code() == UIA_TIMEOUT {
        err(UNKNOWN_OUTCOME, "uia_timeout")
    } else {
        err(NOT_DISPATCHED, "uia_rejected")
    }
}

type R = Result<Value, RpcError>;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn elapsed_ms(started: Instant) -> i64 {
    i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX)
}

fn send(value: &Value) {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn emit(params: Value) {
    send(&json!({ "jsonrpc": "2.0", "method": "event", "params": params }));
}

/// 按字符数截断，返回是否发生了截断。
fn clip(source: &str, max: usize) -> (String, bool) {
    match source.char_indices().nth(max) {
        Some((index, _)) => (source[..index].to_string(), true),
        None => (source.to_string(), false),
    }
}

/// ISO 8601 时间戳：不引入额外依赖，由系统时间拼出。
fn timestamp() -> String {
    let ms = now_ms();
    let (year, month, day, hour, minute, second) = civil_from(ms.div_euclid(1000));
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z", ms.rem_euclid(1000))
}

/// Unix 秒转公历日期与时间（Howard Hinnant 的 days_from_civil 逆运算）。
fn civil_from(seconds: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = seconds.div_euclid(86_400);
    let time = seconds.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    (year, month as u32, day as u32, (time / 3600) as u32, (time % 3600 / 60) as u32, (time % 60) as u32)
}

// ---------- 参数 ----------

fn int_of(map: &Map<String, Value>, key: &str, fallback: i64) -> i64 {
    map.get(key).and_then(Value::as_i64).unwrap_or(fallback)
}

fn str_of<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

fn path_of(value: Option<&Value>) -> Option<Vec<u32>> {
    let items = value?.as_array()?;
    let mut path = Vec::new();
    for item in items.iter().take(32) {
        let index = u32::try_from(item.as_u64()?).ok()?;
        if index > 4096 {
            return None;
        }
        path.push(index);
    }
    (!path.is_empty()).then_some(path)
}

// ---------- 进程与窗口 ----------

struct Win {
    hwnd: HWND,
    pid: u32,
    id: String,
    epoch: i64,
    title: String,
    rect: RECT,
    minimized: bool,
    on_screen: bool,
}

/// 进程创建时间（Unix 秒）。同一 pid 被新进程复用时启动时间不同，旧窗口身份随之失效。
fn start_time(pid: u32) -> Option<i64> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut creation = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut exit = creation;
        let mut kernel = creation;
        let mut user = creation;
        let read = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).is_ok();
        let _ = CloseHandle(handle);
        if !read {
            return None;
        }
        let ticks = (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
        Some(i64::try_from(ticks / 10_000_000).ok()? - 11_644_473_600)
    }
}

/// 可执行文件的完整路径；读不到时返回 None。
fn image_path(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = [0u16; 1024];
        let mut length = buffer.len() as u32;
        let read = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length).is_ok();
        let _ = CloseHandle(handle);
        if !read {
            return None;
        }
        Some(String::from_utf16_lossy(&buffer[..length as usize]))
    }
}

/// 应用标识与显示名：可执行文件名（小写）与不带扩展名的文件名。读不到路径时退回 pid，保证标识非空。
fn app_identity(pid: u32) -> (String, String) {
    let name = image_path(pid)
        .as_deref()
        .and_then(|path| Path::new(path).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    if name.is_empty() {
        return (format!("pid-{pid}"), format!("进程 {pid}"));
    }
    let stem = name.rsplit_once('.').map(|(stem, _)| stem.to_string()).unwrap_or_else(|| name.clone());
    (name.to_lowercase(), stem)
}

fn class_name(hwnd: HWND) -> String {
    unsafe {
        let mut buffer = [0u16; 256];
        let length = GetClassNameW(hwnd, &mut buffer);
        String::from_utf16_lossy(&buffer[..length.max(0) as usize])
    }
}

fn window_title(hwnd: HWND) -> String {
    unsafe {
        let length = GetWindowTextLengthW(hwnd);
        if length <= 0 {
            return String::new();
        }
        let mut buffer = vec![0u16; length as usize + 1];
        let copied = GetWindowTextW(hwnd, &mut buffer);
        String::from_utf16_lossy(&buffer[..copied.max(0) as usize])
    }
}

fn window_rect(hwnd: HWND) -> RECT {
    unsafe {
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        let _ = GetWindowRect(hwnd, &mut rect);
        rect
    }
}

fn fnv1a(source: &str) -> i64 {
    let mut hash: u32 = 2_166_136_261;
    for byte in source.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    i64::from(hash & 0x7fff_ffff)
}

fn on_screen(hwnd: HWND, rect: RECT, minimized: bool) -> bool {
    if minimized || rect.right <= rect.left || rect.bottom <= rect.top {
        return false;
    }
    unsafe {
        // 窗口所在显示器不存在（例如已断开的显示器）时 MonitorFromWindow 返回空句柄。
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL);
        if monitor.is_invalid() {
            return false;
        }
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        GetMonitorInfoW(monitor, &mut info).as_bool()
    }
}

/// 被系统合成器隐藏的窗口（虚拟桌面之外的窗口等）不可授权。
fn cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut value = 0u32;
        let read = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut value as *mut u32 as *mut _,
            std::mem::size_of::<u32>() as u32,
        );
        read.is_err() || value != 0
    }
}

unsafe extern "system" fn collect_handle(hwnd: HWND, state: LPARAM) -> windows::core::BOOL {
    // SAFETY: 回调只在 EnumWindows 调用期间同步执行，state 指向调用方栈上的句柄列表。
    unsafe { &mut *(state.0 as *mut Vec<HWND>) }.push(hwnd);
    true.into()
}

/// 枚举当前桌面会话的顶层窗口并按进程筛选；不列出工具窗口、被系统隐藏的窗口与本进程自己的窗口。
fn windows_of(pid: Option<u32>) -> Vec<Win> {
    let mut handles: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect_handle), LPARAM(&mut handles as *mut Vec<HWND> as isize));
    }
    handles
        .into_iter()
        .filter(|hwnd| !hwnd.0.is_null() && unsafe { IsWindow(Some(*hwnd)) }.as_bool())
        .filter_map(|hwnd| {
            let mut owner = 0u32;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut owner)) };
            if owner == 0 || owner == std::process::id() || pid.is_some_and(|wanted| wanted != owner) {
                return None;
            }
            let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
            let tool = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_TOOLWINDOW.0 != 0;
            if !visible || tool || cloaked(hwnd) {
                return None;
            }
            let rect = window_rect(hwnd);
            let minimized = unsafe { IsIconic(hwnd) }.as_bool();
            let start = start_time(owner);
            Some(Win {
                hwnd,
                pid: owner,
                id: (hwnd.0 as isize).to_string(),
                // 窗口代次：由类名、进程与启动时间计算。窗口号被新窗口复用时代次不同。
                epoch: fnv1a(&format!("{}|{owner}|{}", class_name(hwnd), start.unwrap_or(0))),
                title: window_title(hwnd),
                rect,
                minimized,
                on_screen: on_screen(hwnd, rect, minimized),
            })
        })
        .collect()
}

fn window_identity(win: &Win) -> Value {
    let (app_id, app_name) = app_identity(win.pid);
    json!({
        "pid": win.pid,
        "processStartTime": start_time(win.pid),
        "appId": app_id,
        "nativeWindowId": win.id,
        "windowEpoch": win.epoch,
        "title": clip(&win.title, 1024).0,
        "appName": clip(&app_name, 256).0,
    })
}

fn window_closed_event(identity: &Map<String, Value>) -> Value {
    json!({
        "type": "window_closed",
        "window": {
            "pid": int_of(identity, "pid", 0),
            "appId": str_of(identity, "appId").unwrap_or(""),
            "nativeWindowId": str_of(identity, "nativeWindowId").unwrap_or(""),
            "windowEpoch": int_of(identity, "windowEpoch", 0),
        },
    })
}

/// 找到身份对应的当前真实窗口；进程或窗口代次变化按未发出处理，找不到时上报 window_closed。
fn resolve(identity: &Map<String, Value>) -> Result<Win, RpcError> {
    let pid = u32::try_from(int_of(identity, "pid", 0)).map_err(|_| err(INVALID_REQUEST, "invalid_window"))?;
    let wanted = str_of(identity, "nativeWindowId").ok_or_else(|| err(INVALID_REQUEST, "invalid_window"))?.to_string();
    if let Some(expected) = identity.get("processStartTime").and_then(Value::as_i64) {
        if start_time(pid).is_some_and(|start| start != expected) {
            return Err(err(NOT_DISPATCHED, "process_changed"));
        }
    }
    let found = windows_of(Some(pid)).into_iter().find(|win| win.id == wanted);
    let Some(found) = found else {
        emit(window_closed_event(identity));
        return Err(err(NOT_DISPATCHED, "window_not_found"));
    };
    let epoch = int_of(identity, "windowEpoch", -1);
    if epoch >= 0 && epoch != found.epoch {
        return Err(err(NOT_DISPATCHED, "window_changed"));
    }
    Ok(found)
}

// ---------- UI Automation ----------

struct Ctx {
    automation: Option<IUIAutomation>,
    walker: Option<IUIAutomationTreeWalker>,
    idle_exit_ms: Arc<AtomicI64>,
    last_message_ms: Arc<AtomicI64>,
}

impl Ctx {
    /// 首次使用时初始化 COM 与 UI Automation；失败只让语义能力不可用，不影响协议本身。
    fn uia(&mut self) -> Result<(&IUIAutomation, &IUIAutomationTreeWalker), RpcError> {
        if self.automation.is_none() {
            let unavailable = |_| err(PERMISSION_MISSING, "uia_unavailable");
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let automation: IUIAutomation =
                    CoCreateInstance(&CUIAutomation, None::<&windows::core::IUnknown>, CLSCTX_INPROC_SERVER).map_err(unavailable)?;
                let walker = automation.ControlViewWalker().map_err(unavailable)?;
                self.automation = Some(automation);
                self.walker = Some(walker);
            }
        }
        let automation = self.automation.as_ref().expect("automation initialized");
        let walker = self.walker.as_ref().expect("walker initialized");
        Ok((automation, walker))
    }
}

fn first_child(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement) -> Option<IUIAutomationElement> {
    unsafe { walker.GetFirstChildElement(element) }.ok().filter(|child| !child.as_raw().is_null())
}

fn next_sibling(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement) -> Option<IUIAutomationElement> {
    unsafe { walker.GetNextSiblingElement(element) }.ok().filter(|sibling| !sibling.as_raw().is_null())
}

/// 按控件视图列出直接子控件，最多 limit 个。
fn children(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement, limit: usize) -> Vec<IUIAutomationElement> {
    if limit == 0 || cancelled() { return Vec::new(); }
    let mut result = Vec::new();
    let mut cursor = first_child(walker, element);
    while let Some(child) = cursor {
        if result.len() >= limit || cancelled() {
            break;
        }
        cursor = next_sibling(walker, &child);
        result.push(child);
    }
    result
}

/// 沿子索引路径定位控件；窗口本身不是路径的一部分，第一层子控件的路径是 [i]。
fn navigate(walker: &IUIAutomationTreeWalker, root: &IUIAutomationElement, path: &[u32]) -> Option<IUIAutomationElement> {
    let mut current = root.clone();
    for index in path {
        if cancelled() { return None; }
        let mut cursor = first_child(walker, &current);
        for _ in 0..*index {
            if cancelled() { return None; }
            cursor = cursor.and_then(|sibling| next_sibling(walker, &sibling));
        }
        current = cursor?;
    }
    Some(current)
}

/// 广度优先遍历（带路径），回调返回 true 表示找到并停止；遍历范围由深度与节点数上限约束。
fn find(
    walker: &IUIAutomationTreeWalker,
    root: &IUIAutomationElement,
    max_depth: usize,
    max_nodes: usize,
    mut visit: impl FnMut(&IUIAutomationElement, &[u32]) -> bool,
) -> Option<(IUIAutomationElement, Vec<u32>)> {
    let mut queue: Vec<(IUIAutomationElement, Vec<u32>)> =
        children(walker, root, max_nodes).into_iter().map(|child| (child, Vec::new())).collect();
    // 第一层的路径是它在窗口下的子索引。
    for (index, (_, path)) in queue.iter_mut().enumerate() {
        path.push(index as u32);
    }
    let mut cursor = 0;
    while cursor < queue.len() && cursor < max_nodes && !cancelled() {
        let (element, path) = queue[cursor].clone();
        cursor += 1;
        if visit(&element, &path) {
            return Some((element, path));
        }
        if path.len() < max_depth {
            let base = path.clone();
            let room = max_nodes.saturating_sub(queue.len());
            for (index, child) in children(walker, &element, room).into_iter().enumerate() {
                let mut child_path = base.clone();
                child_path.push(index as u32);
                queue.push((child, child_path));
            }
        }
    }
    None
}

fn control_of(element: &IUIAutomationElement) -> i32 {
    unsafe { element.CurrentControlType() }.map(|value| value.0).unwrap_or(50025)
}

/// 把 UI Automation 控件类型映射到跨平台统一角色；密码框一律是安全输入框。
fn map_role(control: i32, secure: bool, class: &str) -> &'static str {
    if secure {
        return "secure_text_field";
    }
    match control {
        BUTTON => "button",                        // Button
        50001 => "date_field",                    // Calendar
        50002 => "checkbox",                      // CheckBox
        50003 => "combobox",                      // ComboBox
        50004 => "text_field",                    // Edit
        50005 => "link",                          // Hyperlink
        50006 => "image",                         // Image
        LIST_ITEM => "row",                       // ListItem
        LIST => "list",                           // List
        50009 | 50010 => "menu_bar",              // Menu, MenuBar
        50011 => "menu_item",                     // MenuItem
        50012 => "progress_bar",                  // ProgressBar
        50013 => "radio",                         // RadioButton
        50014 => "scroll_bar",                    // ScrollBar
        50015 => "slider",                        // Slider
        50016 => "spinner",                       // Spinner
        50017 | 50022 | 50026 | 50027 => "group", // StatusBar, ToolTip, Group, Pane
        50018 => "tab_group",                     // Tab
        50019 => "tab",                           // TabItem
        50020 => "static_text",                   // Text
        50021 => "toolbar",                       // ToolBar
        TREE => "tree",                           // Tree
        TREE_ITEM => "tree_item",                 // TreeItem
        50025 => "generic",                       // Custom
        DATA_GRID => "table",                     // DataGrid
        DATA_ITEM => "cell",                      // DataItem
        DOCUMENT => "web_area",                   // Document（对齐 macOS AXWebArea）
        50031 => "splitter",                      // SplitButton
        50032 if class == "#32770" => "dialog",
        50032 | 50033 => "window",                // Window
        HEADER | HEADER_ITEM => "column_header",
        TABLE => "table",                         // Table
        _ => "generic",
    }
}

/// 控件此刻的完整描述：每个属性只向目标应用读取一次。
struct Desc {
    role: &'static str,
    name: String,
    value: Option<String>,
    checked: Option<&'static str>,
    enabled: bool,
    offscreen: bool,
    rect: Option<RECT>,
    invoke: bool,
    selectable: bool,
    scrollable: bool,
    focusable: bool,
    writable: bool,
}

fn value_pattern(element: &IUIAutomationElement) -> Option<IUIAutomationValuePattern> {
    unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }.ok()
}

/// 读取非敏感控件的动态显示文本：依次尝试 ValuePattern、TextPattern 与 WinForms Label 对应的 GetWindowTextW。
fn control_display_text(element: &IUIAutomationElement) -> Option<String> {
    if let Some(pattern) = value_pattern(element) {
        if let Ok(value) = unsafe { pattern.CurrentValue() } {
            let text = value.to_string();
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    if let Ok(pattern) = unsafe { element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
        if let Ok(range) = unsafe { pattern.DocumentRange() } {
            if let Ok(value) = unsafe { range.GetText(4096) } {
                let text = value.to_string();
                if !text.is_empty() {
                    return Some(text);
                }
            }
        }
    }
    if let Ok(hwnd) = unsafe { element.CurrentNativeWindowHandle() } {
        if !hwnd.is_invalid() {
            let text = window_title(hwnd);
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

/// 静态标签动态显示值归一化：仅当与固定 name 不同（或 name 为空）时写入 value，避免重复占字节。
fn pick_static_label_value(name: &str, display_text: Option<&str>) -> Option<String> {
    let text = display_text?.trim();
    if text.is_empty() || text == name.trim() {
        return None;
    }
    Some(text.to_string())
}

fn element_role(element: &IUIAutomationElement, secure: bool) -> &'static str {
    resolve_role(control_of(element), secure, || {
        unsafe { element.CurrentClassName() }.map(|value| value.to_string()).unwrap_or_default()
    })
}

fn resolve_role(control: i32, secure: bool, class: impl FnOnce() -> String) -> &'static str {
    if control == 50032 { map_role(control, secure, &class()) } else { map_role(control, secure, "") }
}

fn describe(element: &IUIAutomationElement) -> Desc {
    let flag = |read: windows::core::Result<windows::core::BOOL>| read.map(|value| value.as_bool());
    let secure = flag(unsafe { element.CurrentIsPassword() }).unwrap_or(false);
    let role = element_role(element, secure);
    let name = unsafe { element.CurrentName() }.map(|value| value.to_string()).unwrap_or_default();
    // 密码框的值在源头就不读取；静态标签回退 GetWindowTextW 读取 WinForms Label.Text 等动态文本。
    let value = if secure {
        None
    } else if role == "static_text" || role == "text" {
        let vp = value_pattern(element).and_then(|pattern| unsafe { pattern.CurrentValue() }.ok()).map(|v| v.to_string());
        let fallback = vp.or_else(|| control_display_text(element));
        pick_static_label_value(&name, fallback.as_deref())
    } else {
        value_pattern(element).and_then(|pattern| unsafe { pattern.CurrentValue() }.ok()).map(|value| value.to_string())
    };
    let toggle = unsafe { element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) }.ok();
    let checked = toggle.as_ref().and_then(|pattern| unsafe { pattern.CurrentToggleState() }.ok()).map(|state| {
        if state == ToggleState_On {
            "checked"
        } else if state == ToggleState_Off {
            "unchecked"
        } else {
            "mixed"
        }
    });
    Desc {
        role,
        name,
        value,
        checked,
        enabled: flag(unsafe { element.CurrentIsEnabled() }).unwrap_or(true),
        offscreen: flag(unsafe { element.CurrentIsOffscreen() }).unwrap_or(false),
        rect: unsafe { element.CurrentBoundingRectangle() }.ok().filter(|rect| rect.right > rect.left && rect.bottom > rect.top),
        invoke: unsafe { element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }.is_ok(),
        selectable: unsafe { element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) }.is_ok(),
        scrollable: unsafe { element.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId) }.is_ok(),
        focusable: flag(unsafe { element.CurrentIsKeyboardFocusable() }).unwrap_or(false),
        writable: value_pattern(element).is_some_and(|pattern| {
            flag(unsafe { pattern.CurrentIsReadOnly() }).map(|read_only| !read_only).unwrap_or(false)
        }),
    }
}

/// 控件声明的可执行动作：只来自应用真实支持的模式，密码框不声明任何动作。
fn actions(desc: &Desc) -> Vec<&'static str> {
    if desc.role == "secure_text_field" {
        return Vec::new();
    }
    let mut actions = Vec::new();
    if CLICKABLE.contains(&desc.role) && (desc.invoke || desc.selectable) {
        actions.push("click");
    }
    if desc.checked.is_some() {
        actions.push("toggle");
    }
    if FIELD_ROLES.contains(&desc.role) && desc.writable {
        actions.push("set_value");
    }
    if desc.role == "combobox" {
        actions.push("select");
    }
    if desc.scrollable {
        actions.push("scroll");
    }
    if desc.focusable {
        actions.push("focus");
    }
    actions
}

fn mark(redactions: &mut Vec<&'static str>, kind: &'static str) {
    if !redactions.contains(&kind) {
        redactions.push(kind);
    }
}

/// 由控件描述生成线元素：应用值策略、长度上限，并统一输出相对窗口左上角的逻辑点坐标（96 DPI = 1.0）。
fn wire(desc: &Desc, path: &[u32], include_values: bool, max_chars: usize, origin: (i32, i32), scale: f64, redactions: &mut Vec<&'static str>) -> Value {
    let mut object = Map::new();
    object.insert("path".into(), json!(path));
    object.insert("role".into(), json!(desc.role));
    let (name, name_cut) = clip(&desc.name, max_chars);
    if !name.is_empty() {
        object.insert("name".into(), json!(name));
    }
    let mut redacted: Option<&'static str> = name_cut.then_some("long_text");
    if desc.role == "secure_text_field" {
        object.insert("secure".into(), json!(true));
        redacted = Some("secure_value");
    } else if FIELD_ROLES.contains(&desc.role) && !include_values {
        if desc.value.as_deref().is_some_and(|value| !value.is_empty()) {
            redacted = Some("field_value");
        }
    } else if let Some(value) = desc.value.as_deref().filter(|value| !value.is_empty()) {
        let (value, cut) = clip(value, max_chars);
        object.insert("value".into(), json!(value));
        if cut {
            redacted = Some("long_text");
        }
    }
    if let Some(kind) = redacted {
        object.insert("redacted".into(), json!(kind));
        mark(redactions, kind);
    }
    if let Some(checked) = desc.checked {
        object.insert("checked".into(), json!(checked));
    }
    object.insert("enabled".into(), json!(desc.enabled));
    if desc.offscreen {
        object.insert("offscreen".into(), json!(true));
    }
    if let Some(rect) = desc.rect {
        object.insert("box".into(), capture::phys_rect_to_logical_box(rect, origin, scale));
    }
    object.insert("actions".into(), json!(actions(desc)));
    Value::Object(object)
}

fn window_root(ctx: &mut Ctx, win: &Win) -> Result<(IUIAutomationElement, RECT), RpcError> {
    let (automation, _) = ctx.uia()?;
    let element = unsafe { automation.ElementFromHandle(win.hwnd) }.map_err(com)?;
    Ok((element, win.rect))
}

// ---------- 方法 ----------

fn permissions_value(ctx: &mut Ctx) -> Value {
    // 窗口捕获依赖 UI Automation 完成密码框遮罩；输入观察依赖低级钩子守卫是否就绪。
    let uia_ok = ctx.uia().is_ok();
    let guard_ok = drive::ensure_input_guard();
    json!({ "accessibility": uia_ok, "screenRecording": uia_ok, "inputObservation": guard_ok })
}

fn targets(ctx: &mut Ctx) -> R {
    ctx.uia()?;
    let mut apps: Vec<Value> = Vec::new();
    let mut index: BTreeMap<u32, usize> = BTreeMap::new();
    let mut truncated = false;
    for win in windows_of(None) {
        let entry = match index.get(&win.pid) {
            Some(position) => *position,
            None => {
                if apps.len() >= 128 {
                    truncated = true;
                    break;
                }
                let (app_id, app_name) = app_identity(win.pid);
                index.insert(win.pid, apps.len());
                apps.push(json!({
                    "pid": win.pid,
                    "processStartTime": start_time(win.pid),
                    "appId": app_id,
                    "appName": clip(&app_name, 256).0,
                    "windows": [],
                }));
                apps.len() - 1
            }
        };
        let Some(windows) = apps[entry].get_mut("windows").and_then(Value::as_array_mut) else {
            continue;
        };
        windows.push(json!({
            "nativeWindowId": win.id,
            "windowEpoch": win.epoch,
            "title": clip(&win.title, 1024).0,
            "minimized": win.minimized,
            "onScreen": win.on_screen,
        }));
    }
    Ok(json!({ "targets": apps, "truncated": truncated }))
}

/// 派发前核对窗口身份：同一进程、同一窗口、同一代次，且没有被最小化或移出屏幕。
fn verify(params: &Map<String, Value>) -> R {
    let identity = params.get("window").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    match resolve(identity) {
        Ok(win) if win.minimized => Ok(json!({ "ok": false, "reason": "minimized" })),
        Ok(win) if !win.on_screen => Ok(json!({ "ok": false, "reason": "off_screen" })),
        Ok(win) => Ok(json!({ "ok": true, "window": window_identity(&win) })),
        Err(RpcError(NOT_DISPATCHED, message)) => Ok(json!({ "ok": false, "reason": match message.as_str() {
            "process_changed" => "process_changed",
            "window_changed" => "window_changed",
            _ => "not_found",
        } })),
        Err(error) => Err(error),
    }
}

fn observe(ctx: &mut Ctx, params: &Map<String, Value>) -> R {
    let identity = params.get("window").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    let win = resolve(identity)?;
    let (root, rect) = window_root(ctx, &win)?;
    let (_, walker) = ctx.uia()?;
    let limits = params.get("limits").and_then(Value::as_object);
    let limit = |key: &str, fallback: i64, max: i64| {
        limits.map(|limits| int_of(limits, key, fallback)).unwrap_or(fallback).clamp(1, max) as usize
    };
    let max_depth = limit("maxDepth", 24, 64);
    let max_nodes = limit("maxNodes", 600, 2000);
    let max_chars = limit("maxStringChars", 256, 8192);
    let include_values = params.get("includeValues").and_then(Value::as_bool).unwrap_or(false);
    let origin = (rect.left, rect.top);
    let scale = capture::window_scale(&win);
    let mut redactions: Vec<&'static str> = Vec::new();
    let mut elements: Vec<Value> = Vec::new();
    let mut truncated: Option<&'static str> = None;
    let started = Instant::now();
    let is_browser = is_browser_process(&app_identity(win.pid).0);
    let mut has_web_area = false;
    let mut full_observe = false;

    if let Some(path) = path_of(params.get("focus").and_then(|focus| focus.get("path"))) {
        // 定点回读：只返回该控件及其直接子控件，供宿主在派发前核对目标此刻的状态。
        if let Some(element) = navigate(walker, &root, &path) {
            let desc = describe(&element);
            elements.push(wire(&desc, &path, include_values, max_chars, origin, scale, &mut redactions));
            for (index, child) in children(walker, &element, max_nodes).into_iter().enumerate() {
                let mut child_path = path.clone();
                child_path.push(index as u32);
                let desc = describe(&child);
                elements.push(wire(&desc, &child_path, include_values, max_chars, origin, scale, &mut redactions));
            }
        }
    } else {
        full_observe = true;
        let attempts = if is_browser { BROWSER_DOCUMENT_POLLS } else { 1 };
        for attempt in 1..=attempts {
            elements.clear();
            redactions.clear();
            truncated = None;
            // 广度优先：先看到窗口上的主要容器，再逐层深入；达到任一上限即停止并如实标注。
            let mut root_children = children(walker, &root, max_nodes.saturating_add(1));
            if root_children.len() > max_nodes {
                truncated.get_or_insert("node_limit");
                root_children.truncate(max_nodes);
            }
            let mut queue: Vec<(IUIAutomationElement, Vec<u32>)> = root_children
                .into_iter()
                .enumerate()
                .map(|(index, child)| (child, vec![index as u32]))
                .collect();
            let mut cursor = 0;
            while cursor < queue.len() {
                let (element, path) = queue[cursor].clone();
                cursor += 1;
                if elements.len() >= max_nodes {
                    truncated.get_or_insert("node_limit");
                    break;
                }
                if path.len() > max_depth {
                    truncated.get_or_insert("depth_limit");
                    continue;
                }
                if started.elapsed() > OBSERVE_BUDGET || cancelled() {
                    truncated.get_or_insert("capability");
                    break;
                }
                let desc = describe(&element);
                if desc.role == "web_area" {
                    has_web_area = true;
                }
                elements.push(wire(&desc, &path, include_values, max_chars, origin, scale, &mut redactions));
                if path.len() < max_depth {
                    // 收紧预入队上限至 max_nodes * 2，避免 Chromium 等复杂树白白遍历数千个不会被输出的子节点。
                    let room = max_nodes.saturating_mul(2).saturating_sub(queue.len());
                    let mut next_children = children(walker, &element, room.saturating_add(1));
                    if next_children.len() > room {
                        truncated.get_or_insert("node_limit");
                        next_children.truncate(room);
                    }
                    for (index, child) in next_children.into_iter().enumerate() {
                        let mut child_path = path.clone();
                        child_path.push(index as u32);
                        queue.push((child, child_path));
                    }
                }
            }
            // 浏览器窗口首次观察时 Chromium 无障碍树可能尚未挂出网页文档：在预算内短轮询重试，
            // 仍拿不到时如实标注 partial/capability，绝不把只有窗口外壳的树当作完整观察。
            if !is_browser || has_web_area || attempt == attempts || started.elapsed() > OBSERVE_BUDGET || cancelled() {
                break;
            }
            std::thread::sleep(BROWSER_DOCUMENT_POLL_INTERVAL);
            if cancelled() {
                break;
            }
        }
    }
    if is_browser && full_observe && !has_web_area {
        truncated.get_or_insert("capability");
    }

    Ok(json!({
        "capturedAt": timestamp(),
        "dataVersion": null,
        "window": window_identity(&win),
        "completeness": if truncated.is_none() { "complete" } else { "partial" },
        "truncatedReason": truncated,
        "redactions": redactions,
        "elements": elements,
    }))
}

/// 按完整字符边界按 UTF-8 字节预算截断，返回 (截断文本, 是否截断)。
fn clip_utf8(source: &str, max_bytes: usize) -> (String, bool) {
    if source.len() <= max_bytes {
        return (source.to_string(), false);
    }
    let mut end = 0usize;
    for (index, ch) in source.char_indices() {
        let next = index + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    (source[..end].to_string(), true)
}

/// 读取 UI Automation FrameworkId（如 "WinForm" / "WPF" / "Win32"）。
fn framework_id(element: &IUIAutomationElement) -> String {
    unsafe { element.CurrentFrameworkId() }
        .map(|value| value.to_string())
        .unwrap_or_default()
}

/// 判断控件是否属于 .NET WinForms 框架：其 DataGridView 空单元格固定返回 "(null)"。
fn is_winforms(element: &IUIAutomationElement) -> bool {
    let id = framework_id(element);
    id.eq_ignore_ascii_case("winform") || id.eq_ignore_ascii_case("winforms")
}

/// 归一化单元格值：WinForms DataGridView 空单元格在 UIA ValuePattern 中固定暴露为 "(null)"，
/// 仅在确认是 WinForms 表格时还原为空串；其他应用保留字面 "(null)"、前导零、小数与空串。
fn normalize_cell_value(value: Option<&str>, name: &str, winforms_table: bool) -> String {
    match value {
        Some(raw) => {
            if winforms_table && raw == "(null)" {
                String::new()
            } else {
                raw.to_string()
            }
        }
        None => name.to_string(),
    }
}

/// 单个单元格取值：密码框标记脱敏并返回空串；支持 ValuePattern（Some）时保留空串/前导零/小数，
/// WinForms 空单元格 "(null)" 归一化为空串；仅不支持 ValuePattern（None）时回退 name。
fn cell_text(desc: &Desc, winforms_table: bool, redactions: &mut Vec<&'static str>) -> String {
    if desc.role == "secure_text_field" {
        mark(redactions, "secure_value");
        return String::new();
    }
    let normalized = normalize_cell_value(desc.value.as_deref(), desc.name.as_str(), winforms_table);
    clip(&normalized, 8192).0
}

/// 判断节点是否为 WinForms DataGridView 等暴露为 Custom/Group/Pane 的表格行容器。
fn is_custom_table_row(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement) -> bool {
    let ct = control_of(element);
    if matches!(ct, HEADER | HEADER_ITEM | 50014) {
        return false;
    }
    let sub = children(walker, element, 64);
    sub.iter().any(|cell| matches!(control_of(cell), DATA_ITEM | 50004 | 50020 | 50025))
}

/// 行或条目的显示文本：跳过行头列（HEADER_ITEM），逐列读取单元格文本。
fn item_texts(
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    winforms_table: bool,
    redactions: &mut Vec<&'static str>,
) -> Vec<String> {
    let cells: Vec<IUIAutomationElement> = children(walker, element, 256)
        .into_iter()
        .filter(|cell| control_of(cell) != HEADER_ITEM)
        .collect();
    if cells.is_empty() {
        let cell_wf = winforms_table || is_winforms(element);
        return vec![cell_text(&describe(element), cell_wf, redactions)];
    }
    cells
        .into_iter()
        .map(|cell| {
            let cell_wf = winforms_table || is_winforms(&cell);
            cell_text(&describe(&cell), cell_wf, redactions)
        })
        .collect()
}

fn row_json(values: Vec<String>) -> Value {
    // 行标识与绝对行号只在有可靠依据时才有意义：UI Automation 的行不带这两项，本版本一律为空。
    // 页内位置不是行号，宿主不会把它当作身份，也不会把显示值相同的行合并。
    json!({ "id": null, "index": null, "values": values })
}

/// 页键只用来发现「翻页后内容没有变化」：对整页全部行与全部单元格做 64 位流式 FNV-1a 散列，
/// 避免仅取首末行导致中间行不同的页面碰撞出相同页键。
fn content_key(rows: &[Value]) -> String {
    let mut hash: u64 = 14_695_981_039_346_656_037;
    let prime: u64 = 1_099_511_628_211;
    let mut feed = |byte: u8| {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(prime);
    };
    for row in rows {
        if let Some(cells) = row.get("values").and_then(Value::as_array) {
            for cell in cells {
                if let Some(text) = cell.as_str() {
                    for byte in text.bytes() {
                        feed(byte);
                    }
                }
                feed(0x1f);
            }
        }
        feed(0x1e);
    }
    format!("{}:{hash:x}", rows.len())
}

/// 滚动条给出的末尾依据。只有 UI Automation 明确报告「这个方向不能滚动」或「已经滚到底」才算有依据。
#[derive(Clone, Copy, PartialEq)]
enum ScrollEnd {
    NoScroll,
    Bottom,
    Middle,
}

/// 从 element 沿父级向上找最近的滚动容器，读取它的垂直滚动位置；拿不到滚动模式时返回 None。
/// 条目的滚动动作滚动的正是最近的滚动容器，所以结论对这一组条目成立。
fn scroll_end(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement) -> Option<ScrollEnd> {
    let mut current = element.clone();
    for _ in 0..16 {
        if let Ok(pattern) = unsafe { current.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId) } {
            let percent = unsafe { pattern.CurrentVerticalScrollPercent() }.ok()?;
            return Some(if percent == UIA_ScrollPatternNoScroll {
                ScrollEnd::NoScroll
            } else if percent >= 100.0 {
                ScrollEnd::Bottom
            } else {
                ScrollEnd::Middle
            });
        }
        current = unsafe { walker.GetParentElement(&current) }.ok()?;
    }
    None
}

/**
 * 把一次读取的结果补全为协议形状。total、end、from_start 是 helper 对「总量、末尾、是否从第一条开始」
 * 有把握的结论；没有依据时传 None。当前可访问的条目数不是数据总量，宿主据此只会返回 unknown。
 */
fn finish_paged(
    object: &mut Map<String, Value>, rows_read: usize, total: Option<usize>, end: Option<bool>, from_start: bool,
    limit_hit: bool, page_key: String,
) {
    let end = if limit_hit { Some(false) } else { end };
    let short = total.map(|total| rows_read < total).unwrap_or(false);
    let completeness = if limit_hit || end == Some(false) || short {
        "partial"
    } else if end == Some(true) && total.is_some() {
        "complete"
    } else {
        "unknown"
    };
    object.insert("visibleRange".into(), if from_start { json!({ "start": 0, "end": rows_read }) } else { Value::Null });
    object.insert("expectedTotal".into(), total.map(|total| json!(total)).unwrap_or(Value::Null));
    object.insert("endReached".into(), json!(end));
    object.insert("pageKey".into(), json!(page_key));
    object.insert("completeness".into(), json!(completeness));
    object.insert("truncatedReason".into(), if limit_hit { json!("node_limit") } else { Value::Null });
}

/// 判断列表容器下的直接子控件是否属于表头或滚动条等非数据装饰控件。
fn is_list_chrome_control(control_type: i32) -> bool {
    matches!(control_type, HEADER | HEADER_ITEM | SCROLL_BAR)
}

fn write_text(object: &mut Map<String, Value>, full: &str, known_total: bool, limit: Option<&str>) {
    let (clipped, byte_partial) = clip_utf8(full, TEXT_BYTE_LIMIT);
    let reason = if byte_partial { Some("byte_limit") } else { limit };
    let completeness = if reason.is_some() { "partial" } else if known_total { "complete" } else { "unknown" };
    object.insert("text".into(), json!(clipped));
    object.insert("textTotalChars".into(), json!(known_total.then(|| full.chars().count())));
    object.insert("completeness".into(), json!(completeness));
    object.insert("truncatedReason".into(), json!(reason));
}

fn read(ctx: &mut Ctx, params: &Map<String, Value>) -> R {
    let identity = params.get("window").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    let win = resolve(identity)?;
    let (root, _) = window_root(ctx, &win)?;
    let (_, walker) = ctx.uia()?;
    let is_browser = is_browser_process(&app_identity(win.pid).0);
    let mode = str_of(params, "mode").unwrap_or("table");
    let wanted: &[i32] = match mode {
        "table" => &[DATA_GRID, TABLE],
        "list" => &[LIST],
        "tree" => &[TREE],
        // 浏览器正文只能取网页文档（DOCUMENT）；地址栏是 Edit，绝不能当作网页正文。
        "text" => if is_browser { &[DOCUMENT] } else { &[DOCUMENT, 50004] },
        _ => return Err(err(INVALID_REQUEST, "invalid_mode")),
    };
    let max_rows = params.get("limits").and_then(|limits| limits.get("maxRows")).and_then(Value::as_i64).unwrap_or(2000).clamp(1, 2000) as usize;
    let requested = path_of(params.get("container").and_then(|container| container.get("path")));
    let scope = requested.as_deref().and_then(|path| navigate(walker, &root, path));
    // 指定的控件此刻不存在：旧观察已失效，不读取任何内容。
    if requested.is_some() && scope.is_none() {
        return Err(err(NOT_DISPATCHED, "target_changed"));
    }
    let scope = scope.unwrap_or_else(|| root.clone());
    // 轻量容器判定：禁止在 BFS 搜索中对每个非容器节点调用完整 describe()，避免 2000×13 次 COM IPC 爆炸。
    let is_container = |element: &IUIAutomationElement| wanted.contains(&control_of(element));
    // 指定的控件自己就是目标结构时直接读取；text 模式下指定了静态标签或带 TextPattern 的控件也允许直接读取。
    let mut container = match (is_container(&scope), mode, requested.is_some()) {
        (true, _, _) => Some(scope.clone()),
        (false, "text", true) if unsafe { scope.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }.is_ok()
            || matches!(map_role(control_of(&scope), false, ""), "static_text" | "text") => Some(scope.clone()),
        (false, "text", false) => {
            // 未指定正文容器时优先挑选非密码的多行文档或面积最大的文本编辑控件，避免误选单行标题/密码框。
            let mut candidates: Vec<(IUIAutomationElement, i64)> = Vec::new();
            find(walker, &scope, 16, 2000, |element, _| {
                if !is_container(element) {
                    return false;
                }
                if unsafe { element.CurrentIsPassword() }.map(|v| v.as_bool()).unwrap_or(false) {
                    return false;
                }
                let ctrl = control_of(element);
                let mut score = if ctrl == DOCUMENT { 1_000_000i64 } else { 0 };
                if let Ok(r) = unsafe { element.CurrentBoundingRectangle() } {
                    let h = (r.bottom - r.top).max(0) as i64;
                    let w = (r.right - r.left).max(0) as i64;
                    score += h * w;
                }
                candidates.push((element.clone(), score));
                false
            });
            candidates.into_iter().max_by_key(|(_, score)| *score).map(|(el, _)| el)
        }
        _ => find(walker, &scope, 16, 2000, |element, _| is_container(element)).map(|(element, _)| element),
    };
    // 浏览器网页文档异步挂载：未指定容器时短轮询等待 DOCUMENT；仍找不到则明确报 no_document，
    // 绝不回退到地址栏 Edit（其 ValuePattern 是 URL，会伪装成正文）。
    if container.is_none() && mode == "text" && requested.is_none() && is_browser {
        for _ in 0..BROWSER_DOCUMENT_POLLS {
            std::thread::sleep(BROWSER_DOCUMENT_POLL_INTERVAL);
            if cancelled() {
                break;
            }
            if let Some((element, _)) = find(walker, &scope, 16, 2000, |element, _| control_of(element) == DOCUMENT) {
                container = Some(element);
                break;
            }
        }
    }
    let Some(container) = container else {
        return Err(err(UNSUPPORTED, if is_browser && mode == "text" && requested.is_none() {
            "no_document"
        } else {
            "no_pattern"
        }));
    };

    let mut redactions: Vec<&'static str> = Vec::new();
    let mut object = Map::new();
    object.insert("capturedAt".into(), json!(timestamp()));
    object.insert("dataVersion".into(), Value::Null);
    match mode {
        "table" | "list" => {
            let winforms_table = mode == "table" && is_winforms(&container);
            let mut headers: Vec<String> = Vec::new();
            if mode == "table" {
                // 优先取 HEADER_ITEM 列标题，避免把 WinForms Header 容器名（如 "Top Row"）混入表头。
                let mut header_items: Vec<String> = Vec::new();
                let mut header_groups: Vec<String> = Vec::new();
                find(walker, &container, 5, 400, |element, _| {
                    let ct = control_of(element);
                    if ct == HEADER_ITEM {
                        let name = describe(element).name;
                        if !name.is_empty() {
                            header_items.push(clip(&name, 4096).0);
                        }
                    } else if ct == HEADER {
                        let name = describe(element).name;
                        if !name.is_empty() {
                            header_groups.push(clip(&name, 4096).0);
                        }
                    }
                    false
                });
                headers = if !header_items.is_empty() { header_items } else { header_groups };
            }
            let grid_pattern = if mode == "table" {
                unsafe { container.GetCurrentPatternAs::<IUIAutomationGridPattern>(UIA_GridPatternId) }.ok()
            } else {
                None
            };
            let grid_rows = grid_pattern
                .as_ref()
                .and_then(|grid| unsafe { grid.CurrentRowCount() }.ok())
                .filter(|count| *count >= 0)
                .map(|count| count as usize);
            let grid_cols = grid_pattern
                .as_ref()
                .and_then(|grid| unsafe { grid.CurrentColumnCount() }.ok())
                .filter(|count| *count >= 0)
                .map(|count| count as usize);

            // 表格提取顺序：1) GridPattern::GetItem 逐单元格直读；2) 标准直接行控件；
            // 3) WinForms DataGridView 等 Custom/Group 行容器；4) 容器下最多 3 层后代行。
            let mut rows: Vec<Value> = Vec::new();
            let mut limit_hit = false;
            if mode == "table" {
                if let (Some(grid), Some(rc), Some(cc)) = (&grid_pattern, grid_rows, grid_cols) {
                    if rc > 0 && cc > 0 {
                        let take_rows = rc.min(max_rows);
                        let mut grid_ok = true;
                        let mut extracted: Vec<Value> = Vec::with_capacity(take_rows);
                        for r in 0..take_rows {
                            let mut vals = Vec::with_capacity(cc);
                            for c in 0..cc {
                                check_cancelled()?;
                                match unsafe { grid.GetItem(r as i32, c as i32) } {
                                    Ok(cell) if !cell.as_raw().is_null() => {
                                        let cell_wf = winforms_table || is_winforms(&cell);
                                        vals.push(cell_text(&describe(&cell), cell_wf, &mut redactions));
                                    }
                                    _ => {
                                        grid_ok = false;
                                        break;
                                    }
                                }
                            }
                            if !grid_ok {
                                break;
                            }
                            extracted.push(row_json(vals));
                        }
                        if grid_ok {
                            rows = extracted;
                            limit_hit = rc > max_rows;
                        }
                    }
                }
            }

            if rows.is_empty() {
                let direct = children(walker, &container, max_rows + 64);
                let mut items: Vec<IUIAutomationElement> = direct
                    .iter()
                    .filter(|row| matches!(control_of(row), LIST_ITEM | TREE_ITEM | DATA_ITEM))
                    .cloned()
                    .collect();
                if mode == "list" && items.is_empty() {
                    items = direct
                        .into_iter()
                        .filter(|row| !is_list_chrome_control(control_of(row)))
                        .collect();
                } else if mode == "table" && items.is_empty() {
                    items = direct
                        .into_iter()
                        .filter(|row| is_custom_table_row(walker, row))
                        .collect();
                }
                if mode == "table" && items.is_empty() {
                    find(walker, &container, 3, max_rows.saturating_mul(8).min(4000), |element, _| {
                        if matches!(control_of(element), LIST_ITEM | DATA_ITEM) {
                            items.push(element.clone());
                        }
                        false
                    });
                }
                limit_hit = items.len() > max_rows;
                rows = items
                    .iter()
                    .take(max_rows)
                    .take_while(|_| !cancelled())
                    .map(|row| row_json(item_texts(walker, row, winforms_table, &mut redactions)))
                    .collect();
            }

            let rows_read = rows.len();
            // 总量与末尾只采信 UI Automation 明确给出的依据，不把当前可访问的条目数当作数据总量。
            let (total, end, from_start) = match grid_rows {
                Some(count) => (Some(count), Some(rows_read >= count), rows_read >= count),
                None => match scroll_end(walker, &container) {
                    Some(ScrollEnd::NoScroll) => (Some(rows_read), Some(true), true),
                    Some(ScrollEnd::Bottom) => (None, Some(true), false),
                    Some(ScrollEnd::Middle) => (None, Some(false), false),
                    None => (None, None, false),
                },
            };
            object.insert("headers".into(), if headers.is_empty() { Value::Null } else { json!(headers) });
            let page_key = content_key(&rows);
            object.insert("rows".into(), json!(rows));
            finish_paged(&mut object, rows_read, total, end, from_start, limit_hit, page_key);
        }
        "tree" => {
            // 树形条目带层级路径；遵循 max_rows 并精确区分「恰好读满」与「确实被截断」。
            fn walk(
                walker: &IUIAutomationTreeWalker,
                element: &IUIAutomationElement,
                prefix: &str,
                depth: usize,
                max_rows: usize,
                limit_hit: &mut bool,
                rows: &mut Vec<Value>,
                redactions: &mut Vec<&'static str>,
            ) {
                if depth > 64 {
                    *limit_hit = true;
                    return;
                }
                for child in children(walker, element, max_rows.saturating_add(1)) {
                    if cancelled() { return; }
                    if rows.len() >= max_rows {
                        *limit_hit = true;
                        return;
                    }
                    let desc = describe(&child);
                    if desc.role == "secure_text_field" {
                        mark(redactions, "secure_value");
                    }
                    let text = clip(&desc.value.clone().filter(|value| !value.is_empty()).unwrap_or_else(|| desc.name.clone()), 8192).0;
                    let path = if prefix.is_empty() { text } else { format!("{prefix}/{text}") };
                    rows.push(row_json(vec![path.clone()]));
                    walk(walker, &child, &path, depth + 1, max_rows, limit_hit, rows, redactions);
                    if *limit_hit {
                        return;
                    }
                }
            }
            let mut rows = Vec::new();
            let mut limit_hit = false;
            walk(walker, &container, "", 0, max_rows, &mut limit_hit, &mut rows, &mut redactions);
            let rows_read = rows.len();
            let page_key = content_key(&rows);
            object.insert("headers".into(), Value::Null);
            object.insert("rows".into(), json!(rows));
            // 折叠的分组不会出现在树里：总数与末尾都无法从树本身确认。
            finish_paged(&mut object, rows_read, None, None, false, limit_hit, page_key);
        }
        _ => {
            if unsafe { container.CurrentIsPassword() }.map(|v| v.as_bool()).unwrap_or(false) {
                return Err(err(NOT_DISPATCHED, "sensitive_target"));
            }
            let container_ctrl = control_of(&container);
            // 优先 TextPattern（限制单次读取字符上限防超大网页卡死）；
            // 对 DOCUMENT（网页文档）绝不回落 ValuePattern（Edge 中其值为 URL 而非正文！），改为子树文本收集。
            let mut known_total = true;
            let (mut full, mut limit) = match unsafe { container.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
                Ok(pattern) => {
                    let range = unsafe { pattern.DocumentRange() }.map_err(com)?;
                    // 每个 UTF-16 单元至少占一个 UTF-8 字节。探测预算外一位，避免把前缀误报为全文。
                    let raw = unsafe { range.GetText((TEXT_BYTE_LIMIT + 1) as i32) }.map_err(com)?;
                    known_total = raw.len() <= TEXT_BYTE_LIMIT;
                    let txt = raw.to_string();
                    if container_ctrl == DOCUMENT && txt.trim().is_empty() {
                        known_total = false;
                        collect_document_text(walker, &container, 800, TEXT_BYTE_LIMIT)
                    } else {
                        (txt, None)
                    }
                }
                Err(_) if container_ctrl == DOCUMENT => {
                    known_total = false;
                    collect_document_text(walker, &container, 800, TEXT_BYTE_LIMIT)
                }
                Err(_) => match value_pattern(&container) {
                    Some(pattern) => (unsafe { pattern.CurrentValue() }.map_err(com)?.to_string(), None),
                    None => {
                        let role = map_role(container_ctrl, false, "");
                        if role == "static_text" || role == "text" {
                            let txt = control_display_text(&container)
                                .or_else(|| unsafe { container.CurrentName() }.ok().map(|v| v.to_string()))
                                .unwrap_or_default();
                            (txt, None)
                        } else {
                            return Err(err(UNSUPPORTED, "no_pattern"));
                        }
                    }
                },
            };
            // 文档刚挂载时正文可能尚未就绪：浏览器内短轮询，仍为空时如实返回 unknown 而不是臆测正文。
            if is_browser && container_ctrl == DOCUMENT && full.trim().is_empty() {
                for _ in 0..BROWSER_DOCUMENT_POLLS {
                    std::thread::sleep(BROWSER_DOCUMENT_POLL_INTERVAL);
                    if cancelled() {
                        break;
                    }
                    let mut ready = None;
                    if let Ok(pattern) = unsafe { container.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
                        if let Ok(range) = unsafe { pattern.DocumentRange() } {
                            if let Ok(raw) = unsafe { range.GetText((TEXT_BYTE_LIMIT + 1) as i32) } {
                                let txt = raw.to_string();
                                if !txt.trim().is_empty() {
                                    known_total = raw.len() <= TEXT_BYTE_LIMIT;
                                    ready = Some((txt, None));
                                }
                            }
                        }
                    }
                    if ready.is_none() {
                        let (text, reason) = collect_document_text(walker, &container, 800, TEXT_BYTE_LIMIT);
                        if !text.trim().is_empty() {
                            known_total = false;
                            ready = Some((text, reason));
                        }
                    }
                    if let Some((text, reason)) = ready {
                        full = text;
                        limit = reason;
                        break;
                    }
                }
            }
            check_cancelled()?;
            object.insert("headers".into(), Value::Null);
            object.insert("rows".into(), json!([]));
            object.insert("visibleRange".into(), Value::Null);
            object.insert("expectedTotal".into(), Value::Null);
            object.insert("endReached".into(), Value::Null);
            object.insert("pageKey".into(), Value::Null);
            write_text(&mut object, &full, known_total, limit);
        }
    }
    object.insert("redactions".into(), json!(redactions));
    Ok(Value::Object(object))
}

// ---------- 动作与断言 ----------

fn not_dispatched(reason: Option<&str>) -> Value {
    json!({ "state": "not_dispatched", "reason": reason })
}

/// 构造后台 WM_KEYDOWN / WM_CHAR / WM_KEYUP 所需的标准 lParam（含重复计数、扫描码、先前键状态与抬起标记）。
fn return_key_lparam(scancode: u32, key_up: bool) -> isize {
    let base = 1u32 | ((scancode & 0xFF) << 16);
    let value = if key_up { base | (1 << 30) | (1 << 31) } else { base };
    value as i32 as isize
}

fn post_return_key(target: &IUIAutomationElement, fallback_hwnd: HWND) -> bool {
    let hwnd = unsafe { target.CurrentNativeWindowHandle() }
        .ok()
        .filter(|h| !h.is_invalid() && h.0 as isize != 0 && unsafe { IsWindow(Some(*h)).as_bool() })
        .unwrap_or(fallback_hwnd);
    let scancode = unsafe { MapVirtualKeyW(VK_RETURN.0 as u32, MAPVK_VK_TO_VSC) };
    if cancelled() { return false; }
    let down_lparam = LPARAM(return_key_lparam(scancode, false));
    let up_lparam = LPARAM(return_key_lparam(scancode, true));
    unsafe {
        let _ = PostMessageW(Some(hwnd), WM_KEYDOWN, WPARAM(VK_RETURN.0 as usize), down_lparam);
        let _ = PostMessageW(Some(hwnd), WM_CHAR, WPARAM(0x0D), down_lparam);
        let _ = PostMessageW(Some(hwnd), WM_KEYUP, WPARAM(VK_RETURN.0 as usize), up_lparam);
    }
    true
}

fn act(ctx: &mut Ctx, params: &Map<String, Value>) -> R {
    let identity = params.get("window").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    let win = resolve(identity)?;
    let (root, rect) = window_root(ctx, &win)?;
    let (_, walker) = ctx.uia()?;
    let action = params.get("action").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_action"))?;
    let kind = str_of(action, "kind").unwrap_or("");
    let mode = str_of(params, "mode").unwrap_or("background");
    let origin = (rect.left, rect.top);
    let mut target = root.clone();
    let mut path: Vec<u32> = Vec::new();
    let mut role = "window";
    if let Some(reference) = params.get("element").and_then(Value::as_object) {
        path = path_of(reference.get("path")).ok_or_else(|| err(INVALID_REQUEST, "invalid_element"))?;
        let Some(element) = navigate(walker, &root, &path) else {
            return Ok(not_dispatched(Some("stale_observation")));
        };
        let desc = describe(&element);
        // 窗口已通过 resolve 校验，仅控件角色或名称因页面重绘偏移：返回 stale_observation 供宿主复用绑定重观察。
        let mismatched = str_of(reference, "role").is_some_and(|expected| expected != desc.role)
            || str_of(reference, "name").is_some_and(|expected| expected != desc.name);
        if mismatched {
            return Ok(not_dispatched(Some("stale_observation")));
        }
        role = desc.role;
        target = element;
    }
    if role == "secure_text_field" {
        return Ok(not_dispatched(Some("sensitive_target")));
    }
    // 仅评估模式不执行；真实键鼠动作只在 drive 模式下路由至 drive.rs。
    if mode == "dry-run" {
        return Ok(not_dispatched(None));
    }
    if mode == "drive" && (kind == "press" || kind == "click_point") {
        return drive::execute_drive_action(ctx, &win, action);
    }
    if kind == "press" || kind == "click_point" {
        return Ok(not_dispatched(Some("unsupported_action")));
    }
    if kind != "focus" && !describe(&target).enabled {
        return Ok(not_dispatched(Some("not_enabled")));
    }
    // 回执里的控件状态不带字段值，只用于核对动作是否生效。
    let scale = capture::window_scale(&win);
    let receipt = |state: &str| {
        if path.is_empty() {
            json!({ "state": state })
        } else {
            json!({ "state": state, "after": wire(&describe(&target), &path, false, 256, origin, scale, &mut Vec::new()) })
        }
    };
    match kind {
        "click" | "toggle" => {
            let before = describe(&target).checked.map(str::to_string);
            let pattern = unsafe { target.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }.ok();
            check_cancelled()?;
            let invoked = pattern.map(|pattern| unsafe { pattern.Invoke() });
            match invoked {
                Some(result) => result.map_err(com)?,
                None => {
                    // 没有点击动作的条目（列表项、标签页）改为选中，开关类控件切换状态。
                    if let Ok(selection) = unsafe { target.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) } {
                        check_cancelled()?;
                        unsafe { selection.Select() }.map_err(com)?;
                    } else if let Ok(toggle) = unsafe { target.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) } {
                        check_cancelled()?;
                        unsafe { toggle.Toggle() }.map_err(com)?;
                    } else {
                        return Ok(not_dispatched(Some("unsupported_action")));
                    }
                }
            }
            // 开关类控件可以用前后状态核对；普通按钮的效果无法从控件本身确认，只能交给重新观察。
            let verified = before.is_some() && describe(&target).checked.map(str::to_string) != before;
            Ok(receipt(if verified { "verified" } else { "dispatched" }))
        }
        "set_value" => {
            let value = str_of(action, "value").ok_or_else(|| err(INVALID_REQUEST, "missing_value"))?;
            let submit = action.get("submit").and_then(Value::as_bool).unwrap_or(false);
            let pattern = value_pattern(&target).ok_or_else(|| err(UNSUPPORTED, "value_unavailable"))?;
            // 浏览器地址栏在部分版本需先聚焦再写入值，随后用完整扫描码消息提交；全流程保持后台语义，不注入全局真实键鼠。
            if submit {
                check_cancelled()?;
                let _ = unsafe { target.SetFocus() };
            }
            // 通过 COM UIA ValuePattern 直接写入 UTF-16 字符串，天然绕过中文输入法（IME）组合态拦截。
            check_cancelled()?;
            unsafe { pattern.SetValue(&BSTR::from(value)) }.map_err(com)?;
            let read_back = unsafe { pattern.CurrentValue() }.map(|value| value.to_string()).unwrap_or_default();
            if submit {
                // 值已写入，若提交被取消，不能把整个操作报告为未派发或已验证。
                if cancelled() { return Ok(receipt("unknown")); }
                let _ = unsafe { target.SetFocus() };
                if !post_return_key(&target, win.hwnd) { return Ok(receipt("unknown")); }
                std::thread::sleep(Duration::from_millis(120));
            }
            Ok(receipt(if read_back == value { "verified" } else { "dispatched" }))
        }
        "select" => {
            let option = str_of(action, "option").filter(|option| !option.is_empty()).ok_or_else(|| err(INVALID_REQUEST, "missing_option"))?;
            // 在目标控件的三层子级里按名称找选项；找不到时直接写入值并读回核对。
            let item = find(walker, &target, 3, 400, |element, _| {
                unsafe { element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) }.is_ok()
                    && describe(element).name == option
            });
            if let Some((item, _)) = item {
                let selection = unsafe { item.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) }.map_err(com)?;
                check_cancelled()?;
                unsafe { selection.Select() }.map_err(com)?;
                return Ok(receipt("dispatched"));
            }
            let pattern = value_pattern(&target).ok_or_else(|| err(UNSUPPORTED, "option_not_found"))?;
            check_cancelled()?;
            unsafe { pattern.SetValue(&BSTR::from(option)) }.map_err(com)?;
            let read_back = unsafe { pattern.CurrentValue() }.map(|value| value.to_string()).unwrap_or_default();
            Ok(receipt(if read_back == option { "verified" } else { "dispatched" }))
        }
        "focus" => {
            check_cancelled()?;
            unsafe { target.SetFocus() }.map_err(com)?;
            let focused = unsafe { target.CurrentHasKeyboardFocus() }.map(|value| value.as_bool()).unwrap_or(false);
            Ok(receipt(if focused { "verified" } else { "dispatched" }))
        }
        "scroll" => {
            // 把目标控件滚动到可见范围；不改变它的内容，也不触发点击。
            let item = unsafe { target.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId) }
                .map_err(|_| err(UNSUPPORTED, "scroll_unavailable"))?;
            check_cancelled()?;
            unsafe { item.ScrollIntoView() }.map_err(com)?;
            Ok(receipt("dispatched"))
        }
        _ => Ok(not_dispatched(Some("unsupported_action"))),
    }
}

fn condition_holds(desc: &Desc, condition: &Map<String, Value>) -> bool {
    if let Some(text) = str_of(condition, "textContains") {
        if !format!("{}{}", desc.name, desc.value.as_deref().unwrap_or("")).contains(text) {
            return false;
        }
    }
    if let Some(expected) = str_of(condition, "valueEquals") {
        if desc.value.as_deref() != Some(expected) {
            return false;
        }
    }
    if let Some(expected) = condition.get("enabled").and_then(Value::as_bool) {
        if desc.enabled != expected {
            return false;
        }
    }
    if let Some(expected) = condition.get("checked").and_then(Value::as_bool) {
        if (desc.checked == Some("checked")) != expected {
            return false;
        }
    }
    true
}

fn selector_matches(selector: Option<&Map<String, Value>>, desc: &Desc) -> bool {
    let Some(selector) = selector else {
        return true;
    };
    // 禁止通过 desktop_wait 选择器的 value 条件探测安全输入框内容。
    if desc.role == "secure_text_field" && str_of(selector, "value").is_some() {
        return false;
    }
    let role = str_of(selector, "role").map_or(true, |role| role == desc.role);
    let name = str_of(selector, "name").map_or(true, |name| name == desc.name);
    let contains = str_of(selector, "nameContains").map_or(true, |text| desc.name.contains(text));
    let value = str_of(selector, "value").map_or(true, |value| desc.value.as_deref() == Some(value));
    role && name && contains && value
}

fn wait(ctx: &mut Ctx, params: &Map<String, Value>) -> R {
    let identity = params.get("window").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    let win = resolve(identity)?;
    let (root, _) = window_root(ctx, &win)?;
    let (_, walker) = ctx.uia()?;
    let condition = params.get("condition").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_condition"))?;
    let timeout = int_of(params, "timeoutMs", 5000).clamp(0, 15_000);
    let path = path_of(condition.get("path"));
    let selector = condition.get("selector").and_then(Value::as_object);
    let gone = condition.get("gone").and_then(Value::as_bool).unwrap_or(false);
    let wanted_role = selector.and_then(|s| str_of(s, "role")).map(str::to_string);
    let wanted_name = selector.and_then(|s| str_of(s, "name")).map(str::to_string);
    let wanted_contains = selector.and_then(|s| str_of(s, "nameContains")).map(str::to_string);
    let started = Instant::now();
    loop {
        if cancelled() {
            return Err(err(NOT_DISPATCHED, "cancelled"));
        }
        let found = if let Some(path) = &path {
            navigate(walker, &root, path).map(|element| (element, path.clone()))
        } else if selector.is_some() {
            // 先按轻量角色与名称预筛选，避免对每个节点无差别调用 13 次 COM IPC。
            find(walker, &root, 20, 2000, |element, _| {
                if cancelled() {
                    return false;
                }
                if let Some(ref role) = wanted_role {
                    let secure = unsafe { element.CurrentIsPassword() }.map(|v| v.as_bool()).unwrap_or(false);
                    if element_role(element, secure) != role.as_str() {
                        return false;
                    }
                }
                if wanted_name.is_some() || wanted_contains.is_some() {
                    let name = unsafe { element.CurrentName() }.map(|v| v.to_string()).unwrap_or_default();
                    if let Some(ref exact) = wanted_name {
                        if name != *exact {
                            return false;
                        }
                    }
                    if let Some(ref part) = wanted_contains {
                        if !name.contains(part.as_str()) {
                            return false;
                        }
                    }
                }
                selector_matches(selector, &describe(element))
            })
        } else {
            None
        };
        check_cancelled()?;
        if gone {
            if found.is_none() {
                return Ok(json!({ "matched": true, "elapsedMs": elapsed_ms(started) }));
            }
        } else if let Some((element, element_path)) = &found {
            let desc = describe(element);
            if desc.role == "secure_text_field" {
                return Err(err(NOT_DISPATCHED, "sensitive_target"));
            }
            if condition_holds(&desc, condition) {
                let scale = capture::window_scale(&win);
                let element = wire(&desc, element_path, true, 4096, (win.rect.left, win.rect.top), scale, &mut Vec::new());
                return Ok(json!({ "matched": true, "elapsedMs": elapsed_ms(started), "element": element }));
            }
        }
        if elapsed_ms(started) >= timeout {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    // 超时不等于断言成立：由宿主让旧观察失效并要求重新观察。
    Ok(json!({ "matched": false, "elapsedMs": elapsed_ms(started) }))
}

/// 把滚动条的结论换算成「是否到达末尾」：滚到底为 true，还在中间为 false；
/// 没有滚动条或这个方向不能滚动时无法判断，返回 None。
fn scroll_verdict(walker: &IUIAutomationTreeWalker, item: &IUIAutomationElement) -> Option<bool> {
    match scroll_end(walker, item) {
        Some(ScrollEnd::Bottom) => Some(true),
        Some(ScrollEnd::Middle) => Some(false),
        _ => None,
    }
}

/// 根据各条目的离屏标记与翻页方向选取目标索引：
/// 向下翻只取最后一个可见项之后的离屏项，向上翻只取第一个可见项之前的离屏项，
/// 防止翻过首页后把顶部已离屏条目误当成下一页而滚回开头。
fn pick_scroll_target(offscreen_flags: &[bool], forward: bool) -> Option<usize> {
    if offscreen_flags.is_empty() {
        return None;
    }
    let first_visible = offscreen_flags.iter().position(|&off| !off);
    let last_visible = offscreen_flags.iter().rposition(|&off| !off);
    match (first_visible, last_visible) {
        (Some(first_v), Some(last_v)) => {
            if forward {
                ((last_v + 1)..offscreen_flags.len()).find(|&idx| offscreen_flags[idx])
            } else {
                (0..first_v).rev().find(|&idx| offscreen_flags[idx])
            }
        }
        _ => Some(if forward { 0 } else { offscreen_flags.len() - 1 }),
    }
}

/// 翻页：把紧邻可见范围的下一个屏幕外条目滚动到可见，再报告是否到达末尾。
fn scroll(ctx: &mut Ctx, params: &Map<String, Value>) -> R {
    let identity = params.get("window").and_then(Value::as_object).ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    let win = resolve(identity)?;
    let (root, _) = window_root(ctx, &win)?;
    let (_, walker) = ctx.uia()?;
    let unsupported = json!({ "state": "not_dispatched", "reason": "unsupported_action", "pageKey": null, "endReached": null });
    if !matches!(str_of(params, "direction").unwrap_or("down"), "down" | "up" | "left" | "right") {
        return Ok(unsupported);
    }
    let forward = matches!(str_of(params, "direction").unwrap_or("down"), "down" | "right");
    let requested = path_of(params.get("container").and_then(|container| container.get("path")));
    let scope = requested.as_deref().and_then(|path| navigate(walker, &root, path));
    if requested.is_some() && scope.is_none() {
        return Err(err(NOT_DISPATCHED, "target_changed"));
    }
    let scope = scope.unwrap_or_else(|| root.clone());
    // 收集容器里的条目；没有标准条目时兼容 WinForms DataGridView 的 Custom 行容器。
    let mut items: Vec<IUIAutomationElement> = Vec::new();
    find(walker, &scope, 16, 3000, |element, _| {
        if matches!(control_of(element), LIST_ITEM | TREE_ITEM | DATA_ITEM) {
            items.push(element.clone());
        }
        false
    });
    if items.is_empty() {
        items = children(walker, &scope, 3000)
            .into_iter()
            .filter(|row| is_custom_table_row(walker, row))
            .collect();
    }
    if items.is_empty() {
        return Ok(unsupported);
    }
    let offscreen_flags: Vec<bool> = items
        .iter()
        .take_while(|_| !cancelled())
        .map(|item| unsafe { item.CurrentIsOffscreen() }.map(|value| value.as_bool()).unwrap_or(false))
        .collect();
    let Some(target) = pick_scroll_target(&offscreen_flags, forward) else {
        // 指定方向已没有屏幕外条目可滚：向下翻且滚动条说还在中间时不猜测滚动量；
        // 否则已经翻不动，如实报告末尾或起点。
        let verdict = scroll_verdict(walker, &items[0]);
        if forward && verdict == Some(false) {
            return Ok(unsupported);
        }
        let page_key = if forward { "end" } else { "start" };
        let end_reached = if forward { verdict } else { None };
        return Ok(json!({ "state": "dispatched", "reason": null, "pageKey": page_key, "endReached": end_reached }));
    };
    let item = unsafe { items[target].GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId) }
        .map_err(|_| err(UNSUPPORTED, "scroll_unavailable"))?;
    check_cancelled()?;
    unsafe { item.ScrollIntoView() }.map_err(com)?;
    // 滚动后可能实体化出新的屏幕外条目，是否到末尾只采信滚动条此刻的明确结论。
    Ok(json!({ "state": "dispatched", "reason": null, "pageKey": format!("item:{target}"), "endReached": scroll_verdict(walker, &items[target]) }))
}

// ---------- 请求分发 ----------

fn handle(ctx: &mut Ctx, method: &str, params: &Value) -> R {
    let map = params.as_object().cloned().unwrap_or_default();
    match method {
        "initialize" => {
            ctx.idle_exit_ms.store(int_of(&map, "idleExitMs", 20_000).max(0), Ordering::SeqCst);
            let arch = if cfg!(target_arch = "x86_64") { "x64" } else if cfg!(target_arch = "aarch64") { "arm64" } else { "unknown" };
            let ready = ctx.uia().is_ok();
            let guard_ok = drive::ensure_input_guard();
            Ok(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "helperVersion": HELPER_VERSION,
                "platform": "win32",
                "arch": arch,
                "pid": std::process::id(),
                "permissions": {
                    "accessibility": ready,
                    "screenRecording": ready,
                    "inputObservation": guard_ok,
                },
                // 仅在低级输入守卫就绪时开放 drive；窗口捕获依赖 UIA 遮罩能力。
                "capabilities": {
                    "modes": if guard_ok { json!(["background", "drive"]) } else { json!(["background"]) },
                    "reads": ["table", "list", "tree", "text"],
                    "vision": ready,
                    "inputGuard": guard_ok,
                },
            }))
        }
        "permissions/get" => Ok(permissions_value(ctx)),
        "targets/list" => targets(ctx),
        "window/verify" => verify(&map),
        "window/observe" => observe(ctx, &map),
        "window/read" => read(ctx, &map),
        "window/act" => act(ctx, &map),
        "window/wait" => wait(ctx, &map),
        "window/scroll" => scroll(ctx, &map),
        "window/capture" => capture::capture_window(ctx, &map),
        "session/stop" => {
            drive::stop_drive_and_release();
            Ok(json!({ "released": true, "inFlight": drive::in_flight_count() }))
        }
        "ping" => Ok(json!({ "pong": true, "inFlight": drive::in_flight_count() })),
        _ => Err(err(METHOD_NOT_FOUND, "method_not_found")),
    }
}

fn main() {
    // 启用每显示器 DPI 感知 v2，确保高缩放（125%/150%/200%）与多屏坐标一致。
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let idle_exit_ms = Arc::new(AtomicI64::new(0));
    let last_message_ms = Arc::new(AtomicI64::new(now_ms()));
    // 空闲退出看门狗：宿主崩溃或断开后，helper 不会无限期驻留。
    let watchdog_idle = Arc::clone(&idle_exit_ms);
    let watchdog_last = Arc::clone(&last_message_ms);
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let limit = watchdog_idle.load(Ordering::SeqCst);
        if limit > 0 && now_ms() - watchdog_last.load(Ordering::SeqCst) > limit {
            drive::release_held_input();
            std::process::exit(0);
        }
    });
    let mut ctx = Ctx { automation: None, walker: None, idle_exit_ms, last_message_ms };
    // 在入队之前登记 ID，取消既适用于当前 RPC，也适用于尚未出队的 RPC。
    let requests = Arc::new(Requests::default());
    let reader_requests = Arc::clone(&requests);
    let (tx, rx) = mpsc::channel::<(Value, String, Value)>();
    let reader_last = Arc::clone(&ctx.last_message_ms);
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut reader = stdin.lock();
        let mut line = String::new();
        loop {
            line.clear();
            if !matches!(reader.read_line(&mut line), Ok(count) if count > 0) {
                break;
            }
            reader_last.store(now_ms(), Ordering::SeqCst);
            let Ok(message) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            if message.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                continue;
            }
            let method = message.get("method").and_then(Value::as_str).unwrap_or("").to_string();
            let Some(id) = message.get("id").cloned() else {
                if method == "session/cancel" {
                    if let Some(id) = message.pointer("/params/requestId") {
                        reader_requests.cancel(&id.to_string());
                    }
                }
                continue;
            };
            let stopping = method == "session/stop";
            if stopping { reader_requests.cancel_all(); }
            reader_requests.register(id.to_string());
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            if tx.send((id, method, params)).is_err() || stopping {
                return;
            }
        }
        reader_requests.cancel_all();
    });
    while let Ok((id, method, params)) = rx.recv() {
        let result = requests.dispatch(&id.to_string(), || {
            let result = handle(&mut ctx, &method, &params);
            // 已经派发的动作不可因随后取消而误报为未执行。
            if method != "window/act" && method != "window/scroll" { check_cancelled()?; }
            result
        }).unwrap_or_else(|| Err(err(NOT_DISPATCHED, "cancelled")));
        match result {
            Ok(result) => send(&json!({ "jsonrpc": "2.0", "id": id, "result": result })),
            Err(RpcError(code, message)) => send(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })),
        }
        if method == "session/stop" {
            break;
        }
    }
    drive::release_held_input();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_read_preserves_tail_and_reports_incomplete_sources() {
        let mut result = Map::new();
        let long = format!("{}尾部", "a".repeat(80_000));
        write_text(&mut result, &long, true, None);
        assert_eq!(result["textTotalChars"], 80_002);
        assert_eq!(result["text"], long);
        assert_eq!(result["completeness"], "complete");
        write_text(&mut result, &"a".repeat(TEXT_BYTE_LIMIT + 1), false, None);
        assert_eq!(result["completeness"], "partial");
        assert_eq!(result["truncatedReason"], "byte_limit");
        assert!(result["textTotalChars"].is_null());
        write_text(&mut result, "网页", false, None);
        assert_eq!(result["completeness"], "unknown");
        for reason in ["node_limit", "depth_limit", "byte_limit"] {
            write_text(&mut result, "网页", false, Some(reason));
            assert_eq!(result["truncatedReason"], reason);
            assert_eq!(result["completeness"], "partial");
            assert!(result["textTotalChars"].is_null());
        }
    }

    #[test]
    fn dialog_selector_uses_window_class() {
        assert_eq!(resolve_role(50032, false, || "#32770".into()), "dialog");
        assert_eq!(resolve_role(50032, false, || "Other".into()), "window");
        assert_eq!(resolve_role(50000, false, || panic!("unexpected class lookup")), "button");
    }

    #[test]
    fn normalize_cell_value_handles_winforms_null_placeholder() {
        // WinForms DataGridView 空单元格固定暴露 "(null)"，应归一化为空串。
        assert_eq!(normalize_cell_value(Some("(null)"), "备注", true), "");
        // 非 WinForms 应用保留字面 "(null)"，不得误伤业务内容。
        assert_eq!(normalize_cell_value(Some("(null)"), "备注", false), "(null)");
        // 前导零、小数精度与真实空串必须原样保留。
        assert_eq!(normalize_cell_value(Some("007"), "编号", true), "007");
        assert_eq!(normalize_cell_value(Some("12.50"), "金额", true), "12.50");
        assert_eq!(normalize_cell_value(Some(""), "备注", true), "");
        // 不支持 ValuePattern（None）时才回退 name。
        assert_eq!(normalize_cell_value(None, "文本项", true), "文本项");
    }

    #[test]
    fn pick_scroll_target_respects_direction_relative_to_visible_items() {
        // 首页：0..=2 可见，3..=5 离屏 -> 向下翻选 3，向上翻无目标。
        assert_eq!(pick_scroll_target(&[false, false, false, true, true, true], true), Some(3));
        assert_eq!(pick_scroll_target(&[false, false, false, true, true, true], false), None);

        // 中间页：0..=1 上方离屏，2..=3 可见，4..=5 下方离屏 -> 向下翻选 4（不得滚回 0），向上翻选 1。
        assert_eq!(pick_scroll_target(&[true, true, false, false, true, true], true), Some(4));
        assert_eq!(pick_scroll_target(&[true, true, false, false, true, true], false), Some(1));

        // 末尾页：0..=2 上方离屏，3..=5 可见 -> 向下翻无目标，向上翻选 2。
        assert_eq!(pick_scroll_target(&[true, true, true, false, false, false], true), None);
        assert_eq!(pick_scroll_target(&[true, true, true, false, false, false], false), Some(2));

        // 全部离屏兜底：按方向取首尾。
        assert_eq!(pick_scroll_target(&[true, true, true], true), Some(0));
        assert_eq!(pick_scroll_target(&[true, true, true], false), Some(2));

        // 空列表返回 None。
        assert_eq!(pick_scroll_target(&[], true), None);
    }

    #[test]
    fn pick_static_label_value_returns_dynamic_text_only_when_distinct() {
        assert_eq!(pick_static_label_value("状态", Some("已保存 1 次")), Some("已保存 1 次".to_string()));
        assert_eq!(pick_static_label_value("状态", Some("状态")), None);
        assert_eq!(pick_static_label_value("状态", Some("   ")), None);
        assert_eq!(pick_static_label_value("", Some("页面：详情页")), Some("页面：详情页".to_string()));
        assert_eq!(pick_static_label_value("状态", None), None);
    }

    #[test]
    fn return_key_lparam_encodes_scancode_and_transition_flags() {
        // 标准回车扫描码 0x1C：按下时 repeat=1、scan=0x1C、无抬起位。
        let down = return_key_lparam(0x1C, false) as u32;
        assert_eq!(down & 0xFFFF, 1);
        assert_eq!((down >> 16) & 0xFF, 0x1C);
        assert_eq!(down & (1 << 30), 0);
        assert_eq!(down & (1 << 31), 0);
        // 抬起时保留 repeat=1、scan=0x1C，且置位 previous(30) 与 transition(31)。
        let up = return_key_lparam(0x1C, true) as u32;
        assert_eq!(up & 0xFFFF, 1);
        assert_eq!((up >> 16) & 0xFF, 0x1C);
        assert_ne!(up & (1 << 30), 0);
        assert_ne!(up & (1 << 31), 0);
    }

    #[test]
    fn list_chrome_control_excludes_header_and_scrollbar() {
        assert!(is_list_chrome_control(HEADER));
        assert!(is_list_chrome_control(HEADER_ITEM));
        assert!(is_list_chrome_control(SCROLL_BAR));
        assert!(!is_list_chrome_control(LIST_ITEM));
        assert!(!is_list_chrome_control(DATA_ITEM));
        assert!(!is_list_chrome_control(TREE_ITEM));
    }

    #[test]
    fn browser_process_detection_matches_known_browsers_only() {
        assert!(is_browser_process("msedge.exe"));
        assert!(is_browser_process("Chrome.EXE"));
        assert!(is_browser_process("firefox.exe"));
        assert!(!is_browser_process("notepad.exe"));
        assert!(!is_browser_process("explorer.exe"));
        assert!(!is_browser_process(""));
    }
}
