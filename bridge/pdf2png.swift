// Renders the first pages of a PDF to PNG files using macOS's built-in
// CoreGraphics, so Codex (which accepts images, not PDFs) can read them.
//
//   pdf2png <input.pdf> <output-dir> [max-pages=4] [dpi=200]
//
// Prints "<rendered> <total>" on success. Compiled on first use by bridge/codex-bridge.js.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: pdf2png <input.pdf> <output-dir> [max-pages] [dpi]") }
let maxPages = args.count > 3 ? max(1, Int(args[3]) ?? 4) : 4
let dpi = args.count > 4 ? CGFloat(Double(args[4]) ?? 200) : 200
let scale = dpi / 72.0
// Keep the long edge within what vision models use without downscaling heavily.
let maxEdge: CGFloat = 2400

guard let doc = CGPDFDocument(URL(fileURLWithPath: args[1]) as CFURL) else { fail("cannot open PDF") }
if doc.isEncrypted && !doc.unlockWithPassword("") { fail("PDF is password protected") }
let total = doc.numberOfPages
guard total > 0 else { fail("PDF has no pages") }

var rendered = 0
for index in 1...min(total, maxPages) {
    guard let page = doc.page(at: index) else { continue }
    let box = page.getBoxRect(.cropBox)
    let rotated = page.rotationAngle % 180 != 0
    let pageW = rotated ? box.height : box.width
    let pageH = rotated ? box.width : box.height
    let s = min(scale, maxEdge / max(pageW, pageH))
    let width = Int((pageW * s).rounded()), height = Int((pageH * s).rounded())

    guard let ctx = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { fail("cannot allocate page \(index)") }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    ctx.interpolationQuality = .high
    ctx.scaleBy(x: s, y: s)
    ctx.concatenate(page.getDrawingTransform(.cropBox, rect: CGRect(x: 0, y: 0, width: pageW, height: pageH), rotate: 0, preserveAspectRatio: true))
    ctx.drawPDFPage(page)

    guard let image = ctx.makeImage() else { fail("cannot render page \(index)") }
    let out = URL(fileURLWithPath: args[2]).appendingPathComponent("page-\(index).png")
    guard let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fail("cannot write \(out.path)")
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { fail("cannot write \(out.path)") }
    rendered += 1
}
print("\(rendered) \(total)")
