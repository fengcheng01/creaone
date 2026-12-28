// 后台语义动作与受控滚动：只调用应用自己暴露的无障碍动作，不注入键鼠、不切换前台应用。
import AppKit
import ApplicationServices
import Foundation

private func notDispatched(_ reason: String?) -> [String: Any] {
    ["state": "not_dispatched", "reason": reason.map { $0 } ?? NSNull()]
}

/** 「滚动到可见」动作：ApplicationServices 没有导出常量名，动作名由辅助功能协议固定。 */
let axScrollToVisibleAction = "AXScrollToVisible"

/// AX 调用失败翻译成协议错误码；无法确认目标应用是否已经处理时按「结果未知」处理。
func rpcError(_ error: AXError, _ message: String) -> RpcError {
    switch error {
    case .apiDisabled: return RpcError(Rpc.permissionMissing, "accessibility_missing")
    case .invalidUIElement: return RpcError(Rpc.notDispatched, "target_changed")
    case .actionUnsupported, .attributeUnsupported, .notImplemented: return RpcError(Rpc.unsupported, message)
    case .cannotComplete: return RpcError(Rpc.unknownOutcome, "cannot_complete")
    default: return RpcError(Rpc.notDispatched, message)
    }
}

private func nameOf(_ element: AXUIElement) -> String? {
    let title = axString(element, kAXTitleAttribute)
    if let title = title, !title.isEmpty { return title }
    let description = axString(element, kAXDescriptionAttribute)
    if let description = description, !description.isEmpty { return description }
    return nil
}

/// 回执里的控件状态不带字段值，只用于核对动作是否生效；作用于窗口本身时没有控件可回报。
private func afterState(_ element: AXUIElement, path: [Int], parent: String?, window: WindowRef) -> [String: Any] {
    var result: [String: Any] = ["state": "dispatched"]
    guard !path.isEmpty else { return result }
    var redactions = Set<String>()
    result["after"] = wireElement(element, path: path, parentRole: parent, includeValues: false, maxChars: 256,
                                  windowFrame: window.frame, redactions: &redactions)
    return result
}

private func withState(_ state: String, _ result: [String: Any]) -> [String: Any] {
    var updated = result
    updated["state"] = state
    return updated
}

/// 开关类控件用数值表示选中状态，可以在动作前后读取并核对。
private func toggleValue(_ element: AXUIElement) -> Int? { axNumber(element, kAXValueAttribute)?.intValue }

func actOnWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    let action = try paramObject(params["action"], "action")
    let kind = action["kind"] as? String ?? ""
    let mode = params["mode"] as? String ?? "background"

    var target = window.element
    var path: [Int] = []
    var role = "window"
    var parent: String? = nil
    if let reference = params["element"] as? [String: Any] {
        guard let elementPath = paramPath(reference["path"]) else { throw RpcError(Rpc.invalidRequest, "invalid_element") }
        path = elementPath
        guard let element = navigate(window.element, path) else { return notDispatched("stale_observation") }
        parent = parentRoleOf(window.element, path)
        role = mappedRole(element, parentRole: parent)
        // 窗口已通过 resolveWindow 校验，仅控件角色或名称因页面重绘偏移：返回 stale_observation 供宿主复用绑定重观察。
        if let expected = reference["role"] as? String, expected != role { return notDispatched("stale_observation") }
        if let expected = reference["name"] as? String, nameOf(element) != expected { return notDispatched("stale_observation") }
        target = element
    }
    if role == "secure_text_field" { return notDispatched("sensitive_target") }
    // 仅评估模式不执行；真实键鼠动作只在 drive 模式下路由至 Drive.swift。
    if mode == "dry-run" { return notDispatched(nil) }
    if mode == "drive" && (kind == "press" || kind == "click_point") {
        return try executeDriveAction(window: window, action: action)
    }
    if kind == "press" || kind == "click_point" { return notDispatched("unsupported_action") }
    if kind != "focus" && !(axBool(target, kAXEnabledAttribute) ?? true) { return notDispatched("not_enabled") }
    // 延迟到动作执行完成后再读取状态，避免回执中的 after 始终是动作前的旧快照。
    let makeAfter: () -> [String: Any] = { afterState(target, path: path, parent: parent, window: window) }

    switch kind {
    case "click", "toggle":
        let before = toggleValue(target)
        let result = AXUIElementPerformAction(timed(target), kAXPressAction as CFString)
        if result != .success { throw rpcError(result, "press_failed") }
        // 开关类控件可以用前后状态核对；普通按钮的效果无法从控件本身确认，只能交给重新观察。
        return withState(before != nil && toggleValue(target) != before ? "verified" : "dispatched", makeAfter())

    case "set_value":
        guard let value = action["value"] as? String else { throw RpcError(Rpc.invalidRequest, "missing_value") }
        if isSecureElement(target) { return notDispatched("sensitive_target") }
        let result = AXUIElementSetAttributeValue(timed(target), kAXValueAttribute as CFString, value as CFTypeRef)
        if result != .success { throw rpcError(result, "set_value_failed") }
        let verified = axString(target, kAXValueAttribute) == value
        if (action["submit"] as? Bool) == true {
            _ = AXUIElementSetAttributeValue(timed(target), kAXFocusedAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(timed(target), kAXConfirmAction as CFString)
        }
        return withState(verified ? "verified" : "dispatched", makeAfter())

    case "select":
        guard let option = action["option"] as? String, !option.isEmpty else { throw RpcError(Rpc.invalidRequest, "missing_option") }
        // 弹出按钮：在菜单项里按标题找到目标后执行；组合框或菜单尚未展开时直接写入值，并读回核对。
        var items: [AXUIElement] = []
        for child in axChildren(target) {
            let childRole = axString(child, kAXRoleAttribute)
            if childRole == "AXMenu" { items.append(contentsOf: axChildren(child)) }
            else if childRole == "AXMenuItem" { items.append(child) }
        }
        if let item = items.first(where: { axString($0, kAXTitleAttribute) == option }) {
            let result = AXUIElementPerformAction(timed(item), kAXPressAction as CFString)
            if result != .success { throw rpcError(result, "select_failed") }
            return makeAfter()
        }
        let result = AXUIElementSetAttributeValue(timed(target), kAXValueAttribute as CFString, option as CFTypeRef)
        if result != .success { throw rpcError(result, "select_failed") }
        return withState(axString(target, kAXValueAttribute) == option ? "verified" : "dispatched", makeAfter())

    case "focus":
        let result = AXUIElementSetAttributeValue(timed(target), kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if result != .success { throw rpcError(result, "focus_failed") }
        return withState(axBool(target, kAXFocusedAttribute) == true ? "verified" : "dispatched", makeAfter())

    case "scroll":
        // 把目标控件滚动到可见范围；不改变它的内容，也不触发点击。
        let result = AXUIElementPerformAction(timed(target), axScrollToVisibleAction as CFString)
        if result != .success { throw rpcError(result, "scroll_failed") }
        return makeAfter()

    default:
        return notDispatched("unsupported_action")
    }
}

// ---------- 受控滚动 ----------

/// 从指定控件沿父级向上找最近的滚动区域。
private func nearestScrollArea(_ element: AXUIElement) -> AXUIElement? {
    var current: AXUIElement? = element
    for _ in 0..<32 {
        guard let node = current else { return nil }
        if axString(node, kAXRoleAttribute) == "AXScrollArea" { return node }
        current = axParent(node)
    }
    return nil
}

/// 滚动区域里可以逐条滚动的条目：列表、表格、大纲的行或单元格。网页等自绘内容没有可靠的条目结构。
private func scrollItems(_ area: AXUIElement) -> [AXUIElement] {
    guard let content = axChildren(area).first else { return [] }
    guard ["AXList", "AXTable", "AXOutline", "AXCollectionView"].contains(axString(content, kAXRoleAttribute) ?? "") else { return [] }
    return axChildren(content).filter { ["AXRow", "AXCell"].contains(axString($0, kAXRoleAttribute) ?? "") }
}

/**
 * 翻页：把紧邻可见范围的下一行（或上一行）滚动到可见，再报告新的首行与是否到达末尾。
 * 没有可靠条目结构时不猜测滚动量，直接返回不支持，由宿主如实标注读取范围。
 */
func scrollWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    let direction = params["direction"] as? String ?? "down"
    let unsupported: [String: Any] = ["state": "not_dispatched", "reason": "unsupported_action", "pageKey": NSNull(), "endReached": NSNull()]
    guard ["down", "up", "left", "right"].contains(direction) else { return unsupported }
    guard let container = paramPath((params["container"] as? [String: Any])?["path"]).flatMap({ navigate(window.element, $0) }),
          let area = nearestScrollArea(container), let viewport = axFrame(area), !viewport.isEmpty else { return unsupported }
    let items = scrollItems(area)
    guard !items.isEmpty else { return unsupported }
    let frames = items.map { axFrame($0) }
    // 以条目中心点是否落在可见范围内判断可见。
    let visible = items.indices.filter { index in
        guard let frame = frames[index], !frame.isEmpty else { return false }
        return viewport.contains(CGPoint(x: frame.midX, y: frame.midY))
    }
    guard !visible.isEmpty else { return unsupported }
    let horizontal = direction == "left" || direction == "right"
    let forward = direction == "down" || direction == "right"
    // 可见范围沿滚动方向的边缘：向后翻时取最靠后的可见条目，向前翻时取最靠前的。
    let byEdge: (Int, Int) -> Bool = { lhs, rhs in
        let a = frames[lhs] ?? .zero, b = frames[rhs] ?? .zero
        return horizontal ? a.minX < b.minX : a.minY < b.minY
    }
    let edge = (forward ? visible.max(by: byEdge) : visible.min(by: byEdge)) ?? visible[0]
    let edgeFrame = frames[edge] ?? .zero
    let next: Int? = items.indices.first { index in
        guard let frame = frames[index], !frame.isEmpty else { return false }
        if forward { return horizontal ? frame.minX >= edgeFrame.maxX - 1 : frame.minY >= edgeFrame.maxY - 1 }
        return horizontal ? frame.maxX <= edgeFrame.minX + 1 : frame.maxY <= edgeFrame.minY + 1
    }
    // 可见范围之后已经没有可访问的条目：翻不动了，如实报告末尾。虚拟化列表可能还有未实体化的行，
    // 而这里给不出总量，宿主仍只会返回 unknown，不会说成全量。
    if next == nil { return ["state": "dispatched", "reason": NSNull(), "pageKey": "item:\(edge)", "endReached": true] }
    let result = AXUIElementPerformAction(timed(items[next!]), axScrollToVisibleAction as CFString)
    if result != .success { throw rpcError(result, "scroll_failed") }
    // 滚动之后可能实体化出新的条目，是否到末尾要等下一次翻页翻不动时才能确认。
    return ["state": "dispatched", "reason": NSNull(), "pageKey": "item:\(next!)", "endReached": NSNull()]
}
