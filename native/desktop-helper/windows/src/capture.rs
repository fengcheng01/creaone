//! 目标窗口按需捕获（Windows）：
//! - 仅使用 PrintWindow(PW_RENDERFULLCONTENT) 捕获指定窗口，绝不回退桌面整屏 BitBlt；
//! - 捕获前必须确认 UI Automation 可用，以便收集密码框矩形并涂黑敏感区域；
//! - 显式换算 DPI（GetDpiForWindow），正确处理 100%/125%/150%/200% 缩放；
//! - 纯 Rust 无外部依赖 PNG（stored zlib）与 Base64 编码，不增加 Cargo 依赖。

use crate::{
    err, int_of, resolve, window_root, Ctx, RpcError, Win, INVALID_REQUEST, NOT_DISPATCHED,
};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use windows::core::Interface;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, MonitorFromWindow, ReleaseDC, SelectObject,
    BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::Accessibility::{IUIAutomationElement, IUIAutomationTreeWalker};
use windows::Win32::UI::HiDpi::{
    GetAwarenessFromDpiAwarenessContext, GetDpiForMonitor, GetDpiForWindow, GetWindowDpiAwarenessContext,
    DPI_AWARENESS_PER_MONITOR_AWARE, DPI_AWARENESS_SYSTEM_AWARE, DPI_AWARENESS_UNAWARE, MDT_EFFECTIVE_DPI,
};
use windows::Win32::UI::WindowsAndMessaging::PW_RENDERFULLCONTENT;

static FRAME_REVISION: AtomicU64 = AtomicU64::new(0);

/// PrintWindow 之前的罕见哨兵底色（BGRA: B=0x01, G=0xFE, R=0x01, A=0x00），用于检测实际绘制范围。
const SENTINEL_BGRA: [u8; 4] = [0x01, 0xFE, 0x01, 0x00];

struct GdiCleanup {
    screen_dc: HDC,
    mem_dc: HDC,
    bitmap: HBITMAP,
    old_obj: HGDIOBJ,
}

impl Drop for GdiCleanup {
    fn drop(&mut self) {
        unsafe {
            if !self.old_obj.0.is_null() {
                let _ = SelectObject(self.mem_dc, self.old_obj);
            }
            if !self.bitmap.0.is_null() {
                let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            }
            if !self.mem_dc.0.is_null() {
                let _ = DeleteDC(self.mem_dc);
            }
            if !self.screen_dc.0.is_null() {
                let _ = ReleaseDC(None, self.screen_dc);
            }
        }
    }
}

/// 读取窗口所在显示器的真实有效 DPI（失败时回退 GetDpiForWindow 与 96）。
pub(crate) fn monitor_dpi(win: &Win) -> u32 {
    let monitor = unsafe { MonitorFromWindow(win.hwnd, MONITOR_DEFAULTTONEAREST) };
    if !monitor.is_invalid() {
        let mut dpi_x = 0u32;
        let mut dpi_y = 0u32;
        if unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) }.is_ok() && dpi_x > 0 {
            return dpi_x;
        }
    }
    let fallback = unsafe { GetDpiForWindow(win.hwnd) };
    if fallback == 0 { 96 } else { fallback }
}

/// 读取窗口所在显示器的逻辑缩放比例（96 DPI = 1.0），统一 UIA、截图与真实键鼠坐标体系。
pub(crate) fn window_scale(win: &Win) -> f64 {
    monitor_dpi(win) as f64 / 96.0
}

/// 窗口 DPI 感知类别（脱离 Win32 句柄，便于跨缩放纯单元测试）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WindowDpiMode {
    PerMonitorAware,
    SystemAware,
    Unaware,
    Unknown,
}

fn query_window_dpi_mode(win: &Win) -> WindowDpiMode {
    let ctx = unsafe { GetWindowDpiAwarenessContext(win.hwnd) };
    let awareness = unsafe { GetAwarenessFromDpiAwarenessContext(ctx) };
    if awareness == DPI_AWARENESS_PER_MONITOR_AWARE {
        WindowDpiMode::PerMonitorAware
    } else if awareness == DPI_AWARENESS_SYSTEM_AWARE {
        WindowDpiMode::SystemAware
    } else if awareness == DPI_AWARENESS_UNAWARE {
        WindowDpiMode::Unaware
    } else {
        WindowDpiMode::Unknown
    }
}

/// 截图有效内容几何计划：
/// - `phys_w`/`phys_h`：GetWindowRect 与 UIA 使用的物理像素尺寸；
/// - `content_w`/`content_h`：PrintWindow(PW_RENDERFULLCONTENT) 在目标窗口自身 DPI 下绘制的有效画布尺寸；
/// - `map_x`/`map_y`：物理相对坐标到有效画布像素的比例系数（PerMonitorAware 为 1.0，175% 下 Unaware 为 96/168）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct CaptureScalePlan {
    pub(crate) phys_w: usize,
    pub(crate) phys_h: usize,
    pub(crate) content_w: usize,
    pub(crate) content_h: usize,
    pub(crate) render_dpi: u32,
    pub(crate) monitor_dpi: u32,
    pub(crate) map_x: f64,
    pub(crate) map_y: f64,
}

/// 计算不同 DPI 感知模式与 100%–200%+ 缩放下的有效画面与坐标换算计划。
pub(crate) fn plan_capture_geometry(
    phys_w: i32,
    phys_h: i32,
    mon_dpi: u32,
    win_dpi: u32,
    mode: WindowDpiMode,
) -> Result<CaptureScalePlan, &'static str> {
    if phys_w <= 0 || phys_h <= 0 {
        return Err("window_changed");
    }
    let safe_mon_dpi = if mon_dpi == 0 { 96 } else { mon_dpi };
    let safe_win_dpi = if win_dpi == 0 { safe_mon_dpi } else { win_dpi };
    let render_dpi = match mode {
        WindowDpiMode::PerMonitorAware => safe_mon_dpi,
        WindowDpiMode::Unaware => 96,
        WindowDpiMode::SystemAware => safe_win_dpi,
        WindowDpiMode::Unknown => {
            if safe_mon_dpi != 96 {
                return Err("dpi_awareness_unverified");
            }
            96
        }
    };
    let ratio = (render_dpi as f64 / safe_mon_dpi as f64).clamp(0.1, 4.0);
    let pw = phys_w as usize;
    let ph = phys_h as usize;
    let content_w = ((phys_w as f64 * ratio).round() as usize).clamp(1, pw);
    let content_h = ((phys_h as f64 * ratio).round() as usize).clamp(1, ph);
    Ok(CaptureScalePlan {
        phys_w: pw,
        phys_h: ph,
        content_w,
        content_h,
        render_dpi,
        monitor_dpi: safe_mon_dpi,
        map_x: content_w as f64 / pw as f64,
        map_y: content_h as f64 / ph as f64,
    })
}

/// 扫描 BGRA 缓冲中实际被 PrintWindow 绘制（非哨兵底色）的最大右下边界 `(drawn_w, drawn_h)`。
pub(crate) fn detect_drawn_extent(bgra: &[u8], phys_w: usize, phys_h: usize) -> Option<(usize, usize)> {
    let mut max_x: Option<usize> = None;
    let mut max_y: Option<usize> = None;
    for y in 0..phys_h {
        let row = y * phys_w * 4;
        for x in 0..phys_w {
            let idx = row + x * 4;
            if bgra[idx..idx + 4] != SENTINEL_BGRA {
                max_x = Some(max_x.map_or(x, |cur| cur.max(x)));
                max_y = Some(max_y.map_or(y, |cur| cur.max(y)));
            }
        }
    }
    match (max_x, max_y) {
        (Some(x), Some(y)) => Some((x + 1, y + 1)),
        _ => None,
    }
}

/// 校验实际绘制范围与预期 DPI 缩放计划是否一致；无法确认对齐时拒绝输出画面（绝不返回错位遮罩图）。
pub(crate) fn verify_capture_alignment(
    plan: &CaptureScalePlan,
    drawn: Option<(usize, usize)>,
    has_secure_rects: bool,
) -> Result<(usize, usize), &'static str> {
    let Some((drawn_w, drawn_h)) = drawn else {
        return Err("mask_alignment_unverified");
    };
    let check_axis = |expected: usize, actual: usize| -> bool {
        let upper = expected.saturating_add(16);
        let lower = ((expected as f64 * 0.88).floor() as usize).saturating_sub(20).max(1);
        actual >= lower && actual <= upper
    };
    let aligned = check_axis(plan.content_w, drawn_w) && check_axis(plan.content_h, drawn_h);
    if !aligned {
        // 即使没有密码框，也禁止返回未知比例的大黑边错位图；有密码框时更是绝对硬拦截。
        let _ = has_secure_rects;
        return Err("mask_alignment_unverified");
    }
    // 使用理论缩放边界与实际绘制边界的交集，兼顾消除黑边与阴影边框容差。
    Ok((plan.content_w.min(drawn_w.max(1)), plan.content_h.min(drawn_h.max(1))))
}

/// 将物理相对坐标矩形映射到有效内容画布并按输出比例计算涂黑矩形（外扩 3px）。
pub(crate) fn map_secure_rect_to_output(
    rel_left: i32,
    rel_top: i32,
    rel_right: i32,
    rel_bottom: i32,
    plan: &CaptureScalePlan,
    crop_x0: f64,
    crop_y0: f64,
    crop_x1: f64,
    crop_y1: f64,
    out_w: usize,
    out_h: usize,
) -> Option<(usize, usize, usize, usize)> {
    let cx0 = (rel_left as f64 * plan.map_x).max(crop_x0);
    let cy0 = (rel_top as f64 * plan.map_y).max(crop_y0);
    let cx1 = (rel_right as f64 * plan.map_x).min(crop_x1);
    let cy1 = (rel_bottom as f64 * plan.map_y).min(crop_y1);
    if cx1 <= cx0 || cy1 <= cy0 {
        return None;
    }
    let crop_w = (crop_x1 - crop_x0).max(1.0);
    let crop_h = (crop_y1 - crop_y0).max(1.0);
    let sx_out = out_w as f64 / crop_w;
    let sy_out = out_h as f64 / crop_h;
    let ox0 = (((cx0 - crop_x0) * sx_out).floor() as isize - 3).clamp(0, out_w as isize) as usize;
    let oy0 = (((cy0 - crop_y0) * sy_out).floor() as isize - 3).clamp(0, out_h as isize) as usize;
    let ox1 = (((cx1 - crop_x0) * sx_out).ceil() as isize + 3).clamp(0, out_w as isize) as usize;
    let oy1 = (((cy1 - crop_y0) * sy_out).ceil() as isize + 3).clamp(0, out_h as isize) as usize;
    if ox1 <= ox0 || oy1 <= oy0 {
        return None;
    }
    Some((ox0, oy0, ox1, oy1))
}

/// 将物理像素矩形相对窗口左上角换算为逻辑点坐标（96 DPI = 1.0），统一 UIA、截图与视觉定位坐标体系。
pub(crate) fn phys_rect_to_logical_box(rect: RECT, origin: (i32, i32), scale: f64) -> Value {
    let safe_scale = if scale.is_finite() && scale > 0.0 { scale.max(0.25) } else { 1.0 };
    let x = ((f64::from(rect.left - origin.0)) / safe_scale).round() as i64;
    let y = ((f64::from(rect.top - origin.1)) / safe_scale).round() as i64;
    let width = (((f64::from(rect.right - rect.left)) / safe_scale).round() as i64).max(1);
    let height = (((f64::from(rect.bottom - rect.top)) / safe_scale).round() as i64).max(1);
    json!({
        "x": x,
        "y": y,
        "width": width,
        "height": height,
    })
}

pub(crate) struct SecureScanResult {
    pub(crate) rects: Vec<RECT>,
    pub(crate) complete: bool,
    pub(crate) reason: Option<&'static str>,
}

/// 严格区分 UIA TreeWalker 单步遍历中的「确实没有子/兄弟控件（S_OK + NULL）」与「底层 COM 失败 HRESULT」。
fn walk_step_strict(result: windows::core::Result<IUIAutomationElement>) -> Result<Option<IUIAutomationElement>, ()> {
    match result {
        Ok(element) if !element.as_raw().is_null() => Ok(Some(element)),
        Ok(_) => Ok(None),
        Err(error) if error.code().is_ok() => Ok(None),
        Err(_) => Err(()),
    }
}

/// 严格枚举直接子控件：遇到任何失败 HRESULT 立即返回 Err(())，不再吞错当作空子节点。
fn children_strict(
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    limit: usize,
) -> Result<Vec<IUIAutomationElement>, ()> {
    let mut result = Vec::new();
    let mut cursor = walk_step_strict(unsafe { walker.GetFirstChildElement(element) })?;
    while let Some(child) = cursor {
        if crate::cancelled() { return Err(()); }
        if result.len() >= limit {
            break;
        }
        cursor = walk_step_strict(unsafe { walker.GetNextSiblingElement(&child) })?;
        result.push(child);
    }
    Ok(result)
}

/// 收集目标窗口内所有密码框控件的物理屏幕坐标矩形，用于截图像素涂黑与键鼠避让。
/// 严格区分「确实无子控件」与「底层枚举/属性读取失败」；异常、不可测矩形或超预算时标记 complete=false。
pub(crate) fn collect_secure_rects(ctx: &mut Ctx, win: &Win) -> Result<SecureScanResult, RpcError> {
    let (root, _) = window_root(ctx, win)?;
    let (_, walker) = ctx.uia()?;
    let mut rects: Vec<RECT> = Vec::new();
    let max_depth = 48usize;
    let max_nodes = 4000usize;
    let max_queue = max_nodes * 8;
    let root_children = match children_strict(walker, &root, max_queue + 1) {
        Ok(list) => list,
        Err(()) => {
            return Ok(SecureScanResult { rects, complete: false, reason: Some("privacy_scan_read_failed") });
        }
    };
    let mut queue: Vec<(IUIAutomationElement, usize)> =
        root_children.into_iter().map(|child| (child, 1)).collect();
    if queue.len() > max_queue {
        return Ok(SecureScanResult { rects, complete: false, reason: Some("privacy_scan_incomplete") });
    }
    let mut cursor = 0usize;
    while cursor < queue.len() && cursor < max_nodes {
        crate::check_cancelled()?;
        let (element, depth) = queue[cursor].clone();
        cursor += 1;
        let is_password = match unsafe { element.CurrentIsPassword() } {
            Ok(value) => value.as_bool(),
            Err(_) => {
                return Ok(SecureScanResult { rects, complete: false, reason: Some("privacy_scan_incomplete") });
            }
        };
        if is_password {
            match unsafe { element.CurrentBoundingRectangle() } {
                Ok(rect) if rect.right > rect.left && rect.bottom > rect.top => {
                    rects.push(rect);
                }
                _ => {
                    return Ok(SecureScanResult { rects, complete: false, reason: Some("secure_box_unmeasurable") });
                }
            }
            continue;
        }
        let room = max_queue.saturating_sub(queue.len());
        let next_children = match children_strict(walker, &element, room + 1) {
            Ok(list) => list,
            Err(()) => {
                return Ok(SecureScanResult { rects, complete: false, reason: Some("privacy_scan_read_failed") });
            }
        };
        if !next_children.is_empty() {
            if depth >= max_depth || next_children.len() > room {
                return Ok(SecureScanResult { rects, complete: false, reason: Some("privacy_scan_incomplete") });
            }
            for child in next_children {
                queue.push((child, depth + 1));
            }
        }
    }
    if cursor < queue.len() {
        return Ok(SecureScanResult { rects, complete: false, reason: Some("privacy_scan_incomplete") });
    }
    Ok(SecureScanResult { rects, complete: true, reason: None })
}

/// 捕获指定窗口或局部 ROI，涂黑敏感密码框后以 PNG Base64 返回。
pub(crate) fn capture_window(ctx: &mut Ctx, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let identity = params
        .get("window")
        .and_then(Value::as_object)
        .ok_or_else(|| err(INVALID_REQUEST, "missing_window"))?;
    let win = resolve(identity)?;
    if win.minimized || !win.on_screen {
        return Err(err(NOT_DISPATCHED, "window_changed"));
    }
    // 必须具备 UI Automation 且完整扫描密码框后才允许截图，否则拒绝输出未遮罩画面。
    let scan = collect_secure_rects(ctx, &win)?;
    if !scan.complete {
        return Err(err(NOT_DISPATCHED, scan.reason.unwrap_or("privacy_scan_incomplete")));
    }
    let secure_screen_rects = scan.rects;

    let phys_w = (win.rect.right - win.rect.left).max(0);
    let phys_h = (win.rect.bottom - win.rect.top).max(0);
    let mon_dpi = monitor_dpi(&win);
    let win_dpi = unsafe { GetDpiForWindow(win.hwnd) };
    let dpi_mode = query_window_dpi_mode(&win);
    let plan = plan_capture_geometry(phys_w, phys_h, mon_dpi, win_dpi, dpi_mode)
        .map_err(|reason| err(NOT_DISPATCHED, reason))?;
    let scale = mon_dpi as f64 / 96.0;
    let logical_w = phys_w as f64 / scale;
    let logical_h = phys_h as f64 / scale;

    // 解析 ROI（窗口逻辑坐标），越界部分裁剪；交集为空拒绝。
    let (mut roi_x, mut roi_y, mut roi_w, mut roi_h) = (0.0f64, 0.0f64, logical_w, logical_h);
    if let Some(raw) = params.get("roi").and_then(Value::as_object) {
        let req_x = raw.get("x").and_then(Value::as_f64).unwrap_or(0.0);
        let req_y = raw.get("y").and_then(Value::as_f64).unwrap_or(0.0);
        let req_w = raw.get("width").and_then(Value::as_f64).unwrap_or(0.0);
        let req_h = raw.get("height").and_then(Value::as_f64).unwrap_or(0.0);
        if !req_x.is_finite() || !req_y.is_finite() || !req_w.is_finite() || !req_h.is_finite() || req_w <= 0.0 || req_h <= 0.0 {
            return Err(err(INVALID_REQUEST, "invalid_roi"));
        }
        let x0 = req_x.max(0.0);
        let y0 = req_y.max(0.0);
        let x1 = (req_x + req_w).min(logical_w);
        let y1 = (req_y + req_h).min(logical_h);
        if x1 <= x0 || y1 <= y0 {
            return Err(err(INVALID_REQUEST, "invalid_roi"));
        }
        roi_x = x0;
        roi_y = y0;
        roi_w = x1 - x0;
        roi_h = y1 - y0;
    }

    let max_long_edge = int_of(params, "maxLongEdge", 1280).clamp(64, 4096) as usize;

    // 创建 top-down 32-bit BGRA DIBSection 并调用 PrintWindow 捕获单个窗口。
    let screen_dc = unsafe { GetDC(None) };
    if screen_dc.0.is_null() {
        return Err(err(NOT_DISPATCHED, "capture_failed"));
    }
    let mem_dc = unsafe { CreateCompatibleDC(Some(screen_dc)) };
    if mem_dc.0.is_null() {
        unsafe { let _ = ReleaseDC(None, screen_dc); }
        return Err(err(NOT_DISPATCHED, "capture_failed"));
    }
    let mut bmi = BITMAPINFO::default();
    bmi.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: phys_w,
        biHeight: -phys_h, // 负值表示自顶向下扫描行
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
    };
    let mut bits_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
    let bitmap = match unsafe { CreateDIBSection(Some(screen_dc), &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) } {
        Ok(bmp) if !bmp.0.is_null() && !bits_ptr.is_null() => bmp,
        _ => {
            unsafe {
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(None, screen_dc);
            }
            return Err(err(NOT_DISPATCHED, "capture_failed"));
        }
    };
    let old_obj = unsafe { SelectObject(mem_dc, HGDIOBJ(bitmap.0)) };
    let _cleanup = GdiCleanup { screen_dc, mem_dc, bitmap, old_obj };

    let total_bytes = (phys_w as usize).saturating_mul(phys_h as usize).saturating_mul(4);
    // 捕获前填入罕见哨兵底色，捕获后校验实际绘制范围与 DPI 计划是否一致，无法确认遮罩对齐时拒绝输出。
    let bgra_mut = unsafe { std::slice::from_raw_parts_mut(bits_ptr as *mut u8, total_bytes) };
    for px in bgra_mut.chunks_exact_mut(4) {
        px.copy_from_slice(&SENTINEL_BGRA);
    }

    let printed = unsafe { PrintWindow(win.hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)) };
    if !printed.as_bool() {
        // 绝不回退桌面整屏 BitBlt。
        return Err(err(NOT_DISPATCHED, "capture_failed"));
    }

    let bgra = unsafe { std::slice::from_raw_parts(bits_ptr as *const u8, total_bytes) };
    let drawn = detect_drawn_extent(bgra, phys_w as usize, phys_h as usize);
    let (eff_w, eff_h) = verify_capture_alignment(&plan, drawn, !secure_screen_rects.is_empty())
        .map_err(|reason| err(NOT_DISPATCHED, reason))?;

    // 按 ROI（逻辑点坐标）换算到有效内容画布像素，彻底消除高 DPI 下右下大面积黑边。
    let max_cx = eff_w as f64;
    let max_cy = eff_h as f64;
    let crop_x0f = (roi_x * scale * plan.map_x).clamp(0.0, (max_cx - 1.0).max(0.0));
    let crop_y0f = (roi_y * scale * plan.map_y).clamp(0.0, (max_cy - 1.0).max(0.0));
    let crop_x1f = ((roi_x + roi_w) * scale * plan.map_x).clamp(crop_x0f + 1.0, max_cx);
    let crop_y1f = ((roi_y + roi_h) * scale * plan.map_y).clamp(crop_y0f + 1.0, max_cy);
    let crop_x0 = crop_x0f.floor() as usize;
    let crop_y0 = crop_y0f.floor() as usize;
    let crop_x1 = (crop_x1f.ceil() as usize).clamp(crop_x0 + 1, eff_w);
    let crop_y1 = (crop_y1f.ceil() as usize).clamp(crop_y0 + 1, eff_h);
    let crop_w = crop_x1 - crop_x0;
    let crop_h = crop_y1 - crop_y0;

    // 等比缩小（不放大）。
    let long_edge = crop_w.max(crop_h);
    let (out_w, out_h) = if long_edge > max_long_edge {
        let ratio = max_long_edge as f64 / long_edge as f64;
        (((crop_w as f64 * ratio).round() as usize).max(1), ((crop_h as f64 * ratio).round() as usize).max(1))
    } else {
        (crop_w, crop_h)
    };

    let mut rgb = vec![0u8; out_w * out_h * 3];
    for y in 0..out_h {
        let sy = crop_y0 + ((y as f64 + 0.5) * crop_h as f64 / out_h as f64).floor() as usize;
        let sy = sy.min(crop_y1 - 1);
        for x in 0..out_w {
            let sx = crop_x0 + ((x as f64 + 0.5) * crop_w as f64 / out_w as f64).floor() as usize;
            let sx = sx.min(crop_x1 - 1);
            let src = (sy * phys_w as usize + sx) * 4;
            let dst = (y * out_w + x) * 3;
            rgb[dst] = bgra[src + 2];     // R
            rgb[dst + 1] = bgra[src + 1]; // G
            rgb[dst + 2] = bgra[src];     // B
        }
    }

    // 按同一 DPI 映射系数把 UIA 物理密码框矩形精确涂黑到输出图像（外扩 3px）。
    let mut masked_count = 0usize;
    for rect in secure_screen_rects {
        let Some((ox0, oy0, ox1, oy1)) = map_secure_rect_to_output(
            rect.left - win.rect.left,
            rect.top - win.rect.top,
            rect.right - win.rect.left,
            rect.bottom - win.rect.top,
            &plan,
            crop_x0 as f64,
            crop_y0 as f64,
            crop_x1 as f64,
            crop_y1 as f64,
            out_w,
            out_h,
        ) else {
            continue;
        };
        for y in oy0..oy1 {
            let row = y * out_w * 3;
            for x in ox0..ox1 {
                let dst = row + x * 3;
                rgb[dst] = 0;
                rgb[dst + 1] = 0;
                rgb[dst + 2] = 0;
            }
        }
        masked_count += 1;
    }

    let png = encode_png_rgb(out_w as u32, out_h as u32, &rgb);
    let encoded = base64_encode(&png);
    let revision = FRAME_REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    let redactions: Vec<&str> = if masked_count > 0 { vec!["image_region"] } else { vec![] };

    Ok(json!({
        "mimeType": "image/png",
        "width": out_w,
        "height": out_h,
        "bytes": encoded,
        "frameRevision": revision,
        "windowWidth": logical_w,
        "windowHeight": logical_h,
        "scale": out_w as f64 / roi_w.max(1.0),
        "roi": {
            "x": roi_x,
            "y": roi_y,
            "width": roi_w,
            "height": roi_h,
        },
        "redactions": redactions,
    }))
}

// ---------- 纯 Rust PNG（RGB8, Sub 过滤 + zlib 固定哈夫曼 LZ77 压缩，失败回退 stored）与 Base64 编码 ----------

struct BitWriter {
    bytes: Vec<u8>,
    acc: u64,
    bits: u8,
}

impl BitWriter {
    fn new(capacity: usize) -> Self {
        Self { bytes: Vec::with_capacity(capacity), acc: 0, bits: 0 }
    }

    /// 按 DEFLATE LSB-first 顺序写入低 `len` 位。
    fn write_lsb(&mut self, value: u32, len: u8) {
        self.acc |= u64::from(value) << self.bits;
        self.bits += len;
        while self.bits >= 8 {
            self.bytes.push((self.acc & 0xff) as u8);
            self.acc >>= 8;
            self.bits -= 8;
        }
    }

    /// 按 RFC 1951 Huffman 规范（MSB-first）写入码字。
    fn write_msb(&mut self, code: u32, len: u8) {
        let mut reversed = 0u32;
        for i in 0..len {
            reversed = (reversed << 1) | ((code >> i) & 1);
        }
        self.write_lsb(reversed, len);
    }

    fn write_literal(&mut self, lit: u16) {
        if lit <= 143 {
            self.write_msb(0x30 + u32::from(lit), 8);
        } else if lit <= 255 {
            self.write_msb(0x190 + u32::from(lit - 144), 9);
        } else if lit <= 279 {
            self.write_msb(u32::from(lit - 256), 7);
        } else {
            self.write_msb(0xc0 + u32::from(lit - 280), 8);
        }
    }

    fn write_match(&mut self, length: usize, distance: usize) {
        const LEN_BASE: [usize; 29] = [
            3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
            35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
        ];
        const LEN_EXTRA: [u8; 29] = [
            0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
            3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
        ];
        const DIST_BASE: [usize; 30] = [
            1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
            257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
        ];
        const DIST_EXTRA: [u8; 30] = [
            0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
            7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
        ];

        let mut li = 0usize;
        if length == 258 {
            li = 28;
        } else {
            for i in 0..28 {
                if length >= LEN_BASE[i] && length < LEN_BASE[i + 1] {
                    li = i;
                    break;
                }
            }
        }
        self.write_literal(257 + li as u16);
        let lextra = LEN_EXTRA[li];
        if lextra > 0 {
            self.write_lsb((length - LEN_BASE[li]) as u32, lextra);
        }

        let mut di = 29usize;
        for i in 0..29 {
            if distance >= DIST_BASE[i] && distance < DIST_BASE[i + 1] {
                di = i;
                break;
            }
        }
        self.write_msb(di as u32, 5);
        let dextra = DIST_EXTRA[di];
        if dextra > 0 {
            self.write_lsb((distance - DIST_BASE[di]) as u32, dextra);
        }
    }

    fn finish(mut self) -> Vec<u8> {
        if self.bits > 0 {
            self.bytes.push((self.acc & 0xff) as u8);
        }
        self.bytes
    }
}

/// 纯 Rust RFC 1951 固定哈夫曼 LZ77 压缩：UI 截图经 Sub 过滤后存在大量连续零字节，压缩率通常可达 85%–95%。
fn deflate_fixed(data: &[u8]) -> Vec<u8> {
    const HASH_SIZE: usize = 1 << 14;
    const HASH_MASK: usize = HASH_SIZE - 1;
    const WINDOW: usize = 32_768;
    const MAX_MATCH: usize = 258;
    let hash3 = |idx: usize| -> usize {
        let v = (u32::from(data[idx]) << 16) | (u32::from(data[idx + 1]) << 8) | u32::from(data[idx + 2]);
        ((v.wrapping_mul(2_654_435_761)) >> 18) as usize & HASH_MASK
    };

    let mut head = vec![usize::MAX; HASH_SIZE];
    let mut prev = vec![usize::MAX; data.len()];
    let mut writer = BitWriter::new((data.len() / 4).max(64));
    // BFINAL=1, BTYPE=01 (fixed Huffman)
    writer.write_lsb(1, 1);
    writer.write_lsb(1, 2);

    let mut pos = 0usize;
    let limit = data.len();
    while pos < limit {
        // 对长重复字节（例如 UI 截图大片纯色在 Sub 过滤后的连续 0）做快速 RLE 匹配，兼顾速度与压缩比。
        let mut best_len = 0usize;
        let mut best_dist = 0usize;
        if pos + 3 <= limit {
            if pos > 0 && data[pos] == data[pos - 1] {
                let mut rle = 0usize;
                let max_len = (limit - pos).min(MAX_MATCH);
                while rle < max_len && data[pos + rle] == data[pos - 1] {
                    rle += 1;
                }
                if rle >= 3 {
                    best_len = rle;
                    best_dist = 1;
                }
            }
            let h = hash3(pos);
            let mut candidate = head[h];
            prev[pos] = candidate;
            head[h] = pos;
            if best_len < MAX_MATCH {
                let mut chain = 0usize;
                while candidate != usize::MAX && pos - candidate <= WINDOW && chain < 16 {
                    let max_len = (limit - pos).min(MAX_MATCH);
                    if data[candidate + best_len.min(max_len - 1)] == data[pos + best_len.min(max_len - 1)] {
                        let mut m = 0usize;
                        while m < max_len && data[candidate + m] == data[pos + m] {
                            m += 1;
                        }
                        if m >= 3 && m > best_len {
                            best_len = m;
                            best_dist = pos - candidate;
                            if best_len == MAX_MATCH {
                                break;
                            }
                        }
                    }
                    candidate = prev[candidate];
                    chain += 1;
                }
            }
        }

        if best_len >= 3 {
            writer.write_match(best_len, best_dist);
            let end = (pos + best_len).min(limit);
            // 为跳过的区间更新哈希表，只采样末尾若干位置控制耗时。
            let sample_start = end.saturating_sub(4).max(pos + 1);
            for i in sample_start..end {
                if i + 3 <= limit {
                    let h = hash3(i);
                    prev[i] = head[h];
                    head[h] = i;
                }
            }
            pos = end;
        } else {
            writer.write_literal(u16::from(data[pos]));
            pos += 1;
        }
    }
    writer.write_literal(256); // EOB
    writer.finish()
}

fn zlib_compress_or_store(raw: &[u8]) -> Vec<u8> {
    let compressed = deflate_fixed(raw);
    let stored_len = 6 + raw.len() + (raw.len() / 65_535 + 1) * 5;
    if 2 + compressed.len() + 4 < stored_len {
        let mut zlib = Vec::with_capacity(2 + compressed.len() + 4);
        zlib.push(0x78);
        zlib.push(0x01);
        zlib.extend_from_slice(&compressed);
        zlib.extend_from_slice(&adler32(raw).to_be_bytes());
        return zlib;
    }
    // 不可压缩数据回退 zlib stored blocks（每块最多 65535 字节）。
    let mut zlib = Vec::with_capacity(stored_len);
    zlib.push(0x78);
    zlib.push(0x01);
    let chunks: Vec<&[u8]> = if raw.is_empty() { vec![&[]] } else { raw.chunks(65_535).collect() };
    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx + 1 == chunks.len();
        zlib.push(if is_last { 1 } else { 0 });
        let len = chunk.len() as u16;
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&(!len).to_le_bytes());
        zlib.extend_from_slice(chunk);
    }
    zlib.extend_from_slice(&adler32(raw).to_be_bytes());
    zlib
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &byte in data {
        s1 = (s1 + u32::from(byte)) % 65_521;
        s2 = (s2 + s1) % 65_521;
    }
    (s2 << 16) | s1
}

fn write_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc_buf = Vec::with_capacity(4 + data.len());
    crc_buf.extend_from_slice(chunk_type);
    crc_buf.extend_from_slice(data);
    out.extend_from_slice(&crc32(&crc_buf).to_be_bytes());
}

fn encode_png_rgb(width: u32, height: u32, rgb: &[u8]) -> Vec<u8> {
    let stride = width as usize * 3;
    let mut raw = Vec::with_capacity((stride + 1) * height as usize);
    for y in 0..height as usize {
        raw.push(1); // filter type: Sub（bpp=3），显著提升纯色 UI 区域压缩率
        let start = y * stride;
        let row = &rgb[start..start + stride];
        for i in 0..stride {
            let left = if i >= 3 { row[i - 3] } else { 0 };
            raw.push(row[i].wrapping_sub(left));
        }
    }

    let zlib = zlib_compress_or_store(&raw);

    let mut out = Vec::with_capacity(64 + zlib.len());
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB, deflate, adaptive filter, no interlace
    write_chunk(&mut out, b"IHDR", &ihdr);
    write_chunk(&mut out, b"IDAT", &zlib);
    write_chunk(&mut out, b"IEND", &[]);
    out
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 { u32::from(chunk[1]) } else { 0 };
        let b2 = if chunk.len() > 2 { u32::from(chunk[2]) } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 0x3f) as usize] as char } else { '=' });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logical_box_scales_consistently_across_dpi() {
        let b100 = phys_rect_to_logical_box(RECT { left: 100, top: 200, right: 260, bottom: 240 }, (100, 200), 1.0);
        assert_eq!(b100, json!({ "x": 0, "y": 0, "width": 160, "height": 40 }));

        let b125 = phys_rect_to_logical_box(RECT { left: 125, top: 250, right: 325, bottom: 300 }, (100, 200), 1.25);
        assert_eq!(b125, json!({ "x": 20, "y": 40, "width": 160, "height": 40 }));

        let b150 = phys_rect_to_logical_box(RECT { left: 150, top: 300, right: 450, bottom: 360 }, (120, 240), 1.5);
        assert_eq!(b150, json!({ "x": 20, "y": 40, "width": 200, "height": 40 }));

        let b_zero = phys_rect_to_logical_box(RECT { left: 10, top: 20, right: 10, bottom: 20 }, (0, 0), 0.0);
        assert_eq!(b_zero, json!({ "x": 10, "y": 20, "width": 1, "height": 1 }));
    }

    #[test]
    fn walk_step_distinguishes_empty_s_ok_from_com_failure() {
        // S_OK + NULL 在 windows-core 中表示为 Error::empty()，必须视作正常无子节点。
        let benign = walk_step_strict(Err(windows::core::Error::empty()));
        assert!(matches!(benign, Ok(None)));

        // E_ACCESSDENIED 等失败 HRESULT 必须视作底层读取失败，拒绝继续截图。
        let denied = windows::core::Error::from_hresult(windows::core::HRESULT(0x8007_0005u32 as i32));
        assert!(matches!(walk_step_strict(Err(denied)), Err(())));

        // UIA_E_TIMEOUT 同样必须视作读取失败。
        let timeout = windows::core::Error::from_hresult(windows::core::HRESULT(0x8013_1505u32 as i32));
        assert!(matches!(walk_step_strict(Err(timeout)), Err(())));
    }

    #[test]
    fn encode_png_rgb_compresses_ui_like_image() {
        let (w, h) = (320u32, 200u32);
        let mut rgb = vec![245u8; (w * h * 3) as usize];
        // 模拟标题栏与按钮色块
        for y in 0..32 {
            for x in 0..w {
                let i = ((y * w + x) * 3) as usize;
                rgb[i] = 30;
                rgb[i + 1] = 64;
                rgb[i + 2] = 175;
            }
        }
        let png = encode_png_rgb(w, h, &rgb);
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert!(png.len() < rgb.len() / 10, "UI 截图压缩率应显著优于未压缩 RGB：{} vs {}", png.len(), rgb.len());
    }

    #[test]
    fn dpi_unaware_and_aware_plans_align_content_and_mask() {
        // 实机 175%（168 DPI）场景：物理 1008x838，DPI-unaware WinForms 仅绘制左上 576x479。
        let unaware_175 = plan_capture_geometry(1008, 838, 168, 96, WindowDpiMode::Unaware).unwrap();
        assert_eq!(unaware_175.content_w, 576);
        assert_eq!(unaware_175.content_h, 479);
        let mask = map_secure_rect_to_output(
            140, 81, 595, 123, &unaware_175, 0.0, 0.0, 576.0, 479.0, 576, 479,
        ).unwrap();
        // 物理 140/1.75=80、81/1.75=46，外扩 3px 后精确定位到 46px 密码框行，不会错位挡住 114px 状态行。
        assert!(mask.0 <= 80 && mask.1 <= 46 && mask.2 >= 340 && mask.3 >= 70 && mask.3 < 85, "遮罩矩形异常: {:?}", mask);

        // 覆盖 100% / 125% / 150% / 200% 缩放。
        for (mon_dpi, exp_w, exp_h) in [(96, 576, 479), (120, 461, 383), (144, 384, 319), (192, 288, 240)] {
            let p = plan_capture_geometry(576, 479, mon_dpi, 96, WindowDpiMode::Unaware).unwrap();
            assert_eq!((p.content_w, p.content_h), (exp_w, exp_h));
        }

        // Per-Monitor-Aware 在 150% 下满画布绘制，比例为 1.0。
        let pm = plan_capture_geometry(1200, 900, 144, 144, WindowDpiMode::PerMonitorAware).unwrap();
        assert_eq!((pm.content_w, pm.content_h), (1200, 900));
        assert!((pm.map_x - 1.0).abs() < 1e-6);

        // 未知感知模式且非 100% DPI 必须拒绝输出。
        assert_eq!(plan_capture_geometry(1008, 838, 168, 96, WindowDpiMode::Unknown), Err("dpi_awareness_unverified"));
    }

    #[test]
    fn sentinel_extent_and_alignment_guard_block_mismatched_masks() {
        let (pw, ph) = (100usize, 80usize);
        let mut bgra = vec![0u8; pw * ph * 4];
        for px in bgra.chunks_exact_mut(4) {
            px.copy_from_slice(&SENTINEL_BGRA);
        }
        // 全是哨兵色（空白捕获）必须拒绝。
        assert_eq!(detect_drawn_extent(&bgra, pw, ph), None);
        let plan = plan_capture_geometry(100, 80, 96, 96, WindowDpiMode::PerMonitorAware).unwrap();
        assert_eq!(verify_capture_alignment(&plan, None, true), Err("mask_alignment_unverified"));

        // 左上 57x46 绘制（类似 DPI 错位未识别）必须拒绝，禁止返回未对齐遮罩。
        for y in 0..46 {
            for x in 0..57 {
                let i = (y * pw + x) * 4;
                bgra[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }
        assert_eq!(detect_drawn_extent(&bgra, pw, ph), Some((57, 46)));
        assert_eq!(verify_capture_alignment(&plan, Some((57, 46)), true), Err("mask_alignment_unverified"));

        // 与预期尺寸匹配（含 4px 阴影边框小偏差）允许通过。
        assert_eq!(verify_capture_alignment(&plan, Some((96, 78)), true), Ok((96, 78)));
    }
}
