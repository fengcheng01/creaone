// 结构化直读：读取应用公开的表格、列表、树与文本内容，保留原始显示值，不做 OCR、不猜测缺失部分。
import AppKit
import ApplicationServices
import Foundation

/** 单个单元格或条目的字符上限，与线协议一致。 */
private let maxCellChars = 8192
/** 正文上限：超出部分按「部分」如实标注，宿主再按 maxChars 分页读取。 */
private let textLimit = 200_000

private func clipped(_ text: String) -> String { String(text.prefix(maxCellChars)) }

/// 控件自身的显示文本：值、标题、描述，不深入子控件；安全输入框永不回传。
private func ownText(_ element: AXUIElement, redactions: inout Set<String>) -> String {
    if axString(element, kAXRoleAttribute) == "AXSecureTextField" {
        redactions.insert("secure_value")
        return ""
    }
    if let value = axString(element, kAXValueAttribute), !value.isEmpty { return value }
    if let title = axString(element, kAXTitleAttribute), !title.isEmpty { return title }
    if let description = axString(element, kAXDescriptionAttribute), !description.isEmpty { return description }
    return ""
}

/// 单元格或条目的显示文本：自身文本优先，没有时按顺序合并子文本。
private func displayText(_ element: AXUIElement, redactions: inout Set<String>) -> String {
    let own = ownText(element, redactions: &redactions)
    if !own.isEmpty { return own }
    var parts: [String] = []
    for child in axChildren(element).prefix(32) {
        let text = ownText(child, redactions: &redactions)
        if !text.isEmpty, !parts.contains(text) { parts.append(text) }
    }
    return parts.joined(separator: " ")
}

/// 行标识只在应用提供开发者标识时给出；否则为空，宿主不会把显示值相同的行合并。
private func rowIdentity(_ element: AXUIElement) -> Any {
    guard let identifier = axString(element, kAXIdentifierAttribute), !identifier.isEmpty else { return NSNull() }
    return String(identifier.prefix(256))
}

/// 应用常给每一行配同一个标识（如 "row"）：重复的标识不是可靠身份，这时整页都不带行标识。
private func uniqueIdentities(_ rows: [[String: Any]]) -> [[String: Any]] {
    let ids = rows.compactMap { $0["id"] as? String }
    guard Set(ids).count != ids.count else { return rows }
    return rows.map { row in
        var copy = row
        copy["id"] = NSNull()
        return copy
    }
}

/// 页键只用来发现「翻页后内容没有变化」：由行数与首末行的显示值算出，不含任何位置信息。
private func contentKey(_ rows: [[String: Any]]) -> Any {
    let values = { (row: [String: Any]) in (row["values"] as? [String] ?? []).joined(separator: "\u{1F}") }
    guard let first = rows.first, let last = rows.last else { return NSNull() }
    return "\(rows.count):\(fnv1a(values(first))):\(fnv1a(values(last)))"
}

/// 一行或一个条目。不带绝对行号：辅助功能给不出「这是全部数据里的第几条」，页内位置不能冒充。
private func entry(_ identity: Any, _ values: [String]) -> [String: Any] {
    return ["id": identity, "index": NSNull(), "values": values]
}

/// 读取范围：辅助功能只暴露当前可访问的条目，应用没有声明总量时，总数与末尾都无法确认。
/// 这里不把可访问条目数当作总量；宿主据此返回 unknown，不会把可见部分说成全量。
/// truncated 表示还有可访问条目没放进本次结果，这时末尾明确未到达。
private func paged(rows: [[String: Any]], headers: Any, truncated: Bool, redactions: Set<String>) -> [String: Any] {
    return [
        "headers": headers, "rows": rows, "expectedTotal": NSNull(), "visibleRange": NSNull(),
        "endReached": truncated ? (false as Any) : NSNull(), "pageKey": contentKey(rows),
        "completeness": truncated ? "partial" : "unknown",
        "truncatedReason": truncated ? "node_limit" : NSNull(), "redactions": Array(redactions).sorted(),
    ]
}

// ---------- 表格、列表、树 ----------

private func readTable(_ table: AXUIElement, maxRows: Int) -> [String: Any] {
    var redactions = Set<String>()
    var headers: Any = NSNull()
    if let columns = axAttribute(table, kAXColumnsAttribute) as? [AXUIElement] {
        let names = columns.map { column in
            let header = (axAttribute(column, kAXColumnHeaderUIElementsAttribute) as? [AXUIElement])?.first
            return header.map { clipped(displayText($0, redactions: &redactions)) } ?? ""
        }
        if names.contains(where: { !$0.isEmpty }) { headers = names }
    }
    let source = (axAttribute(table, kAXRowsAttribute) as? [AXUIElement]) ??
        axChildren(table).filter { axString($0, kAXRoleAttribute) == "AXRow" }
    let rows = source.prefix(maxRows).map { item in
        entry(rowIdentity(item), axChildren(item).map { clipped(displayText($0, redactions: &redactions)) })
    }
    return paged(rows: uniqueIdentities(rows), headers: headers, truncated: source.count > maxRows, redactions: redactions)
}

private func readList(_ list: AXUIElement, maxRows: Int) -> [String: Any] {
    var redactions = Set<String>()
    let items = axChildren(list)
    let rows = items.prefix(maxRows).map { entry(rowIdentity($0), [clipped(displayText($0, redactions: &redactions))]) }
    return paged(rows: uniqueIdentities(rows), headers: NSNull(), truncated: items.count > maxRows, redactions: redactions)
}

private func readTree(_ outline: AXUIElement, maxRows: Int) -> [String: Any] {
    var redactions = Set<String>()
    var rows: [[String: Any]] = []
    // 树形条目带层级路径；折叠的分组按应用实际暴露的层级展开。
    func walk(_ element: AXUIElement, _ prefix: String, _ depth: Int) -> Void {
        guard depth <= 64 else { return }
        for child in axChildren(element) {
            if rows.count >= maxRows { return }
            let text = clipped(ownText(child, redactions: &redactions))
            let path = prefix.isEmpty ? text : prefix + "/" + text
            rows.append(entry(NSNull(), [path]))
            walk(child, path, depth + 1)
        }
    }
    walk(outline, "", 0)
    // 折叠的分组不会出现在大纲里：总数与末尾都无法从大纲本身确认。
    return paged(rows: rows, headers: NSNull(), truncated: rows.count >= maxRows, redactions: redactions)
}

// ---------- 文本 ----------

private func readText(_ root: AXUIElement) -> [String: Any] {
    var redactions = Set<String>()
    var text = ""
    // 控件自身的值就是它的完整内容；按子文本收集时，屏幕外的内容未必已经暴露，总量无法确认。
    var collected = false
    if axString(root, kAXRoleAttribute) == "AXSecureTextField" {
        redactions.insert("secure_value")
    } else if let value = axString(root, kAXValueAttribute), !value.isEmpty {
        text = value
    } else {
        collected = true
        // 没有直接正文时，按显示顺序收集子文本。
        var parts: [String] = []
        var queue = axChildren(root)
        var cursor = 0
        while cursor < queue.count && cursor < 5000 && parts.joined().count < textLimit {
            let element = queue[cursor]
            cursor += 1
            let role = axString(element, kAXRoleAttribute)
            if role == "AXSecureTextField" { redactions.insert("secure_value"); continue }
            if ["AXStaticText", "AXTextArea", "AXTextField"].contains(role ?? ""),
               let value = axString(element, kAXValueAttribute), !value.isEmpty {
                parts.append(value)
            }
            queue.append(contentsOf: axChildren(element))
        }
        text = parts.joined(separator: "\n")
    }
    let total = text.count
    let partial = total > textLimit
    var textTotal: Any = total
    if collected { textTotal = NSNull() }
    return [
        "headers": NSNull(), "rows": [] as [[String: Any]], "visibleRange": NSNull(), "expectedTotal": NSNull(),
        "endReached": NSNull(), "pageKey": NSNull(), "text": String(text.prefix(textLimit)), "textTotalChars": textTotal,
        "completeness": partial ? "partial" : (collected ? "unknown" : "complete"),
        "truncatedReason": partial ? "byte_limit" : NSNull(),
        "redactions": Array(redactions).sorted(),
    ]
}

// ---------- 容器定位 ----------

private func containerRoles(_ mode: String) -> [String] {
    switch mode {
    case "table": return ["AXTable"]
    case "list": return ["AXList"]
    case "tree": return ["AXOutline"]
    default: return ["AXTextArea"]
    }
}

/** 在指定范围内按广度优先找到第一个符合读取模式的结构；范围之外的控件不读取。 */
private func findContainer(_ root: AXUIElement, _ mode: String) -> AXUIElement? {
    let wanted = containerRoles(mode)
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var cursor = 0
    while cursor < queue.count && cursor < 2000 {
        let (element, depth) = queue[cursor]
        cursor += 1
        guard depth <= 16 else { continue }
        let role = axString(element, kAXRoleAttribute) ?? ""
        if wanted.contains(role) { return element }
        for child in axChildren(element) { queue.append((child, depth + 1)) }
    }
    // 网页或滚动区域没有独立的正文控件时，直接从区域本身收集文本。
    if mode == "text", ["AXScrollArea", "AXWebArea"].contains(axString(root, kAXRoleAttribute) ?? "") { return root }
    return nil
}

func readWindow(_ params: [String: Any]) throws -> [String: Any] {
    let identity = try paramObject(params["window"], "window")
    let window = try resolveWindow(identity)
    guard AXIsProcessTrusted() else { throw RpcError(Rpc.permissionMissing, "accessibility_missing") }
    let mode = params["mode"] as? String ?? "table"
    guard ["table", "list", "tree", "text"].contains(mode) else { throw RpcError(Rpc.invalidRequest, "invalid_mode") }
    let maxRows = paramInt((params["limits"] as? [String: Any])?["maxRows"], 2000)
    let requested = paramPath((params["container"] as? [String: Any])?["path"])
    let scope = requested.flatMap { navigate(window.element, $0) }
    // 指定的控件此刻不存在：旧观察已失效，不读取任何内容。
    if requested != nil && scope == nil { throw RpcError(Rpc.notDispatched, "target_changed") }
    // 指定的控件自己就是目标结构时直接读取，否则只在它的范围内查找。
    let role = axString(scope ?? window.element, kAXRoleAttribute) ?? ""
    let container = containerRoles(mode).contains(role) ? scope ?? window.element : findContainer(scope ?? window.element, mode)
    guard let container = container else { throw RpcError(Rpc.unsupported, "no_pattern") }
    var result: [String: Any]
    switch mode {
    case "table": result = readTable(container, maxRows: maxRows)
    case "list": result = readList(container, maxRows: maxRows)
    case "tree": result = readTree(container, maxRows: maxRows)
    default: result = readText(container)
    }
    result["capturedAt"] = nowISO()
    result["dataVersion"] = NSNull()
    return result
}
