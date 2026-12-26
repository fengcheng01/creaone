// 按需窗口捕获：只在宿主明确请求时捕获指定窗口的指定区域。无法确认窗口边界时拒绝，绝不回退为整屏。
import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

/** 一次异步调用的结果传递：ScreenCaptureKit 只有异步接口，协议循环是同步串行的。 */
private final class AsyncResult {
    var image: CGImage?
    var windows: [SCWindow]?
    var error: Error?
}

private func awaitResult(_ timeout: TimeInterval, _ work: @escaping (AsyncResult) async -> Void) throws -> AsyncResult {
    let done = DispatchSemaphore(value: 0)
    let result = AsyncResult()
    Task.detached(priority: .userInitiated) {
        defer { done.signal() }
        await work(result)
    }
    guard done.wait(timeout: .now() + timeout) == .success else { throw RpcError(Rpc.notDispatched, "capture_timeout") }
    return result
}

private func shareableWindows() throws -> [SCWindow] {
    let result = try awaitResult(5) { box in
        do {
            // 枚举系统可共享的窗口只为按窗口号定位目标；之后始终按「单个窗口」过滤捕获，不含桌面与其他窗口。
            let content = try await SCShareableContent.current
            box.windows = content.windows
        } catch { box.error = error }
    }
    if let error = result.error { throw RpcError(Rpc.permissionMissing, "screen_recording_unavailable: \(error.localizedDescription)") }
    return result.windows ?? []
}

/// 目标窗口所在屏幕的每逻辑点像素数。
private func screenScale(_ frame: CGRect) -> Double {
    let screens = NSScreen.screens
    if screens.count == 1 { return Double(screens[0].backingScaleFactor) }
    let origin = CGPoint(x: frame.midX, y: frame.midY)
    return Double(screens.first { $0.frame.contains(origin) }?.backingScaleFactor ?? screens.first?.backingScaleFactor ?? 2)
}

private func captureSync(filter: SCContentFilter, configuration: SCStreamConfiguration) throws -> CGImage {
    let result = try awaitResult(8) { box in
        do { box.image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) }
        catch { box.error = error }
    }
    if let error = result.error { throw RpcError(Rpc.permissionMissing, "screen_recording_unavailable: \(error.localizedDescription)") }
    guard let image = result.image else { throw RpcError(Rpc.notDispatched, "capture_failed") }
    return image
}

/** 长边超过上限时等比缩小；不放大。 */
private func downscaled(_ image: CGImage, maxLongEdge: Int) -> CGImage {
    let width = image.width, height = image.height
    let longEdge = max(width, height)
    guard maxLongEdge > 0, longEdge > maxLongEdge, width > 0, height > 0 else { return image }
    let ratio = Double(maxLongEdge) / Double(longEdge)
    let target = CGSize(width: max(1, Int(Double(width) * ratio)), height: max(1, Int(Double(height) * ratio)))
    guard let context = CGContext(data: nil, width: Int(target.width), height: Int(target.height), bitsPerComponent: 8,
                                  bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return image }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(origin: .zero, size: target))
    return context.makeImage() ?? image
}

struct SecureScanResult {
    let boxes: [CGRect]
    let complete: Bool
    let reason: String?
}

/** 收集目标窗口内安全输入框（如密码框）的相对窗口逻辑坐标矩形，用于截图像素涂黑与键鼠避让。
 *  严格区分「确实无子控件/无子角色」与「底层 AX 读取失败」；出现读取异常、不可测矩形、
 *  深度截断或节点预算耗尽时如实标记 complete=false，由调用方拒绝截图或点击。 */
func collectSecureBoxes(root: AXUIElement, windowFrame: CGRect) -> SecureScanResult {
    let (rootErr, rootChildrenRaw) = axCopyAttributeStrict(root, kAXChildrenAttribute)
    guard rootErr == .success, let rootChildren = rootChildrenRaw as? [AXUIElement] else {
        return SecureScanResult(boxes: [], complete: false, reason: "privacy_scan_read_failed")
    }
    var boxes: [CGRect] = []
    var queue: [(AXUIElement, Int, String?)] = rootChildren.map { ($0, 1, "window") }
    var cursor = 0
    var visited = 0
    let maxDepth = 48
    let maxNodes = 4000
    let maxQueue = maxNodes * 8
    while cursor < queue.count && visited < maxNodes {
        let (element, depth, parentRole) = queue[cursor]
        cursor += 1
        visited += 1
        let (roleErr, roleRaw) = axCopyAttributeStrict(element, kAXRoleAttribute)
        guard roleErr == .success, let rawRole = roleRaw as? String else {
            return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_read_failed")
        }
        let (subroleErr, subroleRaw) = axCopyAttributeStrict(element, kAXSubroleAttribute)
        let rawSubrole: String?
        if subroleErr == .success {
            rawSubrole = subroleRaw as? String
        } else if isBenignMissingAttribute(subroleErr) {
            rawSubrole = nil
        } else {
            return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_read_failed")
        }
        let role = mapRole(role: rawRole, subrole: rawSubrole, parentRole: parentRole)
        if isSecureRole(role: rawRole, subrole: rawSubrole) || role == "secure_text_field" {
            guard let frame = axFrame(element), !frame.isEmpty else {
                return SecureScanResult(boxes: boxes, complete: false, reason: "secure_box_unmeasurable")
            }
            boxes.append(CGRect(
                x: frame.minX - windowFrame.minX,
                y: frame.minY - windowFrame.minY,
                width: frame.width,
                height: frame.height
            ))
            continue
        }
        let (childrenErr, childrenRaw) = axCopyAttributeStrict(element, kAXChildrenAttribute)
        let children: [AXUIElement]
        if childrenErr == .success {
            guard let list = childrenRaw as? [AXUIElement] else {
                return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_read_failed")
            }
            children = list
        } else if isBenignMissingAttribute(childrenErr) {
            children = []
        } else {
            return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_read_failed")
        }
        if !children.isEmpty {
            if depth >= maxDepth {
                return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_incomplete")
            }
            if queue.count + children.count > maxQueue {
                return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_incomplete")
            }
            for child in children {
                queue.append((child, depth + 1, role))
            }
        }
    }
    if cursor < queue.count {
        return SecureScanResult(boxes: boxes, complete: false, reason: "privacy_scan_incomplete")
    }
    return SecureScanResult(boxes: boxes, complete: true, reason: nil)
}

/** 在图像像素空间涂黑与 roi 相交的安全控件区域（CoreGraphics 左下原点，Y 轴需翻转）。
 *  若存在需要遮罩的区域但图形上下文创建或合成失败，返回 nil，绝不回退返回未遮罩原图。 */
private func maskSecureRegions(_ image: CGImage, boxes: [CGRect], roi: CGRect) -> (CGImage, Int)? {
    let intersecting = boxes.map { $0.intersection(roi) }.filter { !$0.isNull && !$0.isEmpty }
    guard !intersecting.isEmpty, roi.width > 0, roi.height > 0 else { return (image, 0) }
    let width = image.width, height = image.height
    guard let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    context.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
    let scaleX = CGFloat(width) / roi.width
    let scaleY = CGFloat(height) / roi.height
    let pad: CGFloat = 2
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    var count = 0
    for rect in intersecting {
        let relMinX = rect.minX - roi.minX
        let relMaxY = rect.maxY - roi.minY
        let raw = CGRect(
            x: relMinX * scaleX - pad,
            y: CGFloat(height) - (relMaxY * scaleY) - pad,
            width: rect.width * scaleX + pad * 2,
            height: rect.height * scaleY + pad * 2
        )
        let clipped = raw.intersection(bounds)
        if !clipped.isNull && !clipped.isEmpty {
            context.fill(clipped)
            count += 1
        }
    }
    guard let masked = context.makeImage() else { return nil }
    return (masked, count)
}

var frameRevisionCounter = 0

func captureWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
    // 必须具备辅助功能权限以识别敏感输入框区域，无法核验时拒绝输出截图。
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    guard CGPreflightScreenCaptureAccess() else { throw RpcError(Rpc.permissionMissing, "screen_recording_missing") }
    let maxLongEdge = paramInt(params["maxLongEdge"], 1280)
    // 只截取窗口内的区域：请求的 roi 用窗口逻辑坐标表示，越界部分裁掉。
    var roi = CGRect(origin: .zero, size: window.frame.size)
    if let raw = params["roi"] as? [String: Any] {
        let width = paramDouble(raw["width"], 0), height = paramDouble(raw["height"], 0)
        guard width > 0, height > 0 else { throw RpcError(Rpc.invalidRequest, "invalid_roi") }
        let requested = CGRect(x: paramDouble(raw["x"], 0), y: paramDouble(raw["y"], 0), width: width, height: height)
        roi = requested.intersection(CGRect(origin: .zero, size: window.frame.size))
        guard !roi.isNull, !roi.isEmpty else { throw RpcError(Rpc.invalidRequest, "invalid_roi") }
    }
    // 捕获前再核对一次窗口仍然存在且身份一致。
    guard let shareable = try shareableWindows().first(where: { Int($0.windowID) == window.id }) else {
        throw RpcError(Rpc.notDispatched, "window_not_found")
    }
    let scale = screenScale(window.frame)
    let configuration = SCStreamConfiguration()
    configuration.sourceRect = roi
    configuration.width = max(1, Int(roi.width * scale))
    configuration.height = max(1, Int(roi.height * scale))
    configuration.ignoreShadowsSingleWindow = true
    configuration.showsCursor = false
    configuration.capturesAudio = false
    configuration.captureResolution = .best
    let filter = SCContentFilter(desktopIndependentWindow: shareable)
    // 先完成敏感控件扫描：无法确认遮罩完整性时直接拒绝捕获，绝不输出未遮罩画面。
    let scan = collectSecureBoxes(root: window.element, windowFrame: window.frame)
    guard scan.complete else {
        throw RpcError(Rpc.notDispatched, scan.reason ?? "privacy_scan_incomplete")
    }
    let rawImage = downscaled(try captureSync(filter: filter, configuration: configuration), maxLongEdge: maxLongEdge)
    guard let (image, maskedCount) = maskSecureRegions(rawImage, boxes: scan.boxes, roi: roi) else {
        throw RpcError(Rpc.notDispatched, "privacy_mask_failed")
    }
    guard let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
        throw RpcError(Rpc.notDispatched, "encode_failed")
    }
    frameRevisionCounter += 1
    return [
        "mimeType": "image/png", "width": image.width, "height": image.height, "bytes": data.base64EncodedString(),
        "frameRevision": frameRevisionCounter, "windowWidth": window.frame.width, "windowHeight": window.frame.height,
        "scale": Double(image.width) / max(roi.width, 1), "roi": [
            "x": roi.minX, "y": roi.minY, "width": roi.width, "height": roi.height,
        ],
        "redactions": maskedCount > 0 ? ["image_region"] : [],
    ]
}
