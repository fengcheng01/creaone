// 目标窗口：枚举、身份核对与握手。身份以 pid + 进程启动时间 + 原生窗口标识 + 代次为准，标题只供展示。
import AppKit
import ApplicationServices
import Foundation

struct WindowRef {
    let element: AXUIElement
    let pid: pid_t
    let id: Int
    let epoch: Int
    let title: String
    let frame: CGRect
    let minimized: Bool
}

typealias AXWindowGetter = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

/// AX 窗口与 CoreGraphics 窗口号的对应只能经系统私有接口取得；运行时动态查找，找不到时退回派生标识。
private let axWindowGetter: AXWindowGetter? = {
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
    return unsafeBitCast(symbol, to: AXWindowGetter.self)
}()

/// FNV-1a 32 位散列，用于生成稳定的小整数。
func fnv1a(_ text: String) -> Int {
    var hash: UInt32 = 2_166_136_261
    for byte in text.utf8 {
        hash ^= UInt32(byte)
        hash = hash &* 16_777_619
    }
    return Int(hash & 0x7fffffff)
}

func windowNumber(_ window: AXUIElement, pid: pid_t, title: String, frame: CGRect) -> Int {
    var number: CGWindowID = 0
    if let getter = axWindowGetter, getter(window, &number) == .success, number != 0 { return Int(number) }
    // 派生标识从 10 亿起，避免与真实的 CGWindowID 混淆。
    return 1_000_000_000 + fnv1a("\(pid)|\(title)|\(Int(frame.width))x\(Int(frame.height))") % 900_000_000
}

/// 窗口代次：只由不随缩放、移动、改名变化的属性计算；同一窗口号被新窗口复用时代次不同。
private func windowEpoch(_ id: Int, window: AXUIElement, frame _: CGRect) -> Int {
    let text = "\(id)|\(axString(window, kAXRoleAttribute) ?? "")|\(axString(window, kAXSubroleAttribute) ?? "")"
    return fnv1a(text)
}

func onScreen(_ frame: CGRect, minimized: Bool) -> Bool {
    if minimized || frame.isEmpty { return false }
    return NSScreen.screens.contains { $0.frame.intersects(frame) }
}

private func collectWindows(pid: pid_t) -> [WindowRef] {
    guard pid > 0 else { return [] }
    let application = AXUIElementCreateApplication(pid)
    guard let value = axAttribute(application, kAXWindowsAttribute), let windows = value as? [AXUIElement] else { return [] }
    var result: [WindowRef] = []
    for window in windows.prefix(50) {
        // 没有真正拿到辅助功能权限时，系统会把窗口替换成应用元素本身：这种占位不是可授权窗口。
        if CFEqual(window, application) || axString(window, kAXRoleAttribute) == "AXApplication" { continue }
        let frame = axFrame(window) ?? .zero
        let title = axString(window, kAXTitleAttribute) ?? ""
        let id = windowNumber(window, pid: pid, title: title, frame: frame)
        result.append(WindowRef(
            element: window, pid: pid, id: id, epoch: windowEpoch(id, window: window, frame: frame), title: title,
            frame: frame, minimized: axBool(window, kAXMinimizedAttribute) ?? false
        ))
    }
    return result
}

func windowIdentity(_ window: WindowRef, appId: String) -> [String: Any] {
    var result: [String: Any] = [
        "pid": Int(window.pid), "appId": appId, "nativeWindowId": String(window.id),
        "windowEpoch": window.epoch, "title": String(window.title.prefix(1024)),
        "appName": String((runningApp(window.pid)?.localizedName ?? appId).prefix(256)),
    ]
    if let start = processStartTime(window.pid) { result["processStartTime"] = start }
    return result
}

// ---------- 方法 ----------

func initializeResult(_ permissions: [String: Any]) -> [String: Any] {
    var arch = "unknown"
    #if arch(arm64)
        arch = "arm64"
    #elseif arch(x86_64)
        arch = "x64"
    #endif
    let guardActive = InputGuard.shared.ensureStarted()
    return [
        "protocolVersion": protocolVersion, "helperVersion": helperVersion, "platform": "darwin", "arch": arch,
        "pid": Int(getpid()), "permissions": permissions,
        // 仅在输入守卫可用时才上报支持真实键鼠（drive），否则保持仅后台语义操作。
        "capabilities": [
            "modes": guardActive ? ["background", "drive"] : ["background"],
            "reads": ["table", "list", "tree", "text"],
            "vision": true,
            "inputGuard": guardActive,
        ],
    ]
}

func listTargets() -> [String: Any] {
    var targets: [[String: Any]] = []
    var truncated = false
    // 只列出带界面的常规应用；不暴露自己的进程，也不列出没有可授权窗口的应用。
    let applications = NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular && $0.processIdentifier != getpid() &&
            !($0.bundleIdentifier ?? "").isEmpty
    }
    for application in applications.prefix(128) {
        let pid = application.processIdentifier
        let windows = collectWindows(pid: pid)
        if windows.isEmpty { continue }
        let appId = application.bundleIdentifier ?? ""
        var entry: [String: Any] = [
            "pid": Int(pid), "appId": appId, "appName": String((application.localizedName ?? appId).prefix(256)),
            "windows": windows.map { window in
                let item: [String: Any] = [
                    "nativeWindowId": String(window.id), "windowEpoch": window.epoch,
                    "title": String(window.title.prefix(1024)), "minimized": window.minimized,
                    "onScreen": onScreen(window.frame, minimized: window.minimized),
                ]
                return item
            },
        ]
        if let start = processStartTime(pid) { entry["processStartTime"] = start }
        targets.append(entry)
        if targets.count >= 128 { truncated = true; break }
    }
    return ["targets": targets, "truncated": truncated]
}

/// 按身份找到当前的真实窗口。找不到时上报 window_closed；进程或窗口代次变化按未发出处理。
func resolveWindow(_ identity: [String: Any]) throws -> WindowRef {
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    let pid = paramInt(identity["pid"], 0)
    guard pid > 0, let wanted = identity["nativeWindowId"] as? String else {
        throw RpcError(Rpc.invalidRequest, "invalid_window")
    }
    if let expected = (identity["processStartTime"] as? NSNumber)?.int64Value,
       let start = processStartTime(pid_t(pid)), start != expected {
        throw RpcError(Rpc.notDispatched, "process_changed")
    }
    guard let found = collectWindows(pid: pid_t(pid)).first(where: { String($0.id) == wanted }) else {
        emitEvent(windowClosed(pid: pid_t(pid), id: wanted, epoch: paramInt(identity["windowEpoch"], 0),
                               appId: identity["appId"] as? String ?? ""))
        throw RpcError(Rpc.notDispatched, "window_not_found")
    }
    let epoch = paramInt(identity["windowEpoch"], -1)
    if epoch >= 0 && found.epoch != epoch { throw RpcError(Rpc.notDispatched, "window_changed") }
    return found
}

/// 派发前核对窗口身份：同一进程、同一窗口、同一代次，且没有被最小化或移出屏幕。
func verifyWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let appId = identity["appId"] as? String ?? ""
    let pid = paramInt(identity["pid"], 0)
    guard pid > 0, let wanted = identity["nativeWindowId"] as? String else {
        throw RpcError(Rpc.invalidRequest, "invalid_window")
    }
    // 没有辅助功能权限时读不到任何窗口，不能把它误报成「窗口已关闭」。
    guard AXIsProcessTrusted() else { return ["ok": false, "reason": "not_found"] }
    let reason: String
    if let expected = (identity["processStartTime"] as? NSNumber)?.int64Value,
       let start = processStartTime(pid_t(pid)), start != expected {
        reason = "process_changed"
    } else if let window = collectWindows(pid: pid_t(pid)).first(where: { String($0.id) == wanted }) {
        if paramInt(identity["windowEpoch"], -1) >= 0 && paramInt(identity["windowEpoch"], 0) != window.epoch {
            reason = "window_changed"
        } else if window.minimized {
            reason = "minimized"
        } else if !onScreen(window.frame, minimized: false) {
            reason = "off_screen"
        } else {
            // 窗口上挂着表单时，下方控件都被遮挡：通知宿主让旧观察失效，重新观察后再操作。
            if let sheet = axAttribute(window.element, "AXSheet"), CFGetTypeID(sheet) == AXUIElementGetTypeID() {
                emitEvent(["type": "blocked_by_dialog", "window": [
                    "pid": pid, "appId": appId, "nativeWindowId": wanted, "windowEpoch": window.epoch,
                ]])
            }
            return ["ok": true, "window": windowIdentity(window, appId: appId)]
        }
    } else {
        emitEvent(windowClosed(pid: pid_t(pid), id: wanted, epoch: paramInt(identity["windowEpoch"], 0), appId: appId))
        reason = "not_found"
    }
    return ["ok": false, "reason": reason]
}

/// 窗口已不存在：上报宿主释放本轮授权。事件携带完整身份，宿主只对当前绑定的窗口作出反应。
private func windowClosed(pid: pid_t, id: String, epoch: Int, appId: String) -> [String: Any] {
    ["type": "window_closed", "window": ["pid": Int(pid), "appId": appId, "nativeWindowId": id, "windowEpoch": epoch]]
}

// ---------- 请求分发 ----------

func handle(method: String, params: [String: Any], permissions: [String: Any]) throws -> [String: Any] {
    switch method {
    case "initialize":
        setIdleExitMs(paramInt(params["idleExitMs"], 20_000))
        return initializeResult(permissions)
    case "permissions/get":
        return permissions
    case "targets/list":
        guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
        return listTargets()
    case "window/verify":
        return try verifyWindow(params)
    case "window/observe":
        return try observeWindow(params)
    case "window/read":
        return try readWindow(params)
    case "window/act":
        return try actOnWindow(params)
    case "window/wait":
        return try waitForCondition(params)
    case "window/scroll":
        return try scrollWindow(params)
    case "window/capture":
        return try captureWindow(params)
    case "session/stop":
        InputGuard.shared.stopDriveAndRelease()
        return ["released": true, "inFlight": InputGuard.shared.inFlightCount]
    case "ping":
        return ["pong": true, "inFlight": InputGuard.shared.inFlightCount]
    default:
        throw RpcError(Rpc.methodNotFound, "method_not_found")
    }
}
