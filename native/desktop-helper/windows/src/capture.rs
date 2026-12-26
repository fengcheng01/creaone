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
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject,
    BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::Accessibility::{IUIAutomationElement, IUIAutomationTreeWalker};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::PW_RENDERFULLCONTENT;

static FRAME_REVISION: AtomicU64 = AtomicU64::new(0);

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

/// 读取窗口所在屏幕的缩放比例（96 DPI = 1.0）。
pub(crate) fn window_scale(win: &Win) -> f64 {
    let dpi = unsafe { GetDpiForWindow(win.hwnd) };
    let effective = if dpi == 0 { 96 } else { dpi };
    effective as f64 / 96.0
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
    if phys_w <= 0 || phys_h <= 0 {
        return Err(err(NOT_DISPATCHED, "window_changed"));
    }
    let scale = window_scale(&win);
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

    let printed = unsafe { PrintWindow(win.hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)) };
    if !printed.as_bool() {
        // 绝不回退桌面整屏 BitBlt。
        return Err(err(NOT_DISPATCHED, "capture_failed"));
    }

    let total_bytes = (phys_w as usize).saturating_mul(phys_h as usize).saturating_mul(4);
    let bgra = unsafe { std::slice::from_raw_parts(bits_ptr as *const u8, total_bytes) };

    // 按 ROI 裁剪到物理像素坐标。
    let crop_x0 = ((roi_x * scale).floor() as isize).clamp(0, phys_w as isize - 1) as usize;
    let crop_y0 = ((roi_y * scale).floor() as isize).clamp(0, phys_h as isize - 1) as usize;
    let crop_x1 = (((roi_x + roi_w) * scale).ceil() as isize).clamp(crop_x0 as isize + 1, phys_w as isize) as usize;
    let crop_y1 = (((roi_y + roi_h) * scale).ceil() as isize).clamp(crop_y0 as isize + 1, phys_h as isize) as usize;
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

    // 涂黑与 ROI 相交的密码框区域（向外扩 2px）。
    let mut masked_count = 0usize;
    let sx_out = out_w as f64 / crop_w as f64;
    let sy_out = out_h as f64 / crop_h as f64;
    for rect in secure_screen_rects {
        let rx0 = (rect.left - win.rect.left).max(crop_x0 as i32);
        let ry0 = (rect.top - win.rect.top).max(crop_y0 as i32);
        let rx1 = (rect.right - win.rect.left).min(crop_x1 as i32);
        let ry1 = (rect.bottom - win.rect.top).min(crop_y1 as i32);
        if rx1 <= rx0 || ry1 <= ry0 {
            continue;
        }
        let ox0 = (((rx0 - crop_x0 as i32) as f64 * sx_out) as isize - 2).clamp(0, out_w as isize) as usize;
        let oy0 = (((ry0 - crop_y0 as i32) as f64 * sy_out) as isize - 2).clamp(0, out_h as isize) as usize;
        let ox1 = (((rx1 - crop_x0 as i32) as f64 * sx_out).ceil() as isize + 2).clamp(0, out_w as isize) as usize;
        let oy1 = (((ry1 - crop_y0 as i32) as f64 * sy_out).ceil() as isize + 2).clamp(0, out_h as isize) as usize;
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
}
