// sc_recorder — ScreenCaptureKit based recorder helper for Lumen Recorder.
//
// Usage:
//   sc_recorder list [--thumbs <dir>]
//   sc_recorder snapshot --display <id> | --window <id> --out <png>
//   sc_recorder record --out <file> (--display <id> | --window <id>)
//                       [--fps 30] [--max-height 1080] [--cursor 1]
//                       [--audio 1] [--quality medium] [--duration <sec>]
//
// The process writes one JSON object per line to stdout:
//   {"event":"ready","width":..,"height":..,"fps":..}
//   {"event":"tick","durationMs":..,"frames":..,"bytes":..}
//   {"event":"paused"|"resumed"}
//   {"event":"stopped","path":..,"durationMs":..,"bytes":..}
//   {"event":"error","message":..}
//
// While recording, commands are read from stdin, one per line:
//   pause, resume, stop

import AVFoundation
import AppKit
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

// MARK: - Output helpers

func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    FileHandle.standardOutput.write(Data(line.utf8))
}

func fail(_ message: String, code: Int32 = 1) -> Never {
    emit(["event": "error", "message": message])
    exit(code)
}

func log(_ message: String) {
    FileHandle.standardError.write(Data(("[sc_recorder] " + message + "\n").utf8))
}

// MARK: - Arguments

struct Arguments {
    var command = ""
    var values: [String: String] = [:]

    init(_ argv: [String]) {
        if let first = argv.first, !first.hasPrefix("--") {
            command = first
        }
        var index = 0
        while index < argv.count {
            let token = argv[index]
            if token.hasPrefix("--") {
                let key = String(token.dropFirst(2))
                if index + 1 < argv.count, !argv[index + 1].hasPrefix("--") {
                    values[key] = argv[index + 1]
                    index += 2
                    continue
                }
                values[key] = "1"
            }
            index += 1
        }
    }

    func int(_ key: String, _ fallback: Int) -> Int {
        values[key].flatMap { Int($0) } ?? fallback
    }

    func bool(_ key: String, _ fallback: Bool) -> Bool {
        guard let raw = values[key] else { return fallback }
        return raw == "1" || raw.lowercased() == "true" || raw.lowercased() == "yes"
    }
}

// MARK: - Display helpers

func activeDisplayIDs() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    if CGGetActiveDisplayList(count, &ids, &count) == .success {
        return Array(ids.prefix(Int(count)))
    }
    return []
}

func screenScale(for displayID: CGDirectDisplayID) -> CGFloat {
    for screen in NSScreen.screens {
        guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { continue }
        if number.uint32Value == displayID { return screen.backingScaleFactor }
    }
    return 2
}

func displayContaining(point: CGPoint) -> CGDirectDisplayID? {
    for id in activeDisplayIDs() where CGDisplayBounds(id).contains(point) {
        return id
    }
    return activeDisplayIDs().first
}

func evenSize(width: Int, height: Int, maxHeight: Int?) -> (Int, Int) {
    var w = max(2, width)
    var h = max(2, height)
    if let limit = maxHeight, limit > 0, h > limit {
        let ratio = CGFloat(limit) / CGFloat(h)
        w = Int((CGFloat(w) * ratio).rounded())
        h = limit
    }
    // H.264 encoders on Apple silicon reject dimensions above 4096.
    let cap = 4096
    if w > cap || h > cap {
        let ratio = min(CGFloat(cap) / CGFloat(w), CGFloat(cap) / CGFloat(h))
        w = Int((CGFloat(w) * ratio).rounded())
        h = Int((CGFloat(h) * ratio).rounded())
    }
    w -= w % 2
    h -= h % 2
    return (max(2, w), max(2, h))
}

func isoDateString(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    return formatter.string(from: date)
}

// MARK: - Thumbnails

enum ThumbnailKind {
    case jpeg
    case png
}

func writeImage(_ image: CGImage, to url: URL, kind: ThumbnailKind, quality: CGFloat = 0.72) throws {
    let rep = NSBitmapImageRep(cgImage: image)
    let data: Data?
    switch kind {
    case .jpeg:
        data = rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
    case .png:
        data = rep.representation(using: .png, properties: [:])
    }
    guard let bytes = data else {
        throw NSError(domain: "sc_recorder", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to encode image"])
    }
    try bytes.write(to: url, options: .atomic)
}

func thumbnailConfiguration(width: Int, height: Int) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    let targetWidth = 480
    let scale = CGFloat(targetWidth) / CGFloat(max(width, 1))
    config.width = Int((CGFloat(width) * scale).rounded())
    config.height = Int((CGFloat(height) * scale).rounded())
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    config.scalesToFit = true
    config.pixelFormat = kCVPixelFormatType_32BGRA
    return config
}

func withThumbnailTimeout<T>(_ seconds: Double, _ work: @escaping () async throws -> T) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { try await work() }
        group.addTask {
            try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            throw NSError(domain: "sc_recorder", code: 2, userInfo: [NSLocalizedDescriptionKey: "Snapshot timed out"])
        }
        let result = try await group.next()!
        group.cancelAll()
        return result
    }
}

// MARK: - Listing

func runList(_ args: Arguments) {
    let thumbsDir = args.values["thumbs"]
    let excludePID = args.values["exclude-pid"].flatMap { Int32($0) }
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            var displaysJSON: [[String: Any]] = []
            var windowsJSON: [[String: Any]] = []

            var thumbIndex = 0
            if let dir = thumbsDir {
                try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            }

            for (offset, display) in content.displays.enumerated() {
                let id = display.displayID
                let pixelWidth = CGDisplayPixelsWide(id)
                let pixelHeight = CGDisplayPixelsHigh(id)
                var entry: [String: Any] = [
                    "id": Int(id),
                    "kind": "display",
                    "name": "Display \(offset + 1)",
                    "width": pixelWidth,
                    "height": pixelHeight,
                    "pointWidth": Int(display.width),
                    "pointHeight": Int(display.height),
                    "scale": Double(screenScale(for: id)),
                    "main": Bool(CGDisplayIsMain(id) != 0),
                ]
                if let dir = thumbsDir {
                    let filter = SCContentFilter(display: display, excludingWindows: [])
                    let config = thumbnailConfiguration(width: pixelWidth, height: pixelHeight)
                    do {
                        let image = try await withThumbnailTimeout(6) {
                            try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                        }
                        let file = URL(fileURLWithPath: dir).appendingPathComponent("display-\(id)-\(thumbIndex).jpg")
                        try writeImage(image, to: file, kind: .jpeg)
                        entry["thumbnail"] = file.path
                        thumbIndex += 1
                    } catch {
                        log("display thumbnail failed: \(error.localizedDescription)")
                    }
                }
                displaysJSON.append(entry)
            }

            var iconCache: [String: String] = [:]
            for window in content.windows {
                guard window.windowLayer == 0 else { continue }
                if let pid = excludePID, window.owningApplication?.processID == pid { continue }
                let frame = window.frame
                let app = window.owningApplication
                let bundleID = app?.bundleIdentifier ?? ""
                let appName = app?.applicationName ?? ""
                // Skip system chrome and our own helper.
                guard !appName.isEmpty, bundleID != "com.apple.dock", bundleID != "com.apple.WindowManager" else { continue }
                guard frame.width >= 120, frame.height >= 90 else { continue }
                guard !bundleID.isEmpty else { continue }
                if !args.bool("include-own", false), bundleID.hasPrefix("com.lumen.recorder") { continue }

                let scale = screenScale(for: displayContaining(point: CGPoint(x: frame.midX, y: frame.midY)) ?? CGMainDisplayID())
                var entry: [String: Any] = [
                    "id": Int(window.windowID),
                    "kind": "window",
                    "name": window.title ?? "",
                    "app": appName,
                    "bundleId": bundleID,
                    "width": Int(frame.width * scale),
                    "height": Int(frame.height * scale),
                    "pointWidth": Int(frame.width),
                    "pointHeight": Int(frame.height),
                    "scale": Double(scale),
                ]

                if let dir = thumbsDir {
                    let filter = SCContentFilter(desktopIndependentWindow: window)
                    let config = thumbnailConfiguration(width: Int(frame.width * scale), height: Int(frame.height * scale))
                    do {
                        let image = try await withThumbnailTimeout(6) {
                            try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                        }
                        let file = URL(fileURLWithPath: dir).appendingPathComponent("window-\(window.windowID).jpg")
                        try writeImage(image, to: file, kind: .jpeg)
                        entry["thumbnail"] = file.path
                    } catch {
                        log("window thumbnail failed (\(appName)): \(error.localizedDescription)")
                    }

                    if let cached = iconCache[bundleID] {
                        entry["icon"] = cached
                    } else if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) {
                        let icon = NSWorkspace.shared.icon(forFile: appURL.path)
                        icon.size = NSSize(width: 128, height: 128)
                        if let tiff = icon.tiffRepresentation,
                           let rep = NSBitmapImageRep(data: tiff),
                           let png = rep.representation(using: .png, properties: [:]) {
                            let safe = bundleID.replacingOccurrences(of: "/", with: "_")
                            let file = URL(fileURLWithPath: dir).appendingPathComponent("icon-\(safe).png")
                            try? png.write(to: file)
                            iconCache[bundleID] = file.path
                            entry["icon"] = file.path
                        }
                    }
                }
                windowsJSON.append(entry)
            }

            windowsJSON.sort { ($0["app"] as? String ?? "") < ($1["app"] as? String ?? "") }

            let payload: [String: Any] = [
                "event": "sources",
                "displays": displaysJSON,
                "windows": windowsJSON,
                "timestamp": isoDateString(Date()),
            ]
            emit(payload)
            exit(0)
        } catch {
            fail("screenCapturePermissionOrUnavailable: \(error.localizedDescription)")
        }
    }
    dispatchMain()
}

// MARK: - Single snapshot

func runSnapshot(_ args: Arguments) {
    guard let out = args.values["out"] else { fail("Missing --out") }
    let displayID = args.values["display"].flatMap { CGDirectDisplayID($0) }
    let windowID = args.values["window"].flatMap { CGWindowID($0) }
    let excludeBundle = args.values["exclude-bundle"]
    let excludePID = args.values["exclude-pid"].flatMap { Int32($0) }
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let filter: SCContentFilter
            let width: Int
            let height: Int
            if let wid = windowID, let window = content.windows.first(where: { $0.windowID == wid }) {
                filter = SCContentFilter(desktopIndependentWindow: window)
                let scale = screenScale(for: displayContaining(point: CGPoint(x: window.frame.midX, y: window.frame.midY)) ?? CGMainDisplayID())
                width = Int(window.frame.width * scale)
                height = Int(window.frame.height * scale)
            } else if let did = displayID, let display = content.displays.first(where: { $0.displayID == did }) {
                filter = SCContentFilter(display: display, excludingWindows: [])
                width = CGDisplayPixelsWide(did)
                height = CGDisplayPixelsHigh(did)
            } else {
                fail("Source not found")
            }
            let config = SCStreamConfiguration()
            config.width = width
            config.height = height
            config.showsCursor = false
            config.pixelFormat = kCVPixelFormatType_32BGRA
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            try writeImage(image, to: URL(fileURLWithPath: out), kind: .png)
            emit(["event": "snapshot", "path": out])
            exit(0)
        } catch {
            fail("snapshot failed: \(error.localizedDescription)")
        }
    }
    dispatchMain()
}

// MARK: - Recorder

final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    private let outputURL: URL
    private let fileType: AVFileType
    private let writer: AVAssetWriter
    private let videoInput: AVAssetWriterInput
    private let audioInput: AVAssetWriterInput?
    private let sampleQueue = DispatchQueue(label: "sc_recorder.samples")
    private let lock = NSLock()
    private let startedAt = Date()

    private var stream: SCStream?
    private var basePTS: CMTime?
    private var pausedAccum = CMTime.zero
    private var pauseMediaStart: CMTime?
    private var pauseWallStart: Date?
    private var pausedWallAccum: TimeInterval = 0
    private var stopping = false
    private var finished = false
    private var frameCount = 0
    private var lastAppendedPTS = CMTime.invalid
    private var lastVideoPTS = CMTime.invalid
    private var pendingResume = false
    private var lastVideoBuffer: CMSampleBuffer?
    private let minFrameInterval: CMTime
    private let fps: Int
    private let bitratePerSecond: Double

    init(outputURL: URL, fileType: AVFileType, width: Int, height: Int, fps: Int, bitrate: Int, withAudio: Bool, codec: String) throws {
        self.outputURL = outputURL
        self.fileType = fileType
        self.fps = fps
        self.bitratePerSecond = Double(bitrate)
        self.minFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        try? FileManager.default.removeItem(at: outputURL)

        let isHEVC = codec == "hevc"
        let writer = try AVAssetWriter(outputURL: outputURL, fileType: fileType)
        writer.shouldOptimizeForNetworkUse = true

        var compression: [String: Any] = [
            AVVideoAverageBitRateKey: bitrate,
            AVVideoExpectedSourceFrameRateKey: fps,
            AVVideoMaxKeyFrameIntervalKey: fps * 2,
            AVVideoAllowFrameReorderingKey: true,
        ]
        if !isHEVC {
            compression[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel
        }
        let videoSettings: [String: Any] = [
            AVVideoCodecKey: isHEVC ? AVVideoCodecType.hevc : AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
            AVVideoCompressionPropertiesKey: compression,
        ]
        guard writer.canApply(outputSettings: videoSettings, forMediaType: .video) else {
            throw NSError(domain: "sc_recorder", code: 3, userInfo: [NSLocalizedDescriptionKey: "Unsupported video settings \(width)x\(height)"])
        }
        let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
        videoInput.expectsMediaDataInRealTime = true
        guard writer.canAdd(videoInput) else {
            throw NSError(domain: "sc_recorder", code: 4, userInfo: [NSLocalizedDescriptionKey: "Cannot add video input"])
        }
        writer.add(videoInput)
        self.videoInput = videoInput

        if withAudio {
            let audioSettings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48_000,
                AVNumberOfChannelsKey: 2,
                AVEncoderBitRateKey: 160_000,
            ]
            let audioInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
            audioInput.expectsMediaDataInRealTime = true
            if writer.canAdd(audioInput) {
                writer.add(audioInput)
                self.audioInput = audioInput
            } else {
                self.audioInput = nil
            }
        } else {
            self.audioInput = nil
        }

        self.writer = writer
        super.init()

        guard writer.startWriting() else {
            throw writer.error ?? NSError(domain: "sc_recorder", code: 5, userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter.startWriting failed"])
        }
        writer.startSession(atSourceTime: .zero)
    }

    func attach(stream: SCStream) {
        self.stream = stream
    }

    func startTicking() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "sc_recorder.timer"))
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.emitTick()
        }
        timer.resume()
        self.ticker = timer
    }

    private var ticker: DispatchSourceTimer?

    var elapsed: TimeInterval {
        lock.lock()
        defer { lock.unlock() }
        var seconds = Date().timeIntervalSince(startedAt) - pausedWallAccum
        if let pauseStart = pauseWallStart {
            seconds -= Date().timeIntervalSince(pauseStart)
        }
        return max(0, seconds)
    }

    private var estimatedBytes: Int {
        let seconds = elapsed
        return Int(bitratePerSecond * seconds / 8.0)
    }

    private func emitTick() {
        let durationMs = Int((elapsed * 1000).rounded())
        let attributes = try? FileManager.default.attributesOfItem(atPath: outputURL.path)
        let bytes = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        lock.lock()
        let frames = frameCount
        lock.unlock()
        emit([
            "event": "tick",
            "durationMs": durationMs,
            "frames": frames,
            "bytes": bytes,
            "estimatedBytes": estimatedBytes,
            "paused": pauseWallStart != nil,
        ])
    }

    // MARK: Timeline

    private func relativeTime(for pts: CMTime) -> CMTime {
        if basePTS == nil { basePTS = pts }
        var value = CMTimeSubtract(pts, basePTS!)
        value = CMTimeSubtract(value, pausedAccum)
        return value
    }

    func setPaused(_ paused: Bool) {
        lock.lock()
        if paused {
            if pauseMediaStart == nil {
                pauseWallStart = Date()
                pauseMediaStart = lastAppendedPTS.isValid ? lastAppendedPTS : CMTime.zero
            }
        } else if pauseMediaStart != nil {
            // The media timeline jumps forward by the pause duration; the first
            // sample after resuming applies the offset (see handleResumeIfNeeded).
            pendingResume = true
            if let wallStart = pauseWallStart {
                pausedWallAccum += Date().timeIntervalSince(wallStart)
            }
            pauseWallStart = nil
        }
        lock.unlock()
        emit(["event": paused ? "paused" : "resumed"])
    }

    // Call with lock held. Shifts the timeline so paused time is removed.
    private func handleResumeIfNeeded(rawPTS: CMTime) {
        guard pendingResume, let mediaStart = pauseMediaStart else { return }
        let delta = CMTimeSubtract(rawPTS, mediaStart)
        if CMTimeCompare(delta, .zero) > 0 {
            pausedAccum = CMTimeAdd(pausedAccum, delta)
        }
        pauseMediaStart = nil
        pendingResume = false
    }

    var isPaused: Bool {
        lock.lock()
        defer { lock.unlock() }
        return pauseWallStart != nil
    }

    // MARK: SCStreamOutput

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sampleBuffer.isValid, CMSampleBufferGetNumSamples(sampleBuffer) > 0 else { return }
        guard !stopping else { return }

        if type == .screen {
            guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
                  let statusValue = attachments.first?[.status] as? Int,
                  statusValue == SCFrameStatus.complete.rawValue else { return }

            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            lock.lock()
            let paused = pauseWallStart != nil
            if !paused {
                handleResumeIfNeeded(rawPTS: pts)
                // ScreenCaptureKit already honours minimumFrameInterval; only
                // guard against bursts that arrive closer than 90% of the
                // requested interval (clock jitter would otherwise halve FPS).
                if lastVideoPTS.isValid {
                    let delta = CMTimeSubtract(pts, lastVideoPTS)
                    let threshold = CMTimeMultiplyByFloat64(minFrameInterval, multiplier: 0.9)
                    if CMTimeCompare(delta, threshold) < 0 {
                        lock.unlock()
                        return
                    }
                }
                lastVideoPTS = pts
                lastAppendedPTS = pts
            }
            lock.unlock()
            guard !paused else { return }

            append(sampleBuffer: sampleBuffer, to: videoInput, isVideo: true)
        } else if type == .audio, let audioInput {
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            lock.lock()
            let paused = pauseWallStart != nil
            if !paused {
                handleResumeIfNeeded(rawPTS: pts)
                lastAppendedPTS = pts
            }
            lock.unlock()
            guard !paused else { return }
            append(sampleBuffer: sampleBuffer, to: audioInput, isVideo: false)
        }
    }

    private func append(sampleBuffer: CMSampleBuffer, to input: AVAssetWriterInput, isVideo: Bool) {
        guard input.isReadyForMoreMediaData, writer.status == .writing else { return }
        let rawPTS = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        lock.lock()
        let time = relativeTime(for: rawPTS)
        lock.unlock()
        guard CMTimeCompare(time, .zero) >= 0 else { return }

        var timing = CMSampleTimingInfo(
            duration: CMSampleBufferGetDuration(sampleBuffer),
            presentationTimeStamp: time,
            decodeTimeStamp: .invalid
        )
        var adjusted: CMSampleBuffer?
        let status = CMSampleBufferCreateCopyWithNewTiming(
            allocator: kCFAllocatorDefault,
            sampleBuffer: sampleBuffer,
            sampleTimingEntryCount: 1,
            sampleTimingArray: &timing,
            sampleBufferOut: &adjusted
        )
        guard status == noErr, let buffer = adjusted else { return }
        if input.append(buffer) {
            if isVideo {
                lock.lock()
                frameCount += 1
                lastVideoBuffer = buffer
                lock.unlock()
            }
        } else if let error = writer.error {
            log("append \(isVideo ? "video" : "audio") failed: \(error.localizedDescription)")
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("stream stopped with error: \(error.localizedDescription)")
        finish(success: false, message: error.localizedDescription)
    }

    // MARK: Stop

    func requestStop() {
        lock.lock()
        if stopping {
            lock.unlock()
            return
        }
        stopping = true
        lock.unlock()
        finish(success: true, message: nil)
    }

    private func appendFinalFrame(at seconds: TimeInterval) {
        guard let last = lastVideoBuffer,
              videoInput.isReadyForMoreMediaData,
              writer.status == .writing else { return }
        let lastPTS = CMSampleBufferGetPresentationTimeStamp(last)
        let end = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        guard CMTimeCompare(end, lastPTS) > 0 else { return }
        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: CMTimeScale(fps)),
            presentationTimeStamp: end,
            decodeTimeStamp: .invalid
        )
        var buffer: CMSampleBuffer?
        let status = CMSampleBufferCreateCopyWithNewTiming(
            allocator: kCFAllocatorDefault,
            sampleBuffer: last,
            sampleTimingEntryCount: 1,
            sampleTimingArray: &timing,
            sampleBufferOut: &buffer
        )
        if status == noErr, let buffer {
            _ = videoInput.append(buffer)
        }
    }

    private func finish(success: Bool, message: String?) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        finished = true
        var seconds = Date().timeIntervalSince(startedAt) - pausedWallAccum
        if let pauseStart = pauseWallStart {
            seconds -= Date().timeIntervalSince(pauseStart)
        }
        let durationMs = Int((max(0, seconds) * 1000).rounded())
        lock.unlock()

        ticker?.cancel()
        ticker = nil

        let group = DispatchGroup()
        group.enter()
        if let stream, success {
            stream.stopCapture { _ in group.leave() }
        } else {
            group.leave()
        }
        group.wait()

        if success {
            // Screen capture only emits frames when pixels change, so the last
            // frame can be seconds before the user hits stop. Repeat it at the
            // final timestamp to keep the full recording duration.
            appendFinalFrame(at: seconds)
        }
        videoInput.markAsFinished()
        audioInput?.markAsFinished()

        if writer.status == .writing {
            let finishGroup = DispatchGroup()
            finishGroup.enter()
            writer.finishWriting {
                finishGroup.leave()
            }
            finishGroup.wait()
        }

        if !success {
            fail(message ?? "recording failed")
        }

        if writer.status != .completed {
            fail("finalize failed: \(writer.error?.localizedDescription ?? "unknown error")")
        }

        let attributes = try? FileManager.default.attributesOfItem(atPath: outputURL.path)
        let bytes = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        var result: [String: Any] = [
            "event": "stopped",
            "path": outputURL.path,
            "durationMs": durationMs,
            "bytes": bytes,
        ]
        if let asset = try? AVURLAsset(url: outputURL), asset.duration.isValid {
            result["mediaDurationMs"] = Int((CMTimeGetSeconds(asset.duration) * 1000).rounded())
        }
        emit(result)
        exit(0)
    }
}

// MARK: - Record

var signalSources: [DispatchSourceSignal] = []

func runRecord(_ args: Arguments) {
    guard let outPath = args.values["out"] else { fail("Missing --out") }
    let fps = max(10, min(60, args.int("fps", 30)))
    let maxHeight = args.int("max-height", 0)
    let showCursor = args.bool("cursor", true)
    let withAudio = args.bool("audio", true)
    let quality = args.values["quality"] ?? "medium"
    let codec = args.values["codec"] ?? "h264"
    let duration = args.int("duration", 0)
    let displayID = args.values["display"].flatMap { CGDirectDisplayID($0) }
    let windowID = args.values["window"].flatMap { CGWindowID($0) }
    let excludeBundle = args.values["exclude-bundle"]
    let excludePID = args.values["exclude-pid"].flatMap { Int32($0) }

    let bitratePerPixel: Double
    switch quality {
    case "low": bitratePerPixel = 0.055
    case "high": bitratePerPixel = 0.16
    default: bitratePerPixel = 0.09
    }

    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let filter: SCContentFilter
            let nativeWidth: Int
            let nativeHeight: Int

            if let wid = windowID {
                guard let window = content.windows.first(where: { $0.windowID == wid }) else {
                    fail("窗口已关闭或无法录制，请重新选择")
                }
                filter = SCContentFilter(desktopIndependentWindow: window)
                let scale = screenScale(for: displayContaining(point: CGPoint(x: window.frame.midX, y: window.frame.midY)) ?? CGMainDisplayID())
                nativeWidth = Int(window.frame.width * scale)
                nativeHeight = Int(window.frame.height * scale)
            } else {
                let id = displayID ?? content.displays.first?.displayID ?? CGMainDisplayID()
                guard let display = content.displays.first(where: { $0.displayID == id }) else {
                    fail("显示器不可用")
                }
                let excluded = content.windows.filter { window in
                    if let pid = excludePID, window.owningApplication?.processID == pid {
                        return true
                    }
                    guard let bundle = excludeBundle, !bundle.isEmpty else { return false }
                    return window.owningApplication?.bundleIdentifier == bundle
                }
                filter = SCContentFilter(display: display, excludingWindows: excluded)
                nativeWidth = CGDisplayPixelsWide(id)
                nativeHeight = CGDisplayPixelsHigh(id)
            }

            let (width, height) = evenSize(width: nativeWidth, height: nativeHeight, maxHeight: maxHeight > 0 ? maxHeight : nil)
            // HEVC 在同等画质下码率约为 H.264 的 60%，这里直接按比例下调，
            // 让「H.265」选项真实体现为更小的文件。
            let codecRatio = codec == "hevc" ? 0.62 : 1.0
            let bitrate = Int(Double(width * height) * Double(fps) * bitratePerPixel * codecRatio)
            let url = URL(fileURLWithPath: outPath)
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let fileType: AVFileType = outPath.lowercased().hasSuffix(".mov") ? .mov : .mp4

            let recorder = try Recorder(
                outputURL: url,
                fileType: fileType,
                width: width,
                height: height,
                fps: fps,
                bitrate: bitrate,
                withAudio: withAudio,
                codec: codec
            )

            let config = SCStreamConfiguration()
            config.width = width
            config.height = height
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.showsCursor = showCursor
            config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
            config.queueDepth = 8
            config.scalesToFit = true
            if withAudio {
                config.capturesAudio = true
                config.excludesCurrentProcessAudio = true
                config.sampleRate = 48_000
                config.channelCount = 2
            }

            let stream = SCStream(filter: filter, configuration: config, delegate: recorder)
            let queue = DispatchQueue(label: "sc_recorder.stream")
            try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: queue)
            if withAudio {
                try stream.addStreamOutput(recorder, type: .audio, sampleHandlerQueue: queue)
            }
            recorder.attach(stream: stream)
            try await stream.startCapture()
            recorder.startTicking()

            emit([
                "event": "ready",
                "width": width,
                "height": height,
                "fps": fps,
                "audio": withAudio,
                "path": outPath,
                "startedAt": isoDateString(Date()),
            ])

            if duration > 0 {
                DispatchQueue.global().asyncAfter(deadline: .now() + .seconds(duration)) {
                    recorder.requestStop()
                }
            }

            for signalNumber in [SIGTERM, SIGINT] {
                signal(signalNumber, SIG_IGN)
                let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .global(qos: .userInitiated))
                source.setEventHandler { recorder.requestStop() }
                source.resume()
                signalSources.append(source)
            }

            DispatchQueue.global(qos: .userInitiated).async {
                while let line = readLine(strippingNewline: true) {
                    switch line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                    case "stop", "q":
                        recorder.requestStop()
                    case "pause":
                        recorder.setPaused(true)
                    case "resume":
                        recorder.setPaused(false)
                    default:
                        break
                    }
                }
                // Parent process closed stdin (app quit or crash): finalize the file.
                recorder.requestStop()
            }
        } catch {
            fail("无法开始录制: \(error.localizedDescription)")
        }
    }
    dispatchMain()
}

// MARK: - Transcode (HEVC 重编码)

func runTranscode(_ args: Arguments) {
    guard let inPath = args.values["in"] else { fail("Missing --in") }
    guard let outPath = args.values["out"] else { fail("Missing --out") }
    let quality = args.values["quality"] ?? "medium"

    let asset = AVURLAsset(url: URL(fileURLWithPath: inPath))
    guard let videoTrack = asset.tracks(withMediaType: .video).first else {
        fail("这个文件里没有视频轨道")
    }

    let width = Int(videoTrack.naturalSize.width.rounded()) & ~1
    let height = Int(videoTrack.naturalSize.height.rounded()) & ~1
    guard width > 0, height > 0 else { fail("无法读取视频尺寸") }

    let fps = videoTrack.nominalFrameRate > 0
        ? min(60, max(15, Int(videoTrack.nominalFrameRate.rounded())))
        : 30

    let bitratePerPixel: Double
    switch quality {
    case "low": bitratePerPixel = 0.03
    case "high": bitratePerPixel = 0.075
    default: bitratePerPixel = 0.05
    }
    let bitrate = Int(Double(width * height) * Double(fps) * bitratePerPixel)

    do {
        try? FileManager.default.removeItem(atPath: outPath)
        let url = URL(fileURLWithPath: outPath)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)

        let reader = try AVAssetReader(asset: asset)
        let videoOutput = AVAssetReaderTrackOutput(
            track: videoTrack,
            outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        )
        videoOutput.alwaysCopiesSampleData = false
        guard reader.canAdd(videoOutput) else { fail("无法读取视频帧") }
        reader.add(videoOutput)

        // 音频直接原样搬运，避免二次转码损失。
        var audioOutput: AVAssetReaderTrackOutput?
        var audioInput: AVAssetWriterInput?
        var audioHint: CMFormatDescription?
        if let audioTrack = asset.tracks(withMediaType: .audio).first {
            let output = AVAssetReaderTrackOutput(track: audioTrack, outputSettings: nil)
            if reader.canAdd(output) {
                reader.add(output)
                audioOutput = output
                audioHint = audioTrack.formatDescriptions.first as! CMFormatDescription?
            }
        }

        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        writer.shouldOptimizeForNetworkUse = true

        let videoSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.hevc,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoExpectedSourceFrameRateKey: fps,
                AVVideoMaxKeyFrameIntervalKey: fps * 2,
                AVVideoAllowFrameReorderingKey: true,
            ],
        ]
        guard writer.canApply(outputSettings: videoSettings, forMediaType: .video) else {
            fail("当前设备不支持 HEVC 编码")
        }
        let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
        videoInput.expectsMediaDataInRealTime = false
        videoInput.transform = videoTrack.preferredTransform
        guard writer.canAdd(videoInput) else { fail("无法创建视频编码器") }
        writer.add(videoInput)

        if let hint = audioHint {
            // 透传压缩音频时必须给出源格式描述，否则 mp4 容器不接受该输入。
            let input = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
            input.expectsMediaDataInRealTime = false
            if writer.canAdd(input) {
                writer.add(input)
                audioInput = input
            }
        } else if audioOutput != nil {
            let settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 48000,
                AVNumberOfChannelsKey: 2,
                AVEncoderBitRateKey: 96000,
            ]
            let input = AVAssetWriterInput(mediaType: .audio, outputSettings: settings)
            input.expectsMediaDataInRealTime = false
            if writer.canAdd(input) {
                writer.add(input)
                audioInput = input
            }
        }

        guard reader.startReading() else {
            fail("无法开始读取：\(reader.error?.localizedDescription ?? "unknown error")")
        }
        guard writer.startWriting() else {
            fail("无法开始编码：\(writer.error?.localizedDescription ?? "unknown error")")
        }
        writer.startSession(atSourceTime: .zero)

        let totalSeconds = asset.duration.isValid ? CMTimeGetSeconds(asset.duration) : 0
        var lastPercent = -1
        var videoDone = false
        var audioDone = (audioOutput == nil || audioInput == nil)

        // 非阻塞轮询：两个输入任一未就绪时不要死等，否则 writer 会因等待
        // 另一条轨道而永远不返回，形成死锁。
        while !(videoDone && audioDone) {
            var progressed = false
            if !videoDone, videoInput.isReadyForMoreMediaData {
                if let sample = videoOutput.copyNextSampleBuffer() {
                    if !videoInput.append(sample) {
                        fail("编码中断：\(writer.error?.localizedDescription ?? "unknown error")")
                    }
                    if totalSeconds > 0 {
                        let seconds = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))
                        let percent = min(99, Int(max(0, seconds / totalSeconds) * 100))
                        if percent != lastPercent {
                            lastPercent = percent
                            emit(["event": "progress", "percent": percent])
                        }
                    }
                } else {
                    videoDone = true
                    videoInput.markAsFinished()
                }
                progressed = true
            }
            if !audioDone, let output = audioOutput, let input = audioInput,
               input.isReadyForMoreMediaData {
                if let sample = output.copyNextSampleBuffer() {
                    if !input.append(sample) {
                        fail("音频编码中断：\(writer.error?.localizedDescription ?? "unknown error")")
                    }
                } else {
                    audioDone = true
                    input.markAsFinished()
                }
                progressed = true
            }
            if !progressed {
                Thread.sleep(forTimeInterval: 0.003)
            }
        }

        if reader.status == .failed {
            fail("读取失败：\(reader.error?.localizedDescription ?? "unknown error")")
        }

        let finishGroup = DispatchGroup()
        finishGroup.enter()
        writer.finishWriting { finishGroup.leave() }
        finishGroup.wait()

        guard writer.status == .completed else {
            fail("编码失败：\(writer.error?.localizedDescription ?? "unknown error")")
        }

        let attributes = try? FileManager.default.attributesOfItem(atPath: outPath)
        let bytes = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        emit(["event": "done", "path": outPath, "bytes": bytes])
        exit(0)
    } catch {
        fail("转码失败：\(error.localizedDescription)")
    }
}

// MARK: - Entry

// ScreenCaptureKit talks to the WindowServer; make sure AppKit (and therefore
// CoreGraphics) is initialised before the first capture call.
_ = NSApplication.shared
// 这个 helper 与主 App 共享 Bundle，若保留默认激活策略，系统会把它当成
// 第二个前台应用并在 Dock 里多出一个（且永远处于启动中）的图标。
NSApp.setActivationPolicy(.prohibited)

let arguments = Arguments(Array(CommandLine.arguments.dropFirst()))
switch arguments.command {
case "list":
    runList(arguments)
case "check":
    // Preflight only reports the current state; when it is false we must also
    // ask the system so macOS shows the permission prompt and registers this
    // app in System Settings (otherwise the app can never be (re-)granted).
    var granted = CGPreflightScreenCaptureAccess()
    if !granted {
        granted = CGRequestScreenCaptureAccess()
    }
    emit(["event": "permissions", "screen": granted, "platform": "macos"])
    exit(0)
case "snapshot":
    runSnapshot(arguments)
case "record":
    runRecord(arguments)
case "transcode":
    runTranscode(arguments)
default:
    fail("Usage: sc_recorder <list|snapshot|record|transcode> [options]")
}
