// 电脑操作原生 helper（macOS）：经 stdio 按行传输 JSON-RPC，只实现白名单内的语义读取与后台动作。
// 设计参考 Freefall（MIT License, Copyright (c) 2026 Freefall contributors）的边界划分，
// 本文件为独立实现，不包含其源代码。协议见 src/integrations/computer-use/protocol.ts。
//
// 安全边界：
// - 不提供通用命令执行、不读写文件、不联网；只访问宿主明确指定的窗口与控件；
// - 默认不截图；只有显式的 window/capture 才捕获指定窗口，无法确认窗口边界时拒绝而不是回退全屏；
// - 安全输入框的值在源头就不回传；输入类字段的值只在宿主要求时读取；
// - 本版本只支持后台语义操作（background）：不注入键鼠，drive 模式一律不派发。

import Foundation

/// 空闲退出看门狗：宿主崩溃或断开后，helper 不会无限期驻留。
func startIdleWatchdog(getLastMessage: @escaping () -> Date, idleExitMs: @escaping () -> Int) -> Void {
    let thread = Thread {
        while true {
            Thread.sleep(forTimeInterval: 1)
            let idleMs = idleExitMs()
            if idleMs > 0 && Date().timeIntervalSince(getLastMessage()) * 1000 > Double(idleMs) {
                releaseAndExit()
            }
        }
    }
    thread.qualityOfService = .utility
    thread.start()
}

/// 释放本组件持有的全部键鼠状态并关闭输入监听后退出。
func releaseAndExit() -> Never {
    InputGuard.shared.releaseHeldInput()
    InputGuard.shared.stop()
    fflush(stdout)
    exit(0)
}

/// 按行读取 stdin：单行长度不受限，不按平台换行规则截断。
func readStdinLine() -> String? {
    var buffer: UnsafeMutablePointer<CChar>? = nil
    var capacity: Int = 0
    let length = getline(&buffer, &capacity, stdin)
    guard let pointer = buffer else { return nil }
    defer { free(pointer) }
    if length <= 0 { return nil }
    return String(cString: pointer).trimmingCharacters(in: .newlines)
}

func writeResponse(id: Any, result: [String: Any]) -> Void {
    send(["jsonrpc": "2.0", "id": id, "result": result])
}

func writeError(id: Any, code: Int, message: String) -> Void {
    send(["jsonrpc": "2.0", "id": id, "error": ["code": code, "message": message]])
}

/// 保护看门狗共享状态，避免主线程与后台看门狗线程出现数据竞争。
private let watchdogLock = NSLock()
private var hostIdleExitMs = 0
private var lastMessageAt = Date()

func setIdleExitMs(_ value: Int) {
    watchdogLock.lock()
    hostIdleExitMs = value
    watchdogLock.unlock()
}

func getIdleExitMs() -> Int {
    watchdogLock.lock()
    defer { watchdogLock.unlock() }
    return hostIdleExitMs
}

func touchLastMessage() {
    watchdogLock.lock()
    lastMessageAt = Date()
    watchdogLock.unlock()
}

func getLastMessage() -> Date {
    watchdogLock.lock()
    defer { watchdogLock.unlock() }
    return lastMessageAt
}

/// 处理一条请求；所有方法都在主线程串行执行，回执顺序与请求顺序一致。
func dispatch(id: Any, method: String, params: [String: Any]) -> Void {
    // 每次请求前核对系统权限：变化时主动上报，宿主据此提示用户或停止操作。
    let permissions = readPermissions()
    if let previous = lastPermissions, !NSDictionary(dictionary: previous).isEqual(to: permissions) {
        emitEvent(["type": "permission_changed", "permissions": permissions])
    }
    lastPermissions = permissions
    do {
        let result = try handle(method: method, params: params, permissions: permissions)
        writeResponse(id: id, result: result)
    } catch let error as RpcError {
        writeError(id: id, code: error.code, message: error.message)
    } catch {
        writeError(id: id, code: Rpc.internalError, message: "internal_error")
    }
    fflush(stdout)
    if method == "session/stop" {
        releaseAndExit()
    }
}

var lastPermissions: [String: Any]? = nil

startIdleWatchdog(getLastMessage: { getLastMessage() }, idleExitMs: { getIdleExitMs() })
while let line = readStdinLine() {
    touchLastMessage()
    guard let data = line.data(using: .utf8),
          let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          message["jsonrpc"] as? String == "2.0" else { continue }
    // helper 不接收客户端通知；没有 id 的消息直接忽略。
    guard let id = message["id"] else { continue }
    let method = message["method"] as? String ?? ""
    let params = message["params"] as? [String: Any] ?? [:]
    dispatch(id: id, method: method, params: params)
}
// stdin 关闭：宿主已退出或主动断开，释放并退出。
releaseAndExit()
