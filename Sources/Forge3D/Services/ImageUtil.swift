import AppKit
import Foundation

enum ImageUtil {
    /// Downscales so the longest side is at most `maxSide`, flattens onto white
    /// (transparent PNGs otherwise become black), and returns JPEG data.
    static func jpegData(from url: URL, maxSide: CGFloat = 1024, quality: CGFloat = 0.9) -> Data? {
        guard let image = NSImage(contentsOf: url) else { return nil }
        return jpegData(from: image, maxSide: maxSide, quality: quality)
    }

    static func jpegData(from image: NSImage, maxSide: CGFloat = 1024, quality: CGFloat = 0.9) -> Data? {
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        let w = CGFloat(cg.width), h = CGFloat(cg.height)
        let scale = min(1, maxSide / max(w, h))
        let size = CGSize(width: (w * scale).rounded(), height: (h * scale).rounded())
        guard let ctx = CGContext(data: nil, width: Int(size.width), height: Int(size.height),
                                  bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fill(CGRect(origin: .zero, size: size))
        ctx.interpolationQuality = .high
        ctx.draw(cg, in: CGRect(origin: .zero, size: size))
        guard let out = ctx.makeImage() else { return nil }
        let rep = NSBitmapImageRep(cgImage: out)
        return rep.representation(using: .jpeg, properties: [.compressionFactor: quality])
    }

    static func dataURI(jpeg: Data) -> String {
        "data:image/jpeg;base64," + jpeg.base64EncodedString()
    }
}
