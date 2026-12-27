#include <windows.h>
#include <dwrite_1.h>
#include <wrl/client.h>
#include <iostream>
#include <set>
#include <string>

using Microsoft::WRL::ComPtr;

// Use the stable English family name when present, otherwise the first localized name.
std::string familyName(IDWriteFontFamily* family) {
    ComPtr<IDWriteLocalizedStrings> names;
    if (FAILED(family->GetFamilyNames(&names))) return {};
    UINT32 index = 0, length = 0;
    BOOL found = FALSE;
    if (FAILED(names->FindLocaleName(L"en-us", &index, &found)) || !found) index = 0;
    if (FAILED(names->GetStringLength(index, &length)) || !length || length > 160) return {};
    std::wstring name(length + 1, L'\0');
    if (FAILED(names->GetString(index, name.data(), length + 1))) return {};
    std::string bytes(length * 4, '\0');
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, name.data(), length,
        bytes.data(), static_cast<int>(bytes.size()), nullptr, nullptr);
    if (!size) return {};
    bytes.resize(size);
    for (unsigned char c : bytes) if (c < 32 || c == '"' || c == '\\') return {};
    return bytes;
}

int main() {
    ComPtr<IDWriteFactory> factory;
    ComPtr<IDWriteFontCollection> collection;
    if (FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
        reinterpret_cast<IUnknown**>(factory.GetAddressOf()))) ||
        FAILED(factory->GetSystemFontCollection(&collection, TRUE))) return 1;

    bool first = true;
    std::cout << '[';
    for (UINT32 i = 0; i < collection->GetFontFamilyCount(); ++i) {
        ComPtr<IDWriteFontFamily> family;
        if (FAILED(collection->GetFontFamily(i, &family))) return 1;
        const auto name = familyName(family.Get());
        if (name.empty()) continue;
        bool mono = true;
        std::set<int> weights;
        for (UINT32 j = 0; j < family->GetFontCount(); ++j) {
            ComPtr<IDWriteFont> font;
            ComPtr<IDWriteFont1> detail;
            if (FAILED(family->GetFont(j, &font)) || FAILED(font.As(&detail))) return 1;
            mono = mono && detail->IsMonospacedFont();
            weights.insert(font->GetWeight());
        }
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"family\":\"" << name << "\",\"monospace\":" << (mono ? "true" : "false")
                  << ",\"weights\":[";
        for (auto weight : weights) {
            if (weight != *weights.begin()) std::cout << ',';
            std::cout << weight;
        }
        std::cout << "]}";
    }
    std::cout << ']';
    return std::cout.good() ? 0 : 1;
}
