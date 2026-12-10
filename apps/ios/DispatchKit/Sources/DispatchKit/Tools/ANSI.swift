import Foundation

/// The escape codes of a terminal's output (colours, cursor moves, OSC 8 links): the shelf shows the text without them,
/// and Copy keeps them (review D11e). One linear pass; a text with no ESC comes back as it is.
public enum ANSI {
    public static func strip(_ text: String) -> String {
        guard text.utf8.contains(0x1B) else { return text }
        let u = Array(text.utf8)
        var out: [UInt8] = []
        out.reserveCapacity(u.count)
        var k = 0
        while k < u.count {
            let b = u[k]
            guard b == 0x1B else { out.append(b); k += 1; continue }
            k += 1
            guard k < u.count else { break }
            switch u[k] {
            case 0x5B:                                   // CSI: ESC [ parameters, intermediates, one final byte
                k += 1
                while k < u.count, !(0x40...0x7E).contains(u[k]) { k += 1 }
                k += 1
            case 0x5D, 0x50, 0x5F, 0x5E, 0x58:           // OSC, DCS, APC, PM, SOS: up to BEL or ESC \\
                k += 1
                while k < u.count {
                    if u[k] == 0x07 { k += 1; break }
                    if u[k] == 0x1B, k + 1 < u.count, u[k + 1] == 0x5C { k += 2; break }
                    k += 1
                }
            default:                                     // a two-byte code (ESC 7, ESC =, ESC ( B ...)
                if (0x20...0x2F).contains(u[k]) { k += 1 }
                k += 1
            }
        }
        return String(decoding: out, as: UTF8.self)
    }
}
