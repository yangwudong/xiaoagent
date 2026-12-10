// Renders the XiaoAgent logo (gradient rounded square + 5 waveform bars, same as the web favicon)
// into an .iconset; iconutil turns it into AppIcon.icns. Usage: swift make-icon.swift <out.iconset>
import AppKit

let out = CommandLine.arguments[1]
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)

func render(_ px: Int) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let s = CGFloat(px)
    let inset = s * 0.1 // macOS icon grid margin
    let rect = NSRect(x: inset, y: inset, width: s - 2 * inset, height: s - 2 * inset)
    let path = NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.225, yRadius: rect.width * 0.225)
    NSGradient(colors: [NSColor(srgbRed: 0x63 / 255, green: 0x66 / 255, blue: 0xf1 / 255, alpha: 1),
                        NSColor(srgbRed: 0xa8 / 255, green: 0x55 / 255, blue: 0xf7 / 255, alpha: 1)])!
        .draw(in: path, angle: -45)
    // bars from the 32×32 favicon: x = 9,13,17,21,25 ; heights 6,14,8,12,4 centered at y=16
    let unit = rect.width / 32
    NSColor.white.setStroke()
    for (x, h) in [(9.0, 6.0), (13, 14), (17, 8), (21, 12), (25, 4)] {
        let p = NSBezierPath()
        p.lineWidth = 2.6 * unit
        p.lineCapStyle = .round
        p.move(to: NSPoint(x: rect.minX + x * unit, y: rect.minY + (16 - h / 2) * unit))
        p.line(to: NSPoint(x: rect.minX + x * unit, y: rect.minY + (16 + h / 2) * unit))
        p.stroke()
    }
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for base in [16, 32, 128, 256, 512] {
    try! render(base).write(to: URL(fileURLWithPath: "\(out)/icon_\(base)x\(base).png"))
    try! render(base * 2).write(to: URL(fileURLWithPath: "\(out)/icon_\(base)x\(base)@2x.png"))
}
