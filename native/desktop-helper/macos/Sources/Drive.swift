// 真实键鼠驱动（drive）与输入守卫（InputGuard）：
// - 仅在具备辅助功能与输入监听权限、且 CGEventTap 成功启动时才对外声明支持 drive；
// - 只忽略带有本进程唯一 selfEventMagic 标记的注入事件，其他任何来源（真实用户或其他注入源）一律视为外部输入；
// - 监听模式为 .listenOnly，绝不拦截或吞掉用户的普通键鼠输入；
// - 连续两次 Escape（间隔 <= 500ms）触发 emergency_stop，drive 期间检测到外部输入触发 user_input；
// - 精确追踪本组件当前按住的键与鼠标按钮，停止或退出时只释放本组件持有的输入状态。
import AppKit
import ApplicationServices
import Foundation

/// 本进程唯一的 64 位事件来源标记，用于准确区分本组件注入与外部输入。
let selfEventMagic: Int64 = Int64(bitPattern: 0x4352_4541_0000_0000) ^ Int64(getpid())

/// CGEventTap 的全局 C 回调：不能捕获上下文，转发给 InputGuard 单例。
private let inputGuardCallback: CGEventTapCallBack = { proxy, type, event, _ in
    InputGuard.shared.handleEvent(proxy: proxy, type: type, event: event)
    return Unmanaged.passUnretained(event)
}

final class InputGuard {
    static let shared = InputGuard()

    private let lock = NSLock()
    /// 专用异步派发队列：避免在 CGEventTap 回调内执行 stdout 写入或 CGEvent.post 触发系统超时禁用。
    private let dispatchQueue = DispatchQueue(label: "creaone.desktop-helper.input-guard", qos: .userInteractive)
    private var tap: CFMachPort?
    private var runLoop: CFRunLoop?
    private var thread: Thread?
    private var started = false
    private var active = false
    private var driveActive = false
    private var driveAborted = false
    private var lastEscapeAt: TimeInterval = 0
    private var lastMousePoint: CGPoint?
    private var heldKeys: [CGKeyCode] = []
    private var heldButtons: [CGMouseButton] = []
    private var inFlight = 0

    private init() {}

    var isActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return active
    }

    var isDriveAborted: Bool {
        lock.lock()
        defer { lock.unlock() }
        return driveAborted
    }

    var inFlightCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return inFlight
    }

    /// 按需启动输入监听线程；权限不足或创建失败时如实返回 false。
    @discardableResult
    func ensureStarted() -> Bool {
        guard AXIsProcessTrusted(), CGPreflightListenEventAccess() else {
            lock.lock()
            active = false
            lock.unlock()
            return false
        }
        lock.lock()
        if active {
            lock.unlock()
            return true
        }
        if started {
            let current = active
            lock.unlock()
            return current
        }
        started = true
        lock.unlock()

        let ready = DispatchSemaphore(value: 0)
        var created = false

        let mask: CGEventMask = [
            CGEventType.keyDown,
            CGEventType.leftMouseDown,
            CGEventType.rightMouseDown,
            CGEventType.otherMouseDown,
            CGEventType.scrollWheel,
            CGEventType.mouseMoved,
        ].reduce(0) { $0 | (CGEventMask(1) << $1.rawValue) }

        let worker = Thread { [weak self] in
            guard let self = self else {
                ready.signal()
                return
            }
            guard let eventTap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .listenOnly,
                eventsOfInterest: mask,
                callback: inputGuardCallback,
                userInfo: nil
            ) else {
                self.lock.lock()
                self.active = false
                self.started = false
                self.lock.unlock()
                ready.signal()
                return
            }
            let loop = CFRunLoopGetCurrent()
            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, eventTap, 0)
            CFRunLoopAddSource(loop, source, .commonModes)
            CGEvent.tapEnable(tap: eventTap, enable: true)

            self.lock.lock()
            self.tap = eventTap
            self.runLoop = loop
            self.active = true
            self.lock.unlock()
            created = true
            ready.signal()

            CFRunLoopRun()

            self.lock.lock()
            self.active = false
            self.started = false
            self.tap = nil
            self.runLoop = nil
            self.lock.unlock()
        }
        worker.qualityOfService = .userInteractive
        lock.lock()
        thread = worker
        lock.unlock()
        worker.start()

        _ = ready.wait(timeout: .now() + 1.5)
        lock.lock()
        let ok = active || created
        if !ok { started = false }
        lock.unlock()
        return ok
    }

    func stop() {
        lock.lock()
        let loop = runLoop
        let eventTap = tap
        tap = nil
        runLoop = nil
        active = false
        started = false
        driveActive = false
        lock.unlock()
        if let eventTap = eventTap {
            CGEvent.tapEnable(tap: eventTap, enable: false)
            CFMachPortInvalidate(eventTap)
        }
        if let loop = loop {
            CFRunLoopStop(loop)
        }
    }

    func beginDriveAction() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if !active || driveAborted { return false }
        driveActive = true
        inFlight += 1
        return true
    }

    func endDriveAction() {
        lock.lock()
        if inFlight > 0 { inFlight -= 1 }
        if inFlight == 0 { driveActive = false }
        lock.unlock()
    }

    func stopDriveAndRelease() {
        lock.lock()
        driveActive = false
        driveAborted = false
        lastEscapeAt = 0
        lastMousePoint = nil
        lock.unlock()
        releaseHeldInput()
    }

    func recordKeyDown(_ keyCode: CGKeyCode) {
        lock.lock()
        if !heldKeys.contains(keyCode) { heldKeys.append(keyCode) }
        lock.unlock()
    }

    func recordKeyUp(_ keyCode: CGKeyCode) {
        lock.lock()
        heldKeys.removeAll { $0 == keyCode }
        lock.unlock()
    }

    func recordMouseDown(_ button: CGMouseButton) {
        lock.lock()
        if !heldButtons.contains(button) { heldButtons.append(button) }
        lock.unlock()
    }

    func recordMouseUp(_ button: CGMouseButton) {
        lock.lock()
        heldButtons.removeAll { $0 == button }
        lock.unlock()
    }

    /// 仅释放本组件当前按下尚未抬起的按键与鼠标按钮，绝不触碰用户自己的输入状态。
    func releaseHeldInput() {
        lock.lock()
        let keys = heldKeys.reversed()
        let buttons = heldButtons.reversed()
        heldKeys.removeAll()
        heldButtons.removeAll()
        lock.unlock()

        let source = CGEventSource(stateID: .hidSystemState)
        let currentPos = CGEvent(source: nil)?.location ?? .zero
        for button in buttons {
            let upType: CGEventType
            switch button {
            case .left: upType = .leftMouseUp
            case .right: upType = .rightMouseUp
            default: upType = .otherMouseUp
            }
            if let event = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: currentPos, mouseButton: button) {
                event.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
                event.post(tap: .cghidEventTap)
            }
        }
        for keyCode in keys {
            if let event = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
                event.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
                event.post(tap: .cghidEventTap)
            }
        }
    }

    fileprivate func handleEvent(proxy _: CGEventTapProxy, type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lock.lock()
            let currentTap = tap
            lock.unlock()
            if let currentTap = currentTap {
                CGEvent.tapEnable(tap: currentTap, enable: true)
            }
            return
        }

        // 只排除经确认带有本进程唯一标记的注入事件；其余（含其他程序注入）均视为外部输入。
        if event.getIntegerValueField(.eventSourceUserData) == selfEventMagic {
            return
        }

        let now = Date().timeIntervalSince1970
        var triggerEmergency = false
        var triggerUserInput = false

        lock.lock()
        if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53 {
            if lastEscapeAt > 0 && now - lastEscapeAt <= 0.5 {
                lastEscapeAt = 0
                driveAborted = true
                driveActive = false
                triggerEmergency = true
            } else {
                lastEscapeAt = now
                if driveActive {
                    driveAborted = true
                    driveActive = false
                    triggerUserInput = true
                }
            }
        } else if driveActive {
            switch type {
            case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
                driveAborted = true
                driveActive = false
                triggerUserInput = true
            case .mouseMoved:
                let point = event.location
                if let prev = lastMousePoint {
                    let dist = hypot(point.x - prev.x, point.y - prev.y)
                    if dist > 12 {
                        driveAborted = true
                        driveActive = false
                        triggerUserInput = true
                    }
                } else {
                    lastMousePoint = point
                }
            default:
                break
            }
        } else if type == .mouseMoved {
            lastMousePoint = event.location
        }
        lock.unlock()

        if triggerEmergency {
            dispatchQueue.async { [weak self] in
                self?.releaseHeldInput()
                emitEvent(["type": "emergency_stop"])
            }
        } else if triggerUserInput {
            dispatchQueue.async { [weak self] in
                self?.releaseHeldInput()
                emitEvent(["type": "user_input"])
            }
        }
    }
}

// ---------- 按键解析 ----------

private let namedKeyCodes: [String: CGKeyCode] = [
    "return": 36, "enter": 36,
    "tab": 48,
    "space": 49, " ": 49,
    "delete": 117, "forwarddelete": 117,
    "backspace": 51,
    "escape": 53, "esc": 53,
    "arrowleft": 123, "left": 123,
    "arrowright": 124, "right": 124,
    "arrowdown": 125, "down": 125,
    "arrowup": 126, "up": 126,
    "home": 115,
    "end": 119,
    "pageup": 116,
    "pagedown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
    "m": 46, ".": 47, "`": 50,
]

private struct KeySpec {
    let keyCode: CGKeyCode
    let modifiers: [(CGKeyCode, CGEventFlags)]
    let flags: CGEventFlags
}

private func parseKeySpec(_ raw: String) -> KeySpec? {
    let parts = raw.split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }
    guard let keyName = parts.last, let keyCode = namedKeyCodes[keyName] else { return nil }
    var modifiers: [(CGKeyCode, CGEventFlags)] = []
    var flags: CGEventFlags = []
    for mod in parts.dropLast() {
        switch mod {
        case "cmd", "command", "meta", "super":
            modifiers.append((55, .maskCommand))
            flags.insert(.maskCommand)
        case "ctrl", "control":
            modifiers.append((59, .maskControl))
            flags.insert(.maskControl)
        case "alt", "option":
            modifiers.append((58, .maskAlternate))
            flags.insert(.maskAlternate)
        case "shift":
            modifiers.append((56, .maskShift))
            flags.insert(.maskShift)
        default:
            return nil
        }
    }
    return KeySpec(keyCode: keyCode, modifiers: modifiers, flags: flags)
}

private func driveNotDispatched(_ reason: String) -> [String: Any] {
    ["state": "not_dispatched", "reason": reason]
}

/// 核对具体授权窗口是否处于焦点且目标点击点未被其他在屏窗口遮挡。
/// 返回 nil 表示全部核验通过，否则返回具体拒绝原因。
private func ensureTargetWindowFrontmost(_ window: WindowRef, screenPoint: CGPoint?) -> String? {
    guard let app = runningApp(window.pid) else { return "window_changed" }
    // 先尝试抬升授权窗口本身并激活目标应用。
    _ = AXUIElementPerformAction(timed(window.element), kAXRaiseAction as CFString)
    _ = app.activate(options: [])

    let appElement = AXUIElementCreateApplication(window.pid)
    let deadline = Date().addingTimeInterval(0.3)
    var matchedTarget = false

    while Date() < deadline {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid {
            // 优先核对 focusedWindow，取不到时退回 mainWindow；必须是授权窗口本身。
            var focusedRef: CFTypeRef?
            let gotFocused = AXUIElementCopyAttributeValue(timed(appElement), kAXFocusedWindowAttribute as CFString, &focusedRef) == .success
            if !gotFocused || focusedRef == nil {
                _ = AXUIElementCopyAttributeValue(timed(appElement), kAXMainWindowAttribute as CFString, &focusedRef)
            }
            if let raw = focusedRef, CFGetTypeID(raw) == AXUIElementGetTypeID() {
                let focusedWindow = unsafeBitCast(raw, to: AXUIElement.self)
                let sameElement = CFEqual(focusedWindow, window.element)
                let focusedFrame = axFrame(focusedWindow) ?? .zero
                let focusedTitle = axString(focusedWindow, kAXTitleAttribute) ?? ""
                let sameId = windowNumber(focusedWindow, pid: window.pid, title: focusedTitle, frame: focusedFrame) == window.id
                if sameElement || sameId {
                    matchedTarget = true
                    break
                }
            }
        }
        Thread.sleep(forTimeInterval: 0.02)
    }
    guard matchedTarget else { return "window_changed" }

    // 检查窗口上是否挂有模态表单（AXSheet），避免键鼠误投到未确认弹窗。
    if let sheet = axAttribute(window.element, "AXSheet"), CFGetTypeID(sheet) == AXUIElementGetTypeID() {
        return "blocked_by_dialog"
    }

    // 对 click_point 额外核对屏幕 Z 序：点击点之前若有其他在屏窗口遮挡则拒绝派发。
    if let point = screenPoint {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return "window_changed"
        }
        let hasRealWindowId = window.id < 1_000_000_000
        var sawTarget = false
        for info in list {
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer != 0 { continue }
            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
            if alpha <= 0 { continue }
            let number = (info[kCGWindowNumber as String] as? NSNumber)?.intValue ?? -1
            if number == window.id {
                sawTarget = true
                break
            }
            if let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
               let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
               bounds.contains(point) {
                return "window_changed"
            }
        }
        if hasRealWindowId && !sawTarget {
            return "window_changed"
        }
    }
    return nil
}

/// 核对目标应用当前焦点控件是否为安全输入框（如密码框），防止按键把内容注入敏感字段。
private func isFocusedElementSecure(pid: pid_t) -> Bool {
    let appElement = AXUIElementCreateApplication(pid)
    var focusedRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(timed(appElement), kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
          let raw = focusedRef, CFGetTypeID(raw) == AXUIElementGetTypeID() else {
        return false
    }
    let focused = unsafeBitCast(raw, to: AXUIElement.self)
    return isSecureElement(focused)
}

/// 执行真实键鼠动作：仅支持 click_point 与 press，受 InputGuard、窗口边界与敏感区域保护。
func executeDriveAction(window: WindowRef, action: [String: Any]) throws -> [String: Any] {
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    guard InputGuard.shared.ensureStarted() else { return driveNotDispatched("unsupported_action") }
    guard InputGuard.shared.beginDriveAction() else { return driveNotDispatched("user_took_over") }
    defer {
        InputGuard.shared.releaseHeldInput()
        InputGuard.shared.endDriveAction()
    }

    let kind = action["kind"] as? String ?? ""
    if kind != "click_point" && kind != "press" {
        return driveNotDispatched("unsupported_action")
    }
    if window.minimized || !onScreen(window.frame, minimized: false) {
        return driveNotDispatched("window_changed")
    }

    guard let source = CGEventSource(stateID: .hidSystemState) else {
        return driveNotDispatched("not_operable")
    }

    if kind == "click_point" {
        guard let pointObj = action["point"] as? [String: Any],
              let x = (pointObj["x"] as? NSNumber)?.doubleValue,
              let y = (pointObj["y"] as? NSNumber)?.doubleValue,
              x.isFinite, y.isFinite else {
            throw RpcError(Rpc.invalidRequest, "invalid_point")
        }
        guard x >= 0, y >= 0, x < window.frame.width, y < window.frame.height else {
            return driveNotDispatched("not_operable")
        }
        let scan = collectSecureBoxes(root: window.element, windowFrame: window.frame)
        guard scan.complete else { return driveNotDispatched("sensitive_target") }
        let localPt = CGPoint(x: x, y: y)
        if scan.boxes.contains(where: { $0.contains(localPt) }) {
            return driveNotDispatched("sensitive_target")
        }
        let screenPoint = CGPoint(x: window.frame.minX + x, y: window.frame.minY + y)
        if let reason = ensureTargetWindowFrontmost(window, screenPoint: screenPoint) {
            return driveNotDispatched(reason)
        }
        if InputGuard.shared.isDriveAborted { return driveNotDispatched("user_took_over") }
        guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: screenPoint, mouseButton: .left),
              let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: screenPoint, mouseButton: .left) else {
            return driveNotDispatched("not_operable")
        }
        down.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
        up.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
        InputGuard.shared.recordMouseDown(.left)
        down.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.025)
        up.post(tap: .cghidEventTap)
        InputGuard.shared.recordMouseUp(.left)
        return ["state": InputGuard.shared.isDriveAborted ? "unknown" : "dispatched"]
    }

    // kind == "press"
    guard let keyName = action["key"] as? String, let spec = parseKeySpec(keyName) else {
        return driveNotDispatched("unsupported_action")
    }
    if let reason = ensureTargetWindowFrontmost(window, screenPoint: nil) {
        return driveNotDispatched(reason)
    }
    if isFocusedElementSecure(pid: window.pid) {
        return driveNotDispatched("sensitive_target")
    }
    if InputGuard.shared.isDriveAborted { return driveNotDispatched("user_took_over") }

    for (modCode, modFlag) in spec.modifiers {
        guard let modDown = CGEvent(keyboardEventSource: source, virtualKey: modCode, keyDown: true) else {
            return driveNotDispatched("not_operable")
        }
        modDown.flags = modFlag
        modDown.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
        InputGuard.shared.recordKeyDown(modCode)
        modDown.post(tap: .cghidEventTap)
    }
    guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: spec.keyCode, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: spec.keyCode, keyDown: false) else {
        return driveNotDispatched("not_operable")
    }
    keyDown.flags = spec.flags
    keyUp.flags = spec.flags
    keyDown.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
    keyUp.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
    InputGuard.shared.recordKeyDown(spec.keyCode)
    keyDown.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    keyUp.post(tap: .cghidEventTap)
    InputGuard.shared.recordKeyUp(spec.keyCode)
    for (modCode, _) in spec.modifiers.reversed() {
        if let modUp = CGEvent(keyboardEventSource: source, virtualKey: modCode, keyDown: false) {
            modUp.setIntegerValueField(.eventSourceUserData, value: selfEventMagic)
            modUp.post(tap: .cghidEventTap)
        }
        InputGuard.shared.recordKeyUp(modCode)
    }
    return ["state": InputGuard.shared.isDriveAborted ? "unknown" : "dispatched"]
}
