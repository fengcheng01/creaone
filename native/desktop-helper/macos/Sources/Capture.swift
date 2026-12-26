// 按需窗口捕获：只在宿主明确请求时捕获指定窗口的指定区域。无法确认窗口边界时拒绝，绝不回退为整屏。
import AppKit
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

var frameRevisionCounter = 0

func captureWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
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
    let image = downscaled(try captureSync(filter: filter, configuration: configuration), maxLongEdge: maxLongEdge)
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
    ]
}
