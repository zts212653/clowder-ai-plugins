import Foundation

/// Wire and host limits for a single message send, mirrored from `mobile-gateway/src/http/send-images.ts`
/// and `constants.ts` so the phone validates before enqueueing and never loops on a guaranteed 400/413.
public enum SendLimits {
    /// Maximum pictures per message (`SEND_IMAGES_MAX`).
    public static let maxImages = 4
    /// Maximum non-image files per message (`SEND_FILES_MAX`).
    public static let maxFiles = 4
    /// Maximum combined images + files per message (`SEND_TOTAL_ATTACHMENTS_MAX`).
    public static let maxTotalAttachments = 5
    /// Maximum raw size of a single picture or file (`SEND_IMAGE_MAX_BYTES`: 10 MiB).
    public static let maxAttachmentBytes = 10 * 1024 * 1024
    /// Maximum JSON request body size accepted by `POST /v1/conversations/:id/messages` (`SEND_BODY_MAX_BYTES`: 60 MiB).
    public static let maxRequestBodyBytes = 60 * 1024 * 1024
    /// Maximum UTF-16 code units in `quote.text` (`SEND_QUOTE_MAX_CHARS` / host `CONTEXT_ATTACHMENT_QUOTE_MAX_LENGTH`).
    public static let maxQuoteUTF16Units = 20_000

    /// Shared wire JSON encoder used by both `GatewayClient` and pre-send size validation.
    /// Disables `/` escaping so base64 data (`A-Z`, `a-z`, `0-9`, `+`, `/`, `=`) encodes at exact 1:1 byte length
    /// instead of expanding `/` into `\/` (which could nearly double binary payloads like white/high-byte images).
    public static func makeWireEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return encoder
    }

    /// Exact base64 character count for `rawBytes` bytes.
    public static func base64EncodedLength(_ rawBytes: Int) -> Int {
        guard rawBytes > 0 else { return 0 }
        return ((rawBytes + 2) / 3) * 4
    }

    /// Conservative upper-bound estimate of the JSON request body size (in bytes) when encoded with
    /// `makeWireEncoder()` (where base64 never escapes `/` and non-base64 text expands at most 6x for `\uXXXX`).
    public static func estimatedEncodedRequestBytes(
        text: String,
        imageByteCounts: [Int],
        fileByteCounts: [Int],
        quote: OutgoingQuote? = nil
    ) -> Int {
        var total = 2048 // clientId, draftRevision, expectTo, retry:true, JSON keys
        total += text.utf8.count * 6
        if let quote {
            total += quote.text.utf8.count * 6
                + quote.messageId.utf8.count * 6
                + (quote.senderCatId?.utf8.count ?? 0) * 6
                + 128
        }
        for n in imageByteCounts {
            total += base64EncodedLength(n) + 128
        }
        for n in fileByteCounts {
            total += base64EncodedLength(n) + 512
        }
        return total
    }

    /// Exact encoded JSON request byte count produced by `makeWireEncoder()` for `POST /v1/conversations/:id/messages`.
    public static func encodedRequestBodyBytes(
        text: String,
        images: [OutgoingImage] = [],
        files: [OutgoingFile] = [],
        quote: OutgoingQuote? = nil,
        draftRevision: Int? = nil,
        expectTo: [String]? = nil,
        retry: Bool = false
    ) -> Int? {
        let request = SendMessageRequest(
            clientId: "00000000-0000-4000-8000-000000000000",
            text: text,
            draftRevision: draftRevision,
            expectTo: expectTo,
            retry: retry ? true : nil,
            images: images.isEmpty ? nil : images,
            files: files.isEmpty ? nil : files,
            quote: quote
        )
        return try? makeWireEncoder().encode(request).count
    }

    /// Exact pre-enqueue check against `maxRequestBodyBytes` using the wire encoder for BOTH initial (`retry: false`)
    /// and retry (`retry: true`) payloads. Returns `true` if either exceeds `maxRequestBodyBytes` or fails encoding.
    public static func exactEncodedRequestExceedsLimit(
        text: String,
        images: [OutgoingImage] = [],
        files: [OutgoingFile] = [],
        quote: OutgoingQuote? = nil,
        draftRevision: Int? = nil,
        expectTo: [String]? = nil
    ) -> Bool {
        guard let initialBytes = encodedRequestBodyBytes(
            text: text,
            images: images,
            files: files,
            quote: quote,
            draftRevision: draftRevision,
            expectTo: expectTo,
            retry: false
        ), let retryBytes = encodedRequestBodyBytes(
            text: text,
            images: images,
            files: files,
            quote: quote,
            draftRevision: draftRevision,
            expectTo: expectTo,
            retry: true
        ) else {
            return true
        }
        return max(initialBytes, retryBytes) > maxRequestBodyBytes
    }

    /// True when the encoded JSON send request (initial or retry) would exceed `maxRequestBodyBytes` (60 MiB).
    /// Uses an O(1) mathematical lower/upper bound with `makeWireEncoder()` (zero base64 escaping) for instant UI
    /// responsiveness, falling back to exact wire-encoder measurement whenever close to the 60 MiB ceiling.
    public static func exceedsRequestBodyLimit(
        text: String,
        images: [OutgoingImage],
        files: [OutgoingFile],
        quote: OutgoingQuote? = nil,
        draftRevision: Int? = nil,
        expectTo: [String]? = nil
    ) -> Bool {
        let base64Sum = images.reduce(0) { $0 + base64EncodedLength($1.data.count) }
            + files.reduce(0) { $0 + base64EncodedLength($1.data.count) }
        if base64Sum > maxRequestBodyBytes { return true }

        let fileMeta = files.reduce(0) { acc, f in
            acc + f.name.utf8.count * 6 + (f.type?.utf8.count ?? 0) * 6 + 128
        }
        let imageMeta = images.reduce(0) { acc, img in
            acc + img.type.utf8.count * 6 + 64
        }
        let expectMeta = (expectTo ?? []).reduce(0) { $0 + $1.utf8.count * 6 + 8 }
        let upperBound = 2048
            + text.utf8.count * 6
            + (quote.map { $0.text.utf8.count * 6 + $0.messageId.utf8.count * 6 + ($0.senderCatId?.utf8.count ?? 0) * 6 + 128 } ?? 0)
            + expectMeta
            + base64Sum
            + imageMeta
            + fileMeta
        if upperBound <= maxRequestBodyBytes { return false }

        return exactEncodedRequestExceedsLimit(
            text: text,
            images: images,
            files: files,
            quote: quote,
            draftRevision: draftRevision,
            expectTo: expectTo
        )
    }

    /// Byte-count-only estimate overload for callers without materialized attachment structs.
    public static func exceedsRequestBodyLimit(
        text: String,
        imageByteCounts: [Int],
        fileByteCounts: [Int],
        quote: OutgoingQuote? = nil
    ) -> Bool {
        estimatedEncodedRequestBytes(
            text: text,
            imageByteCounts: imageByteCounts,
            fileByteCounts: fileByteCounts,
            quote: quote
        ) > maxRequestBodyBytes
    }

    /// Truncates `text` so `result.utf16.count <= maxUnits`, stopping cleanly on a `Character` boundary
    /// (never splitting surrogate pairs like emoji 📌 or extended grapheme clusters).
    public static func truncateQuoteUTF16(_ text: String, maxUnits: Int = maxQuoteUTF16Units) -> String {
        guard maxUnits > 0 else { return "" }
        if text.utf16.count <= maxUnits { return text }
        var units = 0
        var end = text.startIndex
        while end < text.endIndex {
            let next = text.index(after: end)
            let charUnits = text[end..<next].utf16.count
            if units + charUnits > maxUnits { break }
            units += charUnits
            end = next
        }
        return String(text[..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
