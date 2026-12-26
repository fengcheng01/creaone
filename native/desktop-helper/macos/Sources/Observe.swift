// 语义观察与状态断言：只读取无障碍树，不截图、不采集画面。
import AppKit
import ApplicationServices
import Foundation

struct ObserveLimits {
    var maxDepth = 24
    var maxNodes = 600
    var maxStringChars = 256
    var maxBytes = 96 * 1024
}

/// 一次观察的累计状态：节点数、字节数、用过的排除类别与截断原因。
final class WalkState {
    let limits: ObserveLimits
    let includeValues: Bool
    let windowFrame: CGRect
    var elements: [[String: Any]] = []
    var redactions = Set<String>()
    var truncated: String?
    private var bytes = 0

    init(limits: ObserveLimits, includeValues: Bool, windowFrame: CGRect) {
        self.limits = limits
        self.includeValues = includeValues
        self.windowFrame = windowFrame
    }

    var isFull: Bool { elements.count >= limits.maxNodes }

    /// 写入一个控件，返回它的统一角色，供子控件做上下文判断。超出总字节上限时停止并记录原因。
    @discardableResult
    func emit(_ element: AXUIElement, path: [Int], parentRole: String?, childCount: Int?) -> String {
        let wire = wireElement(element, path: path, parentRole: parentRole, includeValues: includeValues,
                               maxChars: limits.maxStringChars, windowFrame: windowFrame, redactions: &redactions)
        let size = ((wire["name"] as? String)?.utf8.count ?? 0) + ((wire["value"] as? String)?.utf8.count ?? 0) + path.count * 4 + 64
        if bytes + size > limits.maxBytes {
            if truncated == nil { truncated = "byte_limit" }
        } else {
            bytes += size
            if let childCount = childCount { var withChildren = wire; withChildren["children"] = childCount; elements.append(withChildren) }
            else { elements.append(wire) }
        }
        return wire["role"] as? String ?? "unknown"
    }
}

/// 由 AX 元素生成线元素：应用值策略、长度上限，并在窗口坐标系里给出位置。
func wireElement(_ element: AXUIElement, path: [Int], parentRole: String?, includeValues: Bool, maxChars: Int,
                 windowFrame: CGRect, redactions: inout Set<String>) -> [String: Any] {
    let role = mapRole(role: axString(element, kAXRoleAttribute), subrole: axString(element, kAXSubroleAttribute),
                       parentRole: parentRole)
    let isSecure = role == "secure_text_field" || isSecureElement(element)
    var result: [String: Any] = ["path": path, "role": isSecure ? "secure_text_field" : role, "enabled": axBool(element, kAXEnabledAttribute) ?? true]

    let title = axString(element, kAXTitleAttribute)
    let description = axString(element, kAXDescriptionAttribute)
    // 安全输入框在源头就不读取 kAXValueAttribute，杜绝敏感内容进入进程内存。
    let rawValue: String? = isSecure ? nil : axString(element, kAXValueAttribute)
    var name: String? = (title?.isEmpty == false) ? title : (description?.isEmpty == false) ? description : nil
    // 纯文本控件没有标签时，用它显示的文字作为名称，模型才能按名称定位。
    if name == nil && ["static_text", "text", "link"].contains(role) { name = rawValue }
    let clippedName = clip(name, maxChars)
    if let value = clippedName.value { result["name"] = value }
    if clippedName.truncated { redactions.insert("long_text") }

    if isSecure {
        // 安全输入框的值在源头就不读取，也不进入任何输出。
        result["secure"] = true
        result["redacted"] = "secure_value"
        redactions.insert("secure_value")
    } else if fieldValueRoles.contains(role) && !includeValues {
        if let value = rawValue, !value.isEmpty {
            result["redacted"] = "field_value"
            redactions.insert("field_value")
        }
    } else if let value = rawValue, !value.isEmpty {
        let clipped = clip(value, maxChars)
        result["value"] = clipped.value
        if clipped.truncated {
            result["redacted"] = "long_text"
            redactions.insert("long_text")
        }
    }

    if ["checkbox", "radio", "switch"].contains(role), let number = axNumber(element, kAXValueAttribute) {
        let state = number.intValue
        result["checked"] = state == 1 ? "checked" : state == 0 ? "unchecked" : "mixed"
    }

    if let frame = axFrame(element) {
        if frame.width < 1 || frame.height < 1 || !windowFrame.intersects(frame) { result["offscreen"] = true }
        if frame.width >= 1 && frame.height >= 1 {
            let local = CGRect(x: frame.minX - windowFrame.minX, y: frame.minY - windowFrame.minY, width: frame.width, height: frame.height)
            result["box"] = [
                "x": Int(local.minX.rounded()), "y": Int(local.minY.rounded()),
                "width": Int(frame.width.rounded()), "height": Int(frame.height.rounded()),
            ]
        }
    }
    result["actions"] = elementActions(element, role: role, actionNames: axActionNames(element))
    if let identifier = clip(axString(element, kAXIdentifierAttribute), 256).value, !identifier.isEmpty {
        result["identifier"] = identifier
    }
    return result
}

func mappedRole(_ element: AXUIElement, parentRole: String?) -> String {
    mapRole(role: axString(element, kAXRoleAttribute), subrole: axString(element, kAXSubroleAttribute), parentRole: parentRole)
}

/// 指定控件的父级统一角色：用于区分标签页、树形条目这类依赖上下文的角色。
func parentRoleOf(_ root: AXUIElement, _ path: [Int]) -> String? {
    guard path.count >= 2 else { return "window" }
    guard let parent = navigate(root, Array(path.dropLast())) else { return nil }
    var grandparent: String?
    if path.count >= 3, let ancestor = navigate(root, Array(path.dropLast(2))) { grandparent = mappedRole(ancestor, parentRole: nil) }
    return mappedRole(parent, parentRole: grandparent)
}

private func null(_ value: String?) -> Any { value.map { $0 } ?? NSNull() }

func observeWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    var limits = ObserveLimits()
    if let raw = params["limits"] as? [String: Any] {
        limits.maxDepth = paramInt(raw["maxDepth"], limits.maxDepth)
        limits.maxNodes = paramInt(raw["maxNodes"], limits.maxNodes)
        limits.maxStringChars = paramInt(raw["maxStringChars"], limits.maxStringChars)
    }
    let includeValues = params["includeValues"] as? Bool ?? false
    let state = WalkState(limits: limits, includeValues: includeValues, windowFrame: window.frame)
    let appId = identity["appId"] as? String ?? ""

    if let path = paramPath((params["focus"] as? [String: Any])?["path"]) {
        // 定点回读：只返回该控件及其直接子控件，供宿主在派发前核对目标此刻的状态。
        if let element = navigate(window.element, path) {
            let role = state.emit(element, path: path, parentRole: parentRoleOf(window.element, path), childCount: nil)
            for (index, child) in axChildren(element).enumerated() where !state.isFull {
                state.emit(child, path: path + [index], parentRole: role, childCount: nil)
            }
        }
    } else {
        // 广度优先：先看到窗口上的主要容器，再逐层深入；达到任一上限即停止并如实标注。
        var queue: [(AXUIElement, [Int], String?)] = []
        for (index, child) in axChildren(window.element).enumerated() { queue.append((child, [index], "window")) }
        var cursor = 0
        while cursor < queue.count {
            let (element, path, parent) = queue[cursor]
            cursor += 1
            if state.isFull {
                if state.truncated == nil { state.truncated = "node_limit" }
                break
            }
            if path.count > limits.maxDepth {
                if state.truncated == nil { state.truncated = "depth_limit" }
                continue
            }
            let children = path.count < limits.maxDepth && queue.count < limits.maxNodes * 8 ? axChildren(element) : nil
            let role = state.emit(element, path: path, parentRole: parent, childCount: children?.count)
            if state.truncated == "byte_limit" { break }
            for (index, child) in (children ?? []).enumerated() { queue.append((child, path + [index], role)) }
        }
    }

    return [
        "capturedAt": nowISO(), "dataVersion": NSNull(), "window": windowIdentity(window, appId: appId),
        "completeness": state.truncated == nil ? "complete" : "partial", "truncatedReason": null(state.truncated),
        "redactions": Array(state.redactions).sorted(), "elements": state.elements,
    ]
}

// ---------- 状态断言 ----------

/// 按选择器在窗口内找到第一个满足角色、名称与值条件的控件；值始终参与匹配，但不写入结果以外的任何地方。
private func search(_ root: AXUIElement, _ selector: [String: Any]) -> (element: AXUIElement, path: [Int], parentRole: String?)? {
    let wantedRole = selector["role"] as? String
    let wantedName = selector["name"] as? String
    let contains = selector["nameContains"] as? String
    let wantedValue = selector["value"] as? String
    var queue: [(AXUIElement, [Int], String?)] = []
    for (index, child) in axChildren(root).enumerated() { queue.append((child, [index], "window")) }
    var cursor = 0
    while cursor < queue.count && cursor < 2000 {
        let (element, path, parent) = queue[cursor]
        cursor += 1
        if path.count > 20 { continue }
        let role = mappedRole(element, parentRole: parent)
        let isSecure = role == "secure_text_field" || isSecureElement(element)
        // 禁止通过 desktop_wait 选择器探测安全输入框的值，源头跳过读取与匹配。
        if wantedValue != nil && isSecure {
            for (index, child) in axChildren(element).enumerated() { queue.append((child, path + [index], role)) }
            continue
        }
        let name = axString(element, kAXTitleAttribute) ?? axString(element, kAXDescriptionAttribute)
        let value: String? = isSecure ? nil : axString(element, kAXValueAttribute)
        let matches = (wantedRole == nil || wantedRole == role) && (wantedName == nil || wantedName == name) &&
            (contains == nil || (name ?? "").contains(contains!)) && (wantedValue == nil || wantedValue == value)
        if matches { return (element, path, parent) }
        for (index, child) in axChildren(element).enumerated() { queue.append((child, path + [index], role)) }
    }
    return nil
}

private func conditionHolds(_ wire: [String: Any], _ condition: [String: Any]) -> Bool {
    if let text = condition["textContains"] as? String {
        let haystack = ((wire["name"] as? String) ?? "") + ((wire["value"] as? String) ?? "")
        if !haystack.contains(text) { return false }
    }
    if let expected = condition["valueEquals"] as? String, (wire["value"] as? String) != expected { return false }
    if let expected = condition["enabled"] as? Bool, (wire["enabled"] as? Bool) != expected { return false }
    if let expected = condition["checked"] as? Bool, ((wire["checked"] as? String) == "checked") != expected { return false }
    return true
}

func waitForCondition(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    let condition = try paramObject(params["condition"], "condition")
    let timeoutMs = paramInt(params["timeoutMs"], 3000)
    let path = paramPath(condition["path"])
    let selector = condition["selector"] as? [String: Any]
    let gone = condition["gone"] as? Bool ?? false
    let started = Date()

    func elapsed() -> Int { Int(Date().timeIntervalSince(started) * 1000) }

    repeat {
        var found: (element: AXUIElement, path: [Int], parentRole: String?)?
        if let path = path {
            if let element = navigate(window.element, path) { found = (element, path, parentRoleOf(window.element, path)) }
        } else if let selector = selector {
            found = search(window.element, selector)
        }
        if gone {
            if found == nil { return ["matched": true, "elapsedMs": elapsed()] }
        } else if let target = found {
            var redactions = Set<String>()
            let wire = wireElement(target.element, path: target.path, parentRole: target.parentRole, includeValues: true,
                                   maxChars: 4096, windowFrame: window.frame, redactions: &redactions)
            if conditionHolds(wire, condition) { return ["matched": true, "elapsedMs": elapsed(), "element": wire] }
        }
        if elapsed() >= timeoutMs { break }
        Thread.sleep(forTimeInterval: 0.08)
    } while true
    // 超时不等于断言成立：由宿主让旧观察失效并要求重新观察。
    return ["matched": false, "elapsedMs": elapsed()]
}
