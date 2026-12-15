// input_lock — global input lock helper for Lumen Recorder.
//
// Two modes:
//   input_lock list-apps        one-shot: print apps JSON (running + installed), then exit
//   input_lock                  daemon: read stdin commands, emit JSON status
//
// Stdin commands (daemon):
//   status
//   enable <bundleId> <maxSeconds>
//   disable
//   quit
//
// Stdout: one JSON object per line:
//   {"event":"ready","needsAccessibility":bool}
//   {"event":"apps","items":[{bundleId,name,path,running}]}
//   {"event":"status","active":bool,"enabled":bool,"targetBundleId":String?,
//     "targetRunning":bool,"maxSeconds":Int,"reason":String,"needsAccessibility":bool,
//     "tapCreated":bool}
//   {"event":"cmd_q"}
//
// When active: keyboard is fully blocked (except Cmd-Q, which exits this
// process so the parent app quits and input is restored), and the trackpad is
// restricted to single-finger use. Single-finger events (move + left click +
// left drag) are intentionally NOT in the event mask, so the system delivers
// them untouched — this guarantees the MouseDown→Dragged→MouseUp state machine
// is never disturbed (drag-to-draw keeps working).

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

    var needsAccessibility: Bool { !AXIsProcessTrusted() }

    func run() {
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
        let parts = command.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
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
        case .keyDown, .keyUp, .flagsChanged,
             .rightMouseDown, .rightMouseUp, .rightMouseDragged,
             .otherMouseDown, .otherMouseUp, .otherMouseDragged,
             .scrollWheel, eventRotate, eventGesture, eventMagnify, eventSmartMagnify:
            return nil
        default:
            return Unmanaged.passUnretained(event)
        }
    }

    private func quit() {
        cancelWatchdog()
        if let tap = tap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        CFRunLoopStop(CFRunLoopGetCurrent())
        exit(0)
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
let controller = InputLockController()
controller.run()
