// 结构化直读：读取应用公开的表格、列表、树与文本内容，保留原始显示值，不做 OCR、不猜测缺失部分。
import AppKit
import ApplicationServices
import Foundation

/** 单个单元格或条目的字符上限，与线协议一致。 */
private let maxCellChars = 8192
/** 正文 UTF-8 字节上限：超出部分按「部分」如实标注，避免中文多字节突破宿主 256KiB 预算。 */
private let textLimitBytes = 256 * 1024

private func clipped(_ text: String) -> String { String(text.prefix(maxCellChars)) }

/** 按完整字符边界截断字符串，保证 UTF-8 字节数不超过 limitBytes。 */
private func clipUtf8(_ text: String, maxBytes: Int) -> (value: String, truncated: Bool) {
    if text.utf8.count <= maxBytes { return (text, false) }
    var used = 0
    var end = text.startIndex
    for index in text.indices {
        let size = text[index].utf8.count
        if used + size > maxBytes { break }
        used += size
        end = text.index(after: index)
    }
    return (String(text[..<end]), true)
}

/// 控件自身的显示文本：值、标题、描述，不深入子控件；安全输入框永不回传。
private func ownText(_ element: AXUIElement, redactions: inout Set<String>) -> String {
    if isSecureElement(element) {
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

/// 页键只用来发现「翻页后内容没有变化」：对整页全部行与全部单元格做 64 位流式 FNV-1a 散列，
/// 避免仅取首末行导致中间行不同的页面碰撞出相同页键。
private func contentKey(_ rows: [[String: Any]]) -> Any {
    guard !rows.isEmpty else { return NSNull() }
    var hash: UInt64 = 14_695_981_039_346_656_037
    let prime: UInt64 = 1_099_511_628_211
    func feed(_ byte: UInt8) {
        hash ^= UInt64(byte)
        hash = hash &* prime
    }
    for row in rows {
        let cells = row["values"] as? [String] ?? []
        for cell in cells {
            for byte in cell.utf8 { feed(byte) }
            feed(0x1F)
        }
        feed(0x1E)
    }
    return "\(rows.count):\(String(hash, radix: 16))"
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

/// 提取表格表头：兼容 NSTableView 的 AXHeader、子层表头组及 AXColumn 标题/表头元素。
private func extractTableHeaders(_ table: AXUIElement, redactions: inout Set<String>) -> Any {
    if let headerRef = axAttribute(table, kAXHeaderAttribute), CFGetTypeID(headerRef) == AXUIElementGetTypeID() {
        let headerEl = unsafeBitCast(headerRef, to: AXUIElement.self)
        let names = axChildren(headerEl).map { clipped(displayText($0, redactions: &redactions)) }
        if names.contains(where: { !$0.isEmpty }) { return names }
    }
    for child in axChildren(table) {
        if axString(child, kAXRoleAttribute) == "AXGroup" {
            let grandChildren = axChildren(child)
            if !grandChildren.isEmpty && grandChildren.allSatisfy({ axString($0, kAXRoleAttribute) == "AXButton" }) {
                let names = grandChildren.map { clipped(displayText($0, redactions: &redactions)) }
                if names.contains(where: { !$0.isEmpty }) { return names }
            }
        }
    }
    if let columns = axAttribute(table, kAXColumnsAttribute) as? [AXUIElement] {
        let names = columns.map { column -> String in
            if let colHeaderRef = axAttribute(column, kAXHeaderAttribute), CFGetTypeID(colHeaderRef) == AXUIElementGetTypeID() {
                let colHeader = unsafeBitCast(colHeaderRef, to: AXUIElement.self)
                let text = clipped(displayText(colHeader, redactions: &redactions))
                if !text.isEmpty { return text }
            }
            if let header = (axAttribute(column, kAXColumnHeaderUIElementsAttribute) as? [AXUIElement])?.first {
                let text = clipped(displayText(header, redactions: &redactions))
                if !text.isEmpty { return text }
            }
            if let title = axString(column, kAXTitleAttribute), !title.isEmpty { return clipped(title) }
            if let desc = axString(column, kAXDescriptionAttribute), !desc.isEmpty { return clipped(desc) }
            return ""
        }
        if names.contains(where: { !$0.isEmpty }) { return names }
    }
    return NSNull()
}

private func readTable(_ table: AXUIElement, maxRows: Int) -> [String: Any] {
    var redactions = Set<String>()
    let headers = extractTableHeaders(table, redactions: &redactions)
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
    var byteLoopTruncated = false
    var nodeLoopTruncated = false
    if isSecureElement(root) {
        redactions.insert("secure_value")
    } else if let value = axString(root, kAXValueAttribute), !value.isEmpty {
        text = value
    } else {
        collected = true
        // 没有直接正文时，按显示顺序收集子文本。
        var parts: [String] = []
        var usedBytes = 0
        var queue = axChildren(root)
        var cursor = 0
        while cursor < queue.count && cursor < 5000 && usedBytes < textLimitBytes {
            let element = queue[cursor]
            cursor += 1
            if isSecureElement(element) { redactions.insert("secure_value"); continue }
            let role = axString(element, kAXRoleAttribute)
            if ["AXStaticText", "AXTextArea", "AXTextField"].contains(role ?? ""),
               let value = axString(element, kAXValueAttribute), !value.isEmpty {
                parts.append(value)
                usedBytes += value.utf8.count + 1
            }
            queue.append(contentsOf: axChildren(element))
        }
        byteLoopTruncated = usedBytes >= textLimitBytes && cursor < queue.count
        nodeLoopTruncated = !byteLoopTruncated && cursor < queue.count
        text = parts.joined(separator: "\n")
    }
    let total = text.count
    let clippedResult = clipUtf8(text, maxBytes: textLimitBytes)
    let byteTruncated = clippedResult.truncated || byteLoopTruncated
    let partial = byteTruncated || nodeLoopTruncated
    let truncatedReason: Any = byteTruncated ? "byte_limit" : (nodeLoopTruncated ? ("node_limit" as Any) : (NSNull() as Any))
    var textTotal: Any = total
    if collected { textTotal = NSNull() }
    return [
        "headers": NSNull(), "rows": [] as [[String: Any]], "visibleRange": NSNull(), "expectedTotal": NSNull(),
        "endReached": NSNull(), "pageKey": NSNull(), "text": clippedResult.value, "textTotalChars": textTotal,
        "completeness": partial ? "partial" : (collected ? "unknown" : "complete"),
        "truncatedReason": truncatedReason,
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
