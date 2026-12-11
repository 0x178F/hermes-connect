const { withXcodeProject } = require('@expo/config-plugins')
const fs = require('fs')
const path = require('path')

const SWIFT_CODE = `import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers
import React

@objc(HermesMediaInput)
public final class HermesMediaInputBridge: RCTEventEmitter, UIDropInteractionDelegate {
    private static weak var shared: HermesMediaInputBridge?
    private static var enabled = false
    private static var swizzled = false
    private static let maxBytes = 8 * 1024 * 1024
    private static let maxImagePixelSize: CGFloat = 2048
    private static let maxItemsPerBatch = 5
    private static let tempPrefix = "hermes-input-"

    private var hasListeners = false
    private weak var attachedWindow: UIWindow?
    private var dropInteraction: UIDropInteraction?
    private var windowObserver: NSObjectProtocol?

    override public init() {
        super.init()
        Self.shared = self
        DispatchQueue.global(qos: .utility).async {
            Self.cleanupStaleTempFiles()
        }
    }

    override public static func requiresMainQueueSetup() -> Bool {
        return true
    }

    override public var methodQueue: DispatchQueue! {
        return DispatchQueue.main
    }

    override public func supportedEvents() -> [String]! {
        return ["hermesMediaReceived", "hermesMediaDropActive", "hermesMediaError"]
    }

    override public func startObserving() {
        hasListeners = true
    }

    override public func stopObserving() {
        hasListeners = false
    }

    override public func invalidate() {
        hasListeners = false
        stopObservingWindowChanges()
        detachDropInteraction()
        if Self.shared === self {
            Self.enabled = false
            Self.shared = nil
        }
        super.invalidate()
    }

    @objc
    public func setEnabled(_ enabled: Bool) {
        Self.shared = self
        Self.enabled = enabled
        if enabled {
            Self.installPasteSwizzleIfNeeded()
            startObservingWindowChanges()
            attachDropInteractionIfNeeded()
        } else {
            stopObservingWindowChanges()
            detachDropInteraction()
        }
    }

    private func startObservingWindowChanges() {
        guard windowObserver == nil else { return }
        windowObserver = NotificationCenter.default.addObserver(
            forName: UIWindow.didBecomeKeyNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, Self.enabled else { return }
            self.attachDropInteractionIfNeeded()
        }
    }

    private func stopObservingWindowChanges() {
        if let observer = windowObserver {
            NotificationCenter.default.removeObserver(observer)
            windowObserver = nil
        }
    }

    private func resolveKeyWindow() -> UIWindow? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            if let key = scene.windows.first(where: { $0.isKeyWindow }) {
                return key
            }
        }
        return scenes.first?.windows.first
    }

    private func attachDropInteractionIfNeeded() {
        guard let window = resolveKeyWindow() else { return }
        if attachedWindow === window, dropInteraction != nil { return }
        detachDropInteraction()
        let interaction = UIDropInteraction(delegate: self)
        window.addInteraction(interaction)
        attachedWindow = window
        dropInteraction = interaction
    }

    private func detachDropInteraction() {
        if let interaction = dropInteraction, let window = attachedWindow {
            window.removeInteraction(interaction)
        }
        dropInteraction = nil
        attachedWindow = nil
    }

    public func dropInteraction(_ interaction: UIDropInteraction, canHandle session: UIDropSession) -> Bool {
        guard Self.enabled else { return false }
        return session.items.contains { Self.isAttachableProvider($0.itemProvider) }
    }

    public func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnter session: UIDropSession) {
        emitDropActive(true)
    }

    public func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: UIDropSession) {
        emitDropActive(false)
    }

    public func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: UIDropSession) {
        emitDropActive(false)
    }

    public func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: UIDropSession) -> UIDropProposal {
        return UIDropProposal(operation: .copy)
    }

    public func dropInteraction(_ interaction: UIDropInteraction, performDrop session: UIDropSession) {
        emitDropActive(false)
        let providers = session.items
            .map { $0.itemProvider }
            .filter { Self.isAttachableProvider($0) }
            .prefix(Self.maxItemsPerBatch)
        handleProviders(Array(providers), source: "drop")
    }

    fileprivate static func isPasteInterceptionActive() -> Bool {
        return enabled && shared != nil
    }

    fileprivate static func currentBridge() -> HermesMediaInputBridge? {
        return shared
    }

    fileprivate static func pasteboardHasAttachableMedia() -> Bool {
        let pb = UIPasteboard.general
        if pb.hasImages { return true }
        return pb.contains(pasteboardTypes: [
            UTType.image.identifier,
            UTType.pdf.identifier,
            UTType.fileURL.identifier,
        ])
    }

    private static func isTrivialImageString(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        if let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https" || scheme == "file" {
            return true
        }
        return false
    }

    fileprivate func tryHandlePasteboard() -> Bool {
        let pb = UIPasteboard.general
        if pb.hasImages {
            // Preserve native text paste when the user copied rich text+image content.
            if pb.hasStrings, let str = pb.string, !Self.isTrivialImageString(str) {
                return false
            }
            let imageProviders = pb.itemProviders.filter {
                $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
            }
            if !imageProviders.isEmpty {
                handleProviders(Array(imageProviders.prefix(Self.maxItemsPerBatch)), source: "paste")
                return true
            }
            if let image = pb.image {
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    self?.emitUIImage(image, suggestedName: nil, source: "paste")
                }
                return true
            }
        }
        if pb.contains(pasteboardTypes: [UTType.pdf.identifier, UTType.fileURL.identifier]) {
            let fileProviders = pb.itemProviders.filter { Self.isAttachableProvider($0) }
            if !fileProviders.isEmpty {
                handleProviders(Array(fileProviders.prefix(Self.maxItemsPerBatch)), source: "paste")
                return true
            }
        }
        return false
    }

    private static func installPasteSwizzleIfNeeded() {
        guard !swizzled else { return }
        swizzled = true
        let cls: AnyClass = UITextView.self
        let pairs: [(Selector, Selector)] = [
            (
                #selector(UIResponder.canPerformAction(_:withSender:)),
                #selector(UITextView.hermes_canPerformAction(_:withSender:))
            ),
            (
                #selector(UIResponderStandardEditActions.paste(_:)),
                #selector(UITextView.hermes_paste(_:))
            ),
        ]
        for (originalSel, swizzledSel) in pairs {
            guard
                let originalMethod = class_getInstanceMethod(cls, originalSel),
                let swizzledMethod = class_getInstanceMethod(cls, swizzledSel)
            else { continue }
            // Never mutate superclass (UIResponder) method tables: add on UITextView first.
            let added = class_addMethod(
                cls,
                originalSel,
                method_getImplementation(swizzledMethod),
                method_getTypeEncoding(swizzledMethod)
            )
            if added {
                class_replaceMethod(
                    cls,
                    swizzledSel,
                    method_getImplementation(originalMethod),
                    method_getTypeEncoding(originalMethod)
                )
            } else {
                method_exchangeImplementations(originalMethod, swizzledMethod)
            }
        }
    }

    private static func isAttachableProvider(_ provider: NSItemProvider) -> Bool {
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) { return true }
        if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) { return true }
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) { return true }
        return provider.registeredTypeIdentifiers.contains { id in
            guard let t = UTType(id) else { return false }
            return t.conforms(to: .content)
                && !t.conforms(to: .plainText)
                && !t.conforms(to: .utf8PlainText)
                && !t.conforms(to: .utf16PlainText)
                && !t.conforms(to: .url)
                && !t.conforms(to: .rtf)
                && !t.conforms(to: .html)
        }
    }

    private static func isSvgType(_ utType: UTType?) -> Bool {
        guard let t = utType else { return false }
        return t == .svg || t.conforms(to: .svg)
    }

    private func handleProviders(_ providers: [NSItemProvider], source: String) {
        for provider in providers {
            let isSvg = provider.hasItemConformingToTypeIdentifier(UTType.svg.identifier)
            if !isSvg && provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                let suggested = provider.suggestedName
                // Prefer file representation so huge images stay disk-backed until checked/downscaled.
                provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] url, _ in
                    guard let self = self else { return }
                    if let url = url {
                        self.emitImageAtURL(url, suggestedName: suggested, source: source)
                        return
                    }
                    provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] data, _ in
                        guard let self = self, let data = data, !data.isEmpty else { return }
                        self.emitImageData(data, suggestedName: suggested, source: source)
                    }
                }
                continue
            }

            let preferredType = provider.registeredTypeIdentifiers.first { id in
                guard let t = UTType(id) else { return false }
                return t != .fileURL
                    && t != .url
                    && !t.conforms(to: .plainText)
                    && !t.conforms(to: .utf8PlainText)
                    && !t.conforms(to: .utf16PlainText)
                    && (t.conforms(to: .data) || t.conforms(to: .content))
            }
            let fallbackConcreteType = provider.registeredTypeIdentifiers.first { id in
                guard let t = UTType(id) else { return false }
                return t != .fileURL && t != .url && (t.conforms(to: .data) || t.conforms(to: .content))
            }
            let targetType: String
            if let preferredType = preferredType {
                targetType = preferredType
            } else if let fallbackConcreteType = fallbackConcreteType {
                targetType = fallbackConcreteType
            } else if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
                targetType = UTType.pdf.identifier
            } else if provider.hasItemConformingToTypeIdentifier(UTType.item.identifier) {
                targetType = UTType.item.identifier
            } else {
                continue
            }

            let suggested = provider.suggestedName
            provider.loadFileRepresentation(forTypeIdentifier: targetType) { [weak self] url, _ in
                guard let self = self, let url = url else { return }
                self.emitFileAtURL(url, suggestedName: suggested, source: source)
            }
        }
    }

    private func emitFileAtURL(_ url: URL, suggestedName: String?, source: String) {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .fileSizeKey]),
              values.isRegularFile == true,
              values.isDirectory != true else {
            emitError(reason: "unsupported", kind: "file")
            return
        }
        let size = values.fileSize ?? 0
        guard size > 0 else { return }

        let ext = url.pathExtension.lowercased()
        let utType = ext.isEmpty ? nil : UTType(filenameExtension: ext)
        if let utType = utType, utType.conforms(to: .image), !Self.isSvgType(utType) {
            emitImageAtURL(url, suggestedName: suggestedName ?? url.lastPathComponent, source: source)
            return
        }
        guard size <= Self.maxBytes else {
            emitError(reason: "too_large", kind: "file")
            return
        }

        let rawName = (suggestedName?.isEmpty == false ? suggestedName! : url.lastPathComponent)
        var safeName = Self.sanitizeFilename(rawName, fallback: "file")
        let urlExt = url.pathExtension.trimmingCharacters(in: .whitespacesAndNewlines)
        if !urlExt.isEmpty && (safeName as NSString).pathExtension.isEmpty {
            let safeExt = Self.sanitizeFilename(urlExt, fallback: "")
            if !safeExt.isEmpty {
                safeName += ".\\(safeExt)"
            }
        }
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("\\(Self.tempPrefix)\\(UUID().uuidString)-\\(safeName)")
        do {
            try FileManager.default.copyItem(at: url, to: dest)
        } catch {
            return
        }
        let mime = utType?.preferredMIMEType ?? "application/octet-stream"
        emitMedia(kind: "file", uri: dest.absoluteString, name: safeName, mimeType: mime, source: source)
    }

    private func emitImageAtURL(_ url: URL, suggestedName: String?, source: String) {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .fileSizeKey]),
              values.isRegularFile == true,
              values.isDirectory != true else {
            emitError(reason: "unsupported", kind: "image")
            return
        }
        let size = values.fileSize ?? 0
        guard size > 0 else { return }

        if size <= Self.maxBytes,
           let handle = try? FileHandle(forReadingFrom: url) {
            let header = (try? handle.read(upToCount: 12)) ?? Data()
            try? handle.close()
            if let (ext, mime) = Self.sniffWebImageFormat(header) {
                let baseName = Self.makeImageFilename(suggestedName: suggestedName ?? url.lastPathComponent, ext: ext, source: source)
                let dest = FileManager.default.temporaryDirectory
                    .appendingPathComponent("\\(Self.tempPrefix)\\(UUID().uuidString).\\(ext)")
                do {
                    try FileManager.default.copyItem(at: url, to: dest)
                    emitMedia(kind: "image", uri: dest.absoluteString, name: baseName, mimeType: mime, source: source)
                    return
                } catch {}
            }
        }

        // Downsample disk-backed HEIC/TIFF/oversized images without decoding full raw bitmaps into RAM.
        guard let imgSource = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            emitError(reason: "unsupported", kind: "image")
            return
        }
        emitDownscaledImageSource(imgSource, suggestedName: suggestedName ?? url.lastPathComponent, source: source)
    }

    private func emitDownscaledImageSource(_ imgSource: CGImageSource, suggestedName: String?, source: String) {
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: Self.maxImagePixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(imgSource, 0, opts as CFDictionary) else {
            emitError(reason: "unsupported", kind: "image")
            return
        }
        emitUIImage(UIImage(cgImage: cgImage), suggestedName: suggestedName, source: source)
    }

    private func emitUIImage(_ image: UIImage, suggestedName: String?, source: String) {
        let pixelW = image.size.width * image.scale
        let pixelH = image.size.height * image.scale
        let maxSide = max(pixelW, pixelH)
        let targetImage: UIImage
        if maxSide > CGFloat(Self.maxImagePixelSize), maxSide > 0 {
            let ratio = CGFloat(Self.maxImagePixelSize) / maxSide
            let targetSize = CGSize(
                width: max(1, (pixelW * ratio).rounded()),
                height: max(1, (pixelH * ratio).rounded())
            )
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
            targetImage = renderer.image { _ in
                image.draw(in: CGRect(origin: .zero, size: targetSize))
            }
        } else {
            targetImage = image
        }
        guard let data = targetImage.jpegData(compressionQuality: 0.82), data.count <= Self.maxBytes else {
            emitError(reason: "too_large", kind: "image")
            return
        }
        writeAndEmitImage(data: data, ext: "jpg", mime: "image/jpeg", suggestedName: suggestedName, source: source)
    }

    private func emitImageData(_ data: Data, suggestedName: String?, source: String) {
        if let (ext, mime) = Self.sniffWebImageFormat(data), data.count <= Self.maxBytes {
            writeAndEmitImage(data: data, ext: ext, mime: mime, suggestedName: suggestedName, source: source)
            return
        }
        guard let imgSource = CGImageSourceCreateWithData(data as CFData, nil) else {
            emitError(reason: "unsupported", kind: "image")
            return
        }
        emitDownscaledImageSource(imgSource, suggestedName: suggestedName, source: source)
    }

    private static func makeImageFilename(suggestedName: String?, ext: String, source: String) -> String {
        if let suggested = suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines), !suggested.isEmpty {
            let stripped = (suggested as NSString).deletingPathExtension
            return sanitizeFilename(stripped, fallback: "image") + "." + ext
        }
        return "\\(source)-\\(Int(Date().timeIntervalSince1970)).\\(ext)"
    }

    private func writeAndEmitImage(data: Data, ext: String, mime: String, suggestedName: String?, source: String) {
        let baseName = Self.makeImageFilename(suggestedName: suggestedName, ext: ext, source: source)
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("\\(Self.tempPrefix)\\(UUID().uuidString).\\(ext)")
        do {
            try data.write(to: dest, options: .atomic)
        } catch {
            return
        }
        emitMedia(kind: "image", uri: dest.absoluteString, name: baseName, mimeType: mime, source: source)
    }

    private static func sniffWebImageFormat(_ data: Data) -> (String, String)? {
        guard data.count >= 12 else { return nil }
        let bytes = [UInt8](data.prefix(12))
        if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 {
            return ("png", "image/png")
        }
        if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
            return ("jpg", "image/jpeg")
        }
        if bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x38 {
            return ("gif", "image/gif")
        }
        if bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
            && bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50 {
            return ("webp", "image/webp")
        }
        return nil
    }

    private static func sanitizeFilename(_ raw: String, fallback: String) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\\\", with: "_")
            .replacingOccurrences(of: "..", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? fallback : String(cleaned.prefix(120))
    }

    private static func cleanupStaleTempFiles() {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory
        guard let items = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: .skipsHiddenFiles
        ) else { return }
        let cutoff = Date().addingTimeInterval(-3600)
        for item in items where item.lastPathComponent.hasPrefix(tempPrefix) {
            if let values = try? item.resourceValues(forKeys: [.contentModificationDateKey]),
               let modified = values.contentModificationDate,
               modified < cutoff {
                try? fm.removeItem(at: item)
            }
        }
    }

    private func emitDropActive(_ active: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasListeners else { return }
            self.sendEvent(withName: "hermesMediaDropActive", body: ["active": active])
        }
    }

    private func emitError(reason: String, kind: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasListeners else { return }
            self.sendEvent(withName: "hermesMediaError", body: [
                "reason": reason,
                "kind": kind,
            ])
        }
    }

    private func emitMedia(kind: String, uri: String, name: String, mimeType: String, source: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasListeners else { return }
            self.sendEvent(withName: "hermesMediaReceived", body: [
                "kind": kind,
                "uri": uri,
                "name": name,
                "mimeType": mimeType,
                "source": source,
            ])
        }
    }
}

extension UITextView {
    @objc
    fileprivate func hermes_canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.paste(_:)),
           isEditable,
           HermesMediaInputBridge.isPasteInterceptionActive(),
           HermesMediaInputBridge.pasteboardHasAttachableMedia() {
            return true
        }
        return hermes_canPerformAction(action, withSender: sender)
    }

    @objc
    fileprivate func hermes_paste(_ sender: Any?) {
        if isEditable,
           HermesMediaInputBridge.isPasteInterceptionActive(),
           let bridge = HermesMediaInputBridge.currentBridge(),
           bridge.tryHandlePasteboard() {
            return
        }
        hermes_paste(sender)
    }
}
`

const OBJC_CODE = `#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(HermesMediaInput, RCTEventEmitter)

RCT_EXTERN_METHOD(setEnabled:(BOOL)enabled)

@end
`

module.exports = function withHermesMediaInput(config) {
  return withXcodeProject(config, (mod) => {
    const pbxProject = mod.modResults
    const platformRoot = mod.modRequest.platformProjectRoot
    const projectName = mod.modRequest.projectName || 'HermesConnect'

    const mainDir = path.join(platformRoot, projectName)
    fs.mkdirSync(mainDir, { recursive: true })
    fs.writeFileSync(path.join(mainDir, 'HermesMediaInputBridge.swift'), SWIFT_CODE)
    fs.writeFileSync(path.join(mainDir, 'HermesMediaInputBridge.m'), OBJC_CODE)

    const mainTarget = pbxProject.getFirstTarget()
    const mainGroupKey =
      pbxProject.findPBXGroupKey({ name: projectName }) ||
      pbxProject.findPBXGroupKey({ path: projectName })

    pbxProject.addSourceFile(
      `${projectName}/HermesMediaInputBridge.swift`,
      { target: mainTarget.uuid },
      mainGroupKey,
    )
    pbxProject.addSourceFile(
      `${projectName}/HermesMediaInputBridge.m`,
      { target: mainTarget.uuid },
      mainGroupKey,
    )

    return mod
  })
}
