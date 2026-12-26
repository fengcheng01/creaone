// 电脑操作实机验收用的最小测试应用：窗口内容固定、不含任何用户数据。
// 用法：scripts/verify-computer-use-macos.mjs 把它编译成 DesktopTest.app 并在后台启动，验收结束后关闭。
import AppKit

final class TestWindowController: NSObject, NSApplicationDelegate, NSTableViewDataSource, NSTableViewDelegate {
    private var window: NSWindow!
    private var titleField: NSTextField!
    private var autoSave: NSButton!
    private var statusLabel: NSTextField!
    private var pageLabel: NSTextField!
    private var pageIndex = 0
    private var saves = 0
    private let rows: [[String]] = [["007", "12.50", ""], ["008", "3.10", "重复"], ["009", "3.10", "重复"]]

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(
            contentRect: NSRect(x: 160, y: 160, width: 560, height: 460),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false
        )
        window.title = "测试文稿 - DesktopTest"
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 560, height: 460))

        titleField = NSTextField(frame: NSRect(x: 20, y: 412, width: 300, height: 24))
        titleField.stringValue = "季度报表"
        titleField.setAccessibilityLabel("标题")
        content.addSubview(titleField)

        autoSave = NSButton(checkboxWithTitle: "自动保存", target: nil, action: nil)
        autoSave.frame = NSRect(x: 340, y: 412, width: 160, height: 24)
        content.addSubview(autoSave)

        let save = NSButton(title: "保存", target: self, action: #selector(saveClicked))
        save.frame = NSRect(x: 20, y: 372, width: 100, height: 30)
        content.addSubview(save)

        statusLabel = NSTextField(labelWithString: "尚未保存")
        statusLabel.frame = NSRect(x: 140, y: 378, width: 160, height: 22)
        statusLabel.setAccessibilityLabel("状态")
        content.addSubview(statusLabel)

        let switchPage = NSButton(title: "切换页面", target: self, action: #selector(switchPageClicked))
        switchPage.frame = NSRect(x: 310, y: 372, width: 96, height: 30)
        content.addSubview(switchPage)

        pageLabel = NSTextField(labelWithString: "页面：表单页")
        pageLabel.frame = NSRect(x: 416, y: 378, width: 120, height: 22)
        pageLabel.setAccessibilityLabel("当前页面")
        content.addSubview(pageLabel)

        let secure = NSSecureTextField(frame: NSRect(x: 20, y: 332, width: 300, height: 24))
        secure.stringValue = "secret-value"
        secure.setAccessibilityLabel("密码")
        content.addSubview(secure)

        let table = NSTableView(frame: NSRect(x: 0, y: 0, width: 500, height: 100))
        for (index, name) in ["编号", "金额", "备注"].enumerated() {
            let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(String(index)))
            column.title = name
            column.width = 160
            table.addTableColumn(column)
        }
        table.dataSource = self
        table.delegate = self
        let tableScroll = NSScrollView(frame: NSRect(x: 20, y: 208, width: 500, height: 112))
        tableScroll.documentView = table
        tableScroll.setAccessibilityLabel("明细")
        content.addSubview(tableScroll)

        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 500, height: 150))
        text.string = "第一段正文。\n第二段正文。"
        text.isEditable = true
        let textScroll = NSScrollView(frame: NSRect(x: 20, y: 24, width: 500, height: 168))
        textScroll.documentView = text
        textScroll.setAccessibilityLabel("正文")
        content.addSubview(textScroll)

        window.contentView = content
        // 由验收脚本以后台方式启动：这里不主动激活应用，不抢占用户当前的前台窗口。
        window.orderFrontRegardless()
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let identifier = NSUserInterfaceItemIdentifier("cell")
        let cell = tableView.makeView(withIdentifier: identifier, owner: nil) as? NSTextField
            ?? {
                let field = NSTextField(labelWithString: "")
                field.identifier = identifier
                return field
            }()
        let column = tableColumn.map { Int($0.identifier.rawValue) ?? 0 } ?? 0
        cell.stringValue = rows[row][column]
        return cell
    }

    /// 「保存」按钮的唯一效果：更新状态文字，供验收核对动作确实生效。
    @objc func saveClicked() {
        saves += 1
        statusLabel.stringValue = "已保存 \(saves) 次"
    }

    /// 「切换页面」按钮：在表单页与详情页之间切换，供效率验收验证多步交互。
    @objc func switchPageClicked() {
        pageIndex = 1 - pageIndex
        pageLabel.stringValue = pageIndex == 0 ? "页面：表单页" : "页面：详情页"
    }
}

let application = NSApplication.shared
application.setActivationPolicy(.regular)
let controller = TestWindowController()
application.delegate = controller
application.run()
