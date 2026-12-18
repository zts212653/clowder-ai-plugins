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

    /// Exact base64 character count for `rawBytes` bytes.
    public static func base64EncodedLength(_ rawBytes: Int) -> Int {
        guard rawBytes > 0 else { return 0 }
        return ((rawBytes + 2) / 3) * 4
    }

    /// Conservative upper-bound estimate of the JSON request body size (in bytes) for a send.
    /// Keeps a 64 KiB margin below `maxRequestBodyBytes` for JSON escaping, metadata and headers.
    public static func estimatedEncodedRequestBytes(
        text: String,
        imageByteCounts: [Int],
        fileByteCounts: [Int],
        quote: OutgoingQuote? = nil
    ) -> Int {
        var total = 2048 // clientId, draftRevision, expectTo, JSON keys
        total += text.utf8.count * 2 // worst-case JSON escaping margin for short/long text
        if let quote {
            total += quote.text.utf8.count * 2 + quote.messageId.utf8.count + (quote.senderCatId?.utf8.count ?? 0) + 128
        }
        for n in imageByteCounts {
            total += base64EncodedLength(n) + 128
        }
        for n in fileByteCounts {
            total += base64EncodedLength(n) + 512
        }
        return total
    }

    /// True when the encoded JSON send request would exceed `maxRequestBodyBytes` (60 MiB).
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
