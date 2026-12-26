// 共享常量与底层工具：协议错误码、AX 访问封装、角色映射、权限状态与参数解析。
import AppKit
import ApplicationServices
import Darwin
import Foundation
import ScreenCaptureKit

let helperVersion = "0.1.0"
let protocolVersion = 1

/// 宿主据此区分「未发出」与「结果未知」的协议错误码，与 protocol.ts 的 DESKTOP_RPC_ERROR 一致。
enum Rpc {
    static let invalidRequest = -32602
    static let methodNotFound = -32601
    static let notDispatched = 4001
    static let unknownOutcome = 4002
    static let permissionMissing = 4003
    static let unsupported = 4004
    static let internalError = 5001
}

struct RpcError: Error {
    let code: Int
    let message: String
    init(_ code: Int, _ message: String) {
        self.code = code
        self.message = message
    }
}

// ---------- 输出 ----------

/// 串行化 stdout 写入，防止异步 InputGuard 事件与主线程大 JSON 响应交错破坏帧结构。
private let stdoutLock = NSLock()

/// 一条协议消息只占一行写入 stdout；标准输出不写任何诊断信息。
func send(_ object: [String: Any]) -> Void {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else { return }
    let line = Data((text + "\n").utf8)
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    FileHandle.standardOutput.write(line)
    fflush(stdout)
}

func emitEvent(_ params: [String: Any]) -> Void {
    send(["jsonrpc": "2.0", "method": "event", "params": params])
}

private let isoFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
}()

func nowISO() -> String { isoFormatter.string(from: Date()) }

// ---------- 参数 ----------

func paramObject(_ value: Any?, _ name: String) throws -> [String: Any] {
    guard let object = value as? [String: Any] else { throw RpcError(Rpc.invalidRequest, "missing_" + name) }
    return object
}

func paramInt(_ value: Any?, _ fallback: Int) -> Int {
    (value as? NSNumber)?.intValue ?? fallback
}

func paramDouble(_ value: Any?, _ fallback: Double) -> Double {
    (value as? NSNumber)?.doubleValue ?? fallback
}

func paramPath(_ value: Any?) -> [Int]? {
    guard let raw = value as? [Any] else { return nil }
    var path: [Int] = []
    for item in raw.prefix(32) {
        guard let index = (item as? NSNumber)?.intValue, index >= 0, index <= 4096 else { return nil }
        path.append(index)
    }
    return path.isEmpty ? nil : path
}

/// 按字符数截断，不截断半个字素簇；返回是否发生了截断。
func clip(_ text: String?, _ maxChars: Int) -> (value: String?, truncated: Bool) {
    guard let text = text, !text.isEmpty else { return (nil, false) }
    let characters = Array(text)
    if characters.count <= maxChars { return (text, false) }
    return (String(characters.prefix(maxChars)), true)
}

// ---------- 系统权限 ----------

/// 如实报告当前进程的系统权限；不代表已经获得任何授权，宿主据此提示用户。
func readPermissions() -> [String: Any] {
    [
        "accessibility": AXIsProcessTrusted(),
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "inputObservation": CGPreflightListenEventAccess(),
    ]
}

// ---------- AX 封装 ----------

/// 目标应用无响应时，单个 AX 调用最多等待这么久，之后按失败处理，不让 helper 挂起。
private let axMessagingTimeout: Float = 2

func timed(_ element: AXUIElement) -> AXUIElement {
    AXUIElementSetMessagingTimeout(element, axMessagingTimeout)
    return element
}

/** 父控件：只有值确实是 AX 元素时才返回。 */
func axParent(_ element: AXUIElement) -> AXUIElement? {
    guard let raw = axAttribute(element, kAXParentAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(raw, to: AXUIElement.self)
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    guard let value = axAttribute(element, kAXChildrenAttribute), let children = value as? [AXUIElement] else { return [] }
    return children
}

func axAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(timed(element), name as CFString, &value) == .success else { return nil }
    return value
}

/// 严格读取 AX 属性：返回底层 AXError 与值，供隐私扫描区分「确实没有该属性/子控件」与「读取失败」。
func axCopyAttributeStrict(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(timed(element), name as CFString, &value)
    return (error, value)
}

/// 只有明确不支持或确实无值才算良性缺失；超时、权限禁用、失效元素等一律视为读取失败。
func isBenignMissingAttribute(_ error: AXError) -> Bool {
    error == .attributeUnsupported || error == .noValue
}

func axString(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = axAttribute(element, name) else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func axBool(_ element: AXUIElement, _ name: String) -> Bool? {
    (axAttribute(element, name) as? NSNumber)?.boolValue
}

func axNumber(_ element: AXUIElement, _ name: String) -> NSNumber? {
    axAttribute(element, name) as? NSNumber
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let positionRef = axAttribute(element, kAXPositionAttribute), let sizeRef = axAttribute(element, kAXSizeAttribute),
          CFGetTypeID(positionRef) == AXValueGetTypeID(), CFGetTypeID(sizeRef) == AXValueGetTypeID() else { return nil }
    var position = CGPoint.zero
    var frameSize = CGSize.zero
    guard AXValueGetValue(positionRef as! AXValue, .cgPoint, &position),
          AXValueGetValue(sizeRef as! AXValue, .cgSize, &frameSize) else { return nil }
    return CGRect(origin: position, size: frameSize)
}

func axIsSettable(_ element: AXUIElement, _ name: String) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(timed(element), name as CFString, &settable) == .success && settable.boolValue
}

/** 控件支持的动作名（如 AXPress、AXScrollToVisible）。 */
func axActionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(timed(element), &names) == .success else { return [] }
    return names as? [String] ?? []
}

/// 沿子索引路径定位控件；窗口本身不是路径的一部分，第一层子控件的路径是 [i]。
func navigate(_ root: AXUIElement, _ path: [Int]) -> AXUIElement? {
    var current = root
    for index in path {
        let children = axChildren(current)
        guard index >= 0, index < children.count else { return nil }
        current = children[index]
    }
    return current
}

// ---------- 进程 ----------

/// 进程启动时间（秒）。同一 pid 被新进程复用时，启动时间不同，旧窗口身份随之失效。
func processStartTime(_ pid: pid_t) -> Int64? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return Int64(info.pbi_start_tvsec)
}

func runningApp(_ pid: pid_t) -> NSRunningApplication? {
    NSRunningApplication(processIdentifier: pid)
}

// ---------- 角色映射 ----------

/// 敏感输入框识别：macOS AppKit NSSecureTextField 的 role 常为 AXTextField，真正的安全标志在 subrole。
func isSecureRole(role: String?, subrole: String?) -> Bool {
    role == "AXSecureTextField" || subrole == "AXSecureTextField" || subrole == "AXSecureTextFieldSubrole"
}

func isSecureElement(_ element: AXUIElement) -> Bool {
    isSecureRole(role: axString(element, kAXRoleAttribute), subrole: axString(element, kAXSubroleAttribute))
}

/// 把 macOS AX 角色映射到跨平台统一角色；父级角色用于区分标签页、树形条目等依赖上下文的角色。
func mapRole(role: String?, subrole: String?, parentRole: String?) -> String {
    guard let role = role else { return "unknown" }
    if isSecureRole(role: role, subrole: subrole) { return "secure_text_field" }
    switch role {
    case "AXButton": return "button"
    case "AXCheckBox": return "checkbox"
    case "AXRadioButton": return parentRole == "tab_group" ? "tab" : "radio"
    case "AXSwitch": return "switch"
    case "AXTabGroup": return "tab_group"
    case "AXPopUpButton": return "popup_button"
    case "AXComboBox": return "combobox"
    case "AXMenuItem", "AXMenuBarItem": return "menu_item"
    case "AXMenuBar": return "menu_bar"
    case "AXLink": return "link"
    case "AXStaticText": return "static_text"
    case "AXTextField": return subrole == "AXSearchFieldSubrole" ? "search_field" : "text_field"
    case "AXSecureTextField": return "secure_text_field"
    case "AXTextArea": return "textarea"
    case "AXTable": return "table"
    case "AXRow": return (parentRole == "tree" || parentRole == "tree_item") ? "tree_item" : "row"
    case "AXCell": return "cell"
    case "AXColumn": return "column_header"
    case "AXList": return "list"
    case "AXOutline": return "tree"
    case "AXImage": return "image"
    case "AXGroup": return "group"
    case "AXWindow": return subrole == "AXDialogSubrole" || subrole == "AXAlertDialogSubrole" ? "dialog" : "window"
    case "AXToolbar": return "toolbar"
    case "AXSlider": return "slider"
    case "AXIncrementor": return "stepper"
    case "AXProgressIndicator", "AXBusyIndicator": return "progress_bar"
    case "AXScrollArea": return "scroll_area"
    case "AXScrollBar": return "scroll_bar"
    case "AXSplitGroup", "AXSplitter": return "splitter"
    case "AXDisclosingTriangle": return "disclosure"
    case "AXDateField", "AXDateValue": return "date_field"
    case "AXSheet": return "sheet"
    case "AXPopover": return "popover"
    case "AXWebArea": return "web_area"
    case "AXLayoutArea", "AXLayoutList", "AXLayoutTable": return "layout_area"
    default: return "generic"
    }
}

/// 输入类字段：默认不回传值，宿主显式要求时才读取。
let fieldValueRoles: Set<String> = ["text_field", "textarea", "search_field", "combobox", "date_field", "spinner"]
/// 可通过 AXPress 执行点击的角色。
let clickableRoles: Set<String> = [
    "button", "checkbox", "radio", "switch", "popup_button", "menu_item", "link", "disclosure", "tab",
    "toolbar_item_toggle", "stepper",
]
/// 可以滚动的内容容器。
let scrollableRoles: Set<String> = ["scroll_area", "list", "table", "tree", "textarea", "row", "tree_item"]

/// 控件声明的可执行动作：只来自应用真实支持的动作与角色，安全输入框不声明任何动作。
func elementActions(_ element: AXUIElement, role: String, actionNames: [String]) -> [String] {
    if role == "secure_text_field" { return [] }
    var actions: [String] = []
    if actionNames.contains(kAXPressAction) && clickableRoles.contains(role) { actions.append("click") }
    if role == "checkbox" || role == "switch" { actions.append("toggle") }
    if ["text_field", "textarea", "search_field"].contains(role) && axIsSettable(element, kAXValueAttribute) {
        actions.append("set_value")
    }
    if role == "combobox" {
        actions.append("select")
        if axIsSettable(element, kAXValueAttribute) { actions.append("set_value") }
    }
    if role == "popup_button" { actions.append("select") }
    if scrollableRoles.contains(role) { actions.append("scroll") }
    if axIsSettable(element, kAXFocusedAttribute) { actions.append("focus") }
    return Array(NSOrderedSet(array: actions)) as? [String] ?? actions
}
