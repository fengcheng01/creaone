import CoreText
import Foundation

struct Family: Encodable {
    let family: String
    let monospace: Bool
    let weights: [Int]
}

// CoreText uses normalized weights, including for different instances of variable fonts.
let weightScale: [(Double, Int)] = [
    (-0.8, 100), (-0.6, 200), (-0.4, 300), (0, 400), (0.23, 500),
    (0.3, 600), (0.4, 700), (0.56, 800), (0.62, 900)
]

func describe(_ name: String) -> Family? {
    let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFamilyNameAttribute: name] as CFDictionary)
    let required = NSSet(object: kCTFontFamilyNameAttribute) as CFSet
    guard let faces = CTFontDescriptorCreateMatchingFontDescriptors(descriptor, required) as? [CTFontDescriptor],
          !faces.isEmpty else { return nil }
    var mono = true
    var weights = Set<Int>()
    for face in faces {
        let font = CTFontCreateWithFontDescriptor(face, 12, nil)
        if !CTFontGetSymbolicTraits(font).contains(.monoSpaceTrait) { mono = false }
        let traits = CTFontCopyTraits(font) as NSDictionary
        if let weight = traits[kCTFontWeightTrait] as? Double {
            weights.insert(weightScale.min { abs($0.0 - weight) < abs($1.0 - weight) }!.1)
        }
    }
    return Family(family: name, monospace: mono, weights: weights.sorted())
}

let names = CTFontManagerCopyAvailableFontFamilyNames() as! [String]
let families = names.compactMap { name in autoreleasepool { describe(name) } }
FileHandle.standardOutput.write(try JSONEncoder().encode(families))
