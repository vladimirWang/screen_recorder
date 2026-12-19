// input_lock — global input lock helper for Lumen Recorder.
//
// Two modes:
//   input_lock list-apps        one-shot: print apps JSON (running + installed), then exit
//   input_lock                  daemon: read stdin commands, emit JSON status
//
// Stdin commands (daemon):
//   status
//   enable <bundleId> <maxSeconds> <blockKeyboard> <singleFingerOnly> <hideDock>
//   disable
//   quit
//
// Stdout: one JSON object per line:
//   {"event":"ready","needsAccessibility":bool}
//   {"event":"apps","items":[{bundleId,name,path,running}]}
//   {"event":"status","active":bool,"enabled":bool,"targetBundleId":String?,
//     "targetRunning":bool,"maxSeconds":Int,"reason":String,"needsAccessibility":bool,
//     "tapCreated":bool,"blockKeyboard":bool,"singleFingerOnly":bool,"hideDock":bool}
//   {"event":"cmd_q"}
//
// When active the three options are applied independently:
//   blockKeyboard    — keyboard keyDown/keyUp/flagsChanged are swallowed
//   singleFingerOnly — right/other mouse buttons, scroll and gestures are swallowed
//   hideDock         — the Dock is auto-hidden and clicks/moves in the bottom
//                      strip are swallowed so it cannot be revealed or used
// Single-finger left mouse events are never swallowed (except clicks inside the
// bottom strip when hideDock is on), so the MouseDown→Dragged→MouseUp state
// machine used for drag-to-draw is never disturbed.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Output helpers

func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    FileHandle.standardOutput.write(Data(line.utf8))
}

// MARK: - Controller

let kVK_ANSI_Q: Int64 = 12

// Gesture event types are not members of the CGEventType enum in Swift, but
// share the NSEvent type-number space. Raw values taken from NSEvent.h.
let eventRotate = CGEventType(rawValue: 18)!
let eventGesture = CGEventType(rawValue: 29)!
let eventMagnify = CGEventType(rawValue: 30)!
let eventSmartMagnify = CGEventType(rawValue: 32)!

func maskBit(_ type: CGEventType) -> CGEventMask {
    CGEventMask(1) << CGEventMask(type.rawValue)
}

final class InputLockController {
    private var enabled = false
    private var targetBundleId: String?
    private var maxSeconds: Int = 0
    private var active = false
    private var deadline: Date?
    private var watchdog: DispatchWorkItem?
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?

    // Independently switchable behaviours, all on by default.
    private var blockKeyboard = true
    private var singleFingerOnly = true
    private var hideDock = true
    private var dockHiddenByUs = false
    private let dockStripHeight: CGFloat = 96

    var needsAccessibility: Bool { !AXIsProcessTrusted() }

    // MARK: Dock state (restored on unlock / crash recovery)

    private var dockStatePath: String {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        let dir = (base ?? URL(fileURLWithPath: NSTemporaryDirectory()))
            .appendingPathComponent("com.lumen.recorder", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("dock_autohide.state").path
    }

    private func readDockAutohide() -> Bool? {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/defaults")
        task.arguments = ["read", "com.apple.dock", "autohide"]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = FileHandle.nullDevice
        do {
            try task.run()
        } catch {
            return nil
        }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        return text.trimmingCharacters(in: .whitespacesAndNewlines) == "1"
    }

    private func writeDockAutohide(_ value: Bool) {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/defaults")
        task.arguments = ["write", "com.apple.dock", "autohide", "-bool", value ? "true" : "false"]
        task.standardOutput = FileHandle.nullDevice
        task.standardError = FileHandle.nullDevice
        try? task.run()
        task.waitUntilExit()

        // Dock only picks up the new preference after a restart.
        let kill = Process()
        kill.executableURL = URL(fileURLWithPath: "/usr/bin/killall")
        kill.arguments = ["Dock"]
        kill.standardOutput = FileHandle.nullDevice
        kill.standardError = FileHandle.nullDevice
        try? kill.run()
        kill.waitUntilExit()
    }

    private func applyDockHidden() {
        guard !dockHiddenByUs else { return }
        dockHiddenByUs = true
        let path = dockStatePath
        // `defaults` + `killall Dock` take a moment; keep the run loop free so
        // the event tap keeps answering.
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            guard let original = self.readDockAutohide(), !original else { return }
            // Remember what the user had so it can be restored exactly.
            try? "0".write(toFile: path, atomically: true, encoding: .utf8)
            self.writeDockAutohide(true)
        }
    }

    private func restoreDock() {
        guard dockHiddenByUs else { return }
        dockHiddenByUs = false
        let path = dockStatePath
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self else { return }
            guard let saved = try? String(contentsOfFile: path, encoding: .utf8) else {
                return
            }
            try? FileManager.default.removeItem(atPath: path)
            self.writeDockAutohide(saved.trimmingCharacters(in: .whitespacesAndNewlines) == "1")
        }
    }

    /// If a previous run crashed while the Dock was hidden, put it back.
    private func restoreDockIfStale() {
        guard let saved = try? String(contentsOfFile: dockStatePath, encoding: .utf8) else {
            return
        }
        try? FileManager.default.removeItem(atPath: dockStatePath)
        writeDockAutohide(saved.trimmingCharacters(in: .whitespacesAndNewlines) == "1")
    }

    func run() {
        restoreDockIfStale()

        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(forName: NSWorkspace.didLaunchApplicationNotification,
                           object: nil, queue: .main) { [weak self] _ in
            self?.reevaluate(reason: "target_changed")
        }
        center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification,
                           object: nil, queue: .main) { [weak self] _ in
            self?.reevaluate(reason: "target_changed")
        }

        // stdin reader runs off the main thread; commands are marshalled back.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                let command = line.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !command.isEmpty else { continue }
                DispatchQueue.main.async { self?.handle(command) }
            }
            // Parent closed stdin (app quit / crashed): exit so the tap is torn
            // down and input is restored by the OS.
            DispatchQueue.main.async { self?.quit() }
        }

        emit(["event": "ready", "needsAccessibility": needsAccessibility])
        CFRunLoopRun()
    }

    // MARK: Commands

    private func handle(_ command: String) {
        let parts = command.split(separator: " ", maxSplits: 5, omittingEmptySubsequences: true)
        let name = parts.first.map(String.init) ?? ""
        switch name {
        case "status":
            emitStatus()
        case "enable":
            guard parts.count >= 3,
                  let seconds = Int(parts[2]) else {
                emitStatus()
                return
            }
            targetBundleId = String(parts[1])
            maxSeconds = max(0, seconds)
            blockKeyboard = parts.count > 3 ? parts[3] == "1" : true
            singleFingerOnly = parts.count > 4 ? parts[4] == "1" : true
            hideDock = parts.count > 5 ? parts[5] == "1" : true
            enabled = true
            reevaluate(reason: "enabled")
        case "disable":
            enabled = false
            cancelWatchdog()
            reevaluate(reason: "disabled")
        case "quit":
            quit()
        default:
            break
        }
    }

    // MARK: Evaluation

    private var targetRunning: Bool {
        guard let target = targetBundleId, !target.isEmpty else { return false }
        return NSWorkspace.shared.runningApplications.contains {
            $0.bundleIdentifier == target
        }
    }

    private var timedOut: Bool {
        guard let deadline = deadline else { return false }
        return Date() >= deadline
    }

    private func reevaluate(reason: String) {
        // Lazily create the event tap the first time we might need it.
        if enabled { ensureTap() }

        let previouslyActive = active
        let targetUp = targetRunning
        let noAccess = needsAccessibility

        var nextActive = enabled && !noAccess && targetUp && !timedOut

        // Entering active state: arm the watchdog (if a max duration is set).
        if nextActive && !previouslyActive && maxSeconds > 0 {
            deadline = Date().addingTimeInterval(TimeInterval(maxSeconds))
            scheduleWatchdog()
        }
        // Timeout: force-disable so the session ends and won't re-arm.
        if timedOut {
            enabled = false
            nextActive = false
        }
        // Leaving active state: clear the deadline.
        if !nextActive {
            cancelWatchdog()
            deadline = nil
        }

        active = nextActive
        if active && hideDock {
            applyDockHidden()
        } else {
            restoreDock()
        }
        let finalReason: String
        if active {
            finalReason = "active"
        } else if !enabled {
            finalReason = timedOut ? "timeout" : reason
        } else if noAccess {
            finalReason = "needs_accessibility"
        } else if !targetUp {
            finalReason = "target_not_running"
        } else {
            finalReason = reason
        }
        emitStatus(activeChanged: active != previouslyActive, reason: finalReason)
    }

    private func scheduleWatchdog() {
        cancelWatchdog()
        guard let deadline = deadline else { return }
        let work = DispatchWorkItem { [weak self] in
            self?.reevaluate(reason: "timeout")
        }
        watchdog = work
        let delay = max(0, deadline.timeIntervalSinceNow)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func cancelWatchdog() {
        watchdog?.cancel()
        watchdog = nil
    }

    private func emitStatus(activeChanged: Bool = true, reason: String = "query") {
        var payload: [String: Any] = [
            "event": "status",
            "active": active,
            "enabled": enabled,
            "targetRunning": targetRunning,
            "maxSeconds": maxSeconds,
            "reason": reason,
            "needsAccessibility": needsAccessibility,
            "tapCreated": tap != nil,
            "blockKeyboard": blockKeyboard,
            "singleFingerOnly": singleFingerOnly,
            "hideDock": hideDock,
            "activeChanged": activeChanged,
        ]
        if let target = targetBundleId {
            payload["targetBundleId"] = target
        }
        emit(payload)
    }

    // MARK: Tap lifecycle

    func ensureTap() {
        guard tap == nil else { return }
        guard !needsAccessibility else { return }

        let mask: CGEventMask = maskBit(.keyDown) | maskBit(.keyUp) | maskBit(.flagsChanged)
            | maskBit(.leftMouseDown)
            | maskBit(.rightMouseDown) | maskBit(.rightMouseUp) | maskBit(.rightMouseDragged)
            | maskBit(.otherMouseDown) | maskBit(.otherMouseUp) | maskBit(.otherMouseDragged)
            | maskBit(.scrollWheel)
            | maskBit(eventRotate) | maskBit(eventGesture)
            | maskBit(eventMagnify) | maskBit(eventSmartMagnify)

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: eventTapCallback,
            userInfo: refcon
        ) else {
            return
        }
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
            return
        }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        self.tap = tap
        self.runLoopSource = source
    }

    // MARK: Event filtering (runs on the runloop/main thread)

    fileprivate func handleEvent(_ type: CGEventType, _ event: CGEvent) -> Unmanaged<CGEvent>? {
        // Re-arm the tap if the system disabled it (timeout / user input).
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return nil
        }

        // Cmd-Q always quits (even when inactive it would pass through normally,
        // but while active the key would be swallowed, so detect it first).
        if type == .keyDown,
           event.flags.contains(.maskCommand),
           event.getIntegerValueField(.keyboardEventKeycode) == kVK_ANSI_Q {
            emit(["event": "cmd_q"])
            exit(0)
        }

        if !active {
            return Unmanaged.passUnretained(event)
        }

        switch type {
        case .keyDown, .keyUp, .flagsChanged:
            // Keyboard: swallowed only when the option is on.
            return blockKeyboard ? nil : Unmanaged.passUnretained(event)
        case .rightMouseDown, .rightMouseUp, .rightMouseDragged,
             .otherMouseDown, .otherMouseUp, .otherMouseDragged,
             .scrollWheel, eventRotate, eventGesture, eventMagnify, eventSmartMagnify:
            // Trackpad extras: only single-finger move/click/drag allowed.
            return singleFingerOnly ? nil : Unmanaged.passUnretained(event)
        case .leftMouseDown:
            // Only clicks inside the Dock strip are swallowed, so clicks and
            // drags elsewhere keep their untouched MouseDown→MouseUp state.
            if hideDock && isInDockStrip(event) {
                return nil
            }
            return Unmanaged.passUnretained(event)
        default:
            return Unmanaged.passUnretained(event)
        }
    }

    /// Bottom strip of the main display, where the (auto-hidden) Dock lives.
    private func isInDockStrip(_ event: CGEvent) -> Bool {
        guard let screen = NSScreen.screens.first else { return false }
        let location = event.location
        let frame = screen.frame
        guard location.x >= 0, location.x <= frame.width else { return false }
        return location.y >= frame.height - dockStripHeight
    }

    private func quit() {
        cancelWatchdog()
        // Restore the Dock synchronously: the process is about to exit and an
        // async task would never run.
        restoreDockSync()
        if let tap = tap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        CFRunLoopStop(CFRunLoopGetCurrent())
        exit(0)
    }

    private func restoreDockSync() {
        guard dockHiddenByUs else { return }
        dockHiddenByUs = false
        guard let saved = try? String(contentsOfFile: dockStatePath, encoding: .utf8) else {
            return
        }
        try? FileManager.default.removeItem(atPath: dockStatePath)
        writeDockAutohide(saved.trimmingCharacters(in: .whitespacesAndNewlines) == "1")
    }
}

// C callback shim for CGEventTapCreate.
private func eventTapCallback(
    _ proxy: CGEventTapProxy,
    _ type: CGEventType,
    _ event: CGEvent,
    _ refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let refcon = refcon else { return Unmanaged.passUnretained(event) }
    let controller = Unmanaged<InputLockController>.fromOpaque(refcon).takeUnretainedValue()
    return controller.handleEvent(type, event)
}

// MARK: - One-shot: list apps (running + installed)
//
// Returns both currently-running apps and all installed .app bundles found in
// /Applications and ~/Applications, so a target can be bound even before it is
// launched (the lock only activates once the target is actually running).
// Items are de-duplicated by bundle id; running ones win and sort first.

func emitApps() {
    var items: [String: [String: Any]] = [:]

    // 1. Running applications (already up-to-date from NSWorkspace).
    for app in NSWorkspace.shared.runningApplications {
        guard let bundleId = app.bundleIdentifier, !bundleId.isEmpty else { continue }
        items[bundleId] = [
            "bundleId": bundleId,
            "name": app.localizedName ?? bundleId,
            "path": app.bundleURL?.path ?? "",
            "running": true,
        ]
    }

    // 2. Installed applications on disk.
    let fm = FileManager.default
    let domains: [URL] = [
        URL(fileURLWithPath: "/Applications"),
        fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications"),
    ]
    for dir in domains {
        guard let enumerator = fm.enumerator(
            at: dir,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { continue }
        for case let url as URL in enumerator {
            guard url.pathExtension == "app" else { continue }
            enumerator.skipDescendants() // do not recurse into a .app bundle
            guard let bundle = Bundle(url: url),
                  let bundleId = bundle.bundleIdentifier,
                  !bundleId.isEmpty,
                  items[bundleId] == nil else { continue }
            let name = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                ?? url.deletingPathExtension().lastPathComponent
            items[bundleId] = [
                "bundleId": bundleId,
                "name": name,
                "path": url.path,
                "running": false,
            ]
        }
    }

    var list = Array(items.values)
    list.sort { a, b in
        let aRunning = (a["running"] as? Bool) == true
        let bRunning = (b["running"] as? Bool) == true
        if aRunning != bRunning { return aRunning }
        let aName = (a["name"] as? String) ?? ""
        let bName = (b["name"] as? String) ?? ""
        return aName.localizedCaseInsensitiveCompare(bName) == .orderedAscending
    }
    emit(["event": "apps", "items": list])
}

// MARK: - Entry

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.first == "list-apps" {
    emitApps()
    exit(0)
}

_ = NSApplication.shared
// 与主 App 共享 Bundle 时，默认激活策略会让系统在 Dock 里多出一个
// 永远「正在启动」的图标；这里明确禁止成为前台应用。
NSApp.setActivationPolicy(.prohibited)
let controller = InputLockController()
controller.run()
