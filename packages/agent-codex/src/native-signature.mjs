const MARKDOWN_CONTAINER_ONLY_PREFIX_RE = /^[ \t]{0,3}(?:(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)|(?:>[ \t]*))+(?:\[[ xX]\][ \t]+)?$/u;
const MARKDOWN_LEADING_CONTAINER_RE = /^[ \t]{0,3}(?:(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)|(?:>[ \t]*))+/u;
const FENCE_RUN_RE = /(`{3,}|~{3,})/u;
const PAW_SIGNATURE_RE = /^\[([^[\]/\n]+)\/([^[\]\n]+)🐾\]$/u;
const TRAILING_PAW_SIGNATURE_RE = /`?(\[([^[\]/\n]+)\/([^[\]\n]+)🐾(?:@([^[\]\n]+))?\])`?[ \t]*$/u;
function isOwnSignatureIdentity(candidate, expected) {
    const normalizedCandidate = candidate.trim();
    const normalizedExpected = expected.trim();
    return normalizedCandidate === normalizedExpected || normalizedCandidate.endsWith(`·${normalizedExpected}`);
}
function isConfiguredOwnSignatureIdentity(candidate, expectedIdentity, expectedIdentityAliases) {
    return (isOwnSignatureIdentity(candidate, expectedIdentity) ||
        expectedIdentityAliases.some((alias) => isOwnSignatureIdentity(candidate, alias)));
}
function normalizeSignatureModel(model) {
    return model
        .normalize('NFKC')
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/gu, '');
}
function isCanonicalOwnSignature(candidateIdentity, candidateModel, candidateCatId, expectedIdentity, expectedIdentityAliases, canonicalSignature, expectedCatId) {
    if (!isConfiguredOwnSignatureIdentity(candidateIdentity, expectedIdentity, expectedIdentityAliases))
        return false;
    if (!canonicalSignature)
        return candidateCatId === undefined || candidateCatId.trim() === expectedCatId;
    const canonical = PAW_SIGNATURE_RE.exec(canonicalSignature.trim());
    const canonicalIdentity = canonical?.[1];
    const canonicalModel = canonical?.[2];
    if (!canonicalIdentity || !canonicalModel || !isOwnSignatureIdentity(canonicalIdentity, expectedIdentity)) {
        return false;
    }
    const normalizedCandidateModel = normalizeSignatureModel(candidateModel);
    const normalizedCanonicalModel = normalizeSignatureModel(canonicalModel);
    if (normalizedCandidateModel === normalizedCanonicalModel) {
        return candidateCatId === undefined || candidateCatId.trim() === expectedCatId;
    }
    return candidateCatId?.trim() === expectedCatId && normalizedCandidateModel.endsWith(normalizedCanonicalModel);
}
function isAllowedFencePrefix(prefix, openFence, isContainer) {
    if (!openFence)
        return (/^ *$/u.test(prefix) && prefix.length <= 3) || isContainer;
    if (prefix.includes('>') && isContainer)
        return true;
    if (!/^ *$/u.test(prefix))
        return false;
    if (openFence.continuationIndent === 0)
        return prefix.length <= 3;
    return prefix.length >= openFence.continuationIndent && prefix.length <= openFence.continuationIndent + 3;
}
function parseMarkdownFenceLine(line, openFence) {
    const match = FENCE_RUN_RE.exec(line);
    if (!match || match.index === undefined)
        return undefined;
    const prefix = line.slice(0, match.index);
    const isContainerPrefix = MARKDOWN_CONTAINER_ONLY_PREFIX_RE.test(prefix);
    if (!isAllowedFencePrefix(prefix, openFence, isContainerPrefix))
        return undefined;
    const run = match[0];
    const marker = run[0];
    if (marker !== '`' && marker !== '~')
        return undefined;
    return {
        marker,
        length: run.length,
        continuationIndent: isContainerPrefix ? prefix.length : 0,
        suffix: line.slice(match.index + run.length),
    };
}
function isInsideFencedCode(text, candidateIndex) {
    let openFence;
    const prefixLines = text.slice(0, candidateIndex).split(/\r?\n/);
    for (const line of prefixLines) {
        if (!openFence) {
            const opening = parseMarkdownFenceLine(line);
            if (!opening || (opening.marker === '`' && opening.suffix.includes('`')))
                continue;
            openFence = opening;
            continue;
        }
        const closing = parseMarkdownFenceLine(line, openFence);
        if (closing?.marker === openFence.marker &&
            closing.length >= openFence.length &&
            /^[ \t]*$/u.test(closing.suffix)) {
            openFence = undefined;
        }
    }
    return openFence !== undefined;
}
function isMarkdownSignatureSampleContext(text, candidateIndex) {
    const lineStart = text.lastIndexOf('\n', Math.max(0, candidateIndex - 1)) + 1;
    const linePrefix = text.slice(lineStart, candidateIndex);
    if (MARKDOWN_CONTAINER_ONLY_PREFIX_RE.test(linePrefix))
        return true;
    const leadingContainers = MARKDOWN_LEADING_CONTAINER_RE.exec(linePrefix);
    if (leadingContainers?.[0].includes('>'))
        return true;
    if (/^(?: {4,}| {0,3}\t)/u.test(linePrefix))
        return true;
    return false;
}
/**
 * Remove this cat's terminal signature from one complete Codex `agent_message`.
 * A known runtime model must match; an inherited model requires a bare signature
 * on its own unindented line. Quoted/fenced examples and teammate signatures remain content.
 */
function stripOwnTrailingTurnSignature(text, signatureIdentity, signatureIdentityAliases, canonicalSignature, catId) {
    if (!signatureIdentity)
        return { content: text };
    const match = TRAILING_PAW_SIGNATURE_RE.exec(text);
    if (!match || match.index === undefined)
        return { content: text };
    const candidateIdentity = match[2];
    const candidateModel = match[3];
    const candidateCatId = match[4];
    if (!candidateIdentity ||
        !candidateModel?.trim() ||
        !isCanonicalOwnSignature(candidateIdentity, candidateModel, candidateCatId, signatureIdentity, signatureIdentityAliases ?? [], canonicalSignature, catId)) {
        return { content: text };
    }
    if (isMarkdownSignatureSampleContext(text, match.index) || isInsideFencedCode(text, match.index)) {
        return { content: text };
    }
    if (!canonicalSignature) {
        const lineStart = text.lastIndexOf('\n', Math.max(0, match.index - 1)) + 1;
        if (match.index !== lineStart || match[0].trimEnd() !== match[1])
            return { content: text };
    }
    return {
        content: text.slice(0, match.index).trimEnd(),
        signature: match[1],
    };
}

export function createNativeSignatureFinalizer(profile) {
    const roleId = profile?.roleId;
    const identity = profile?.name;
    if (typeof roleId !== 'string' || !roleId || typeof identity !== 'string' || !identity.trim()) return;
    const aliases = Array.isArray(profile.aliases) ? profile.aliases.filter(alias => typeof alias === 'string') : [];
    const model = typeof profile.model === 'string' ? profile.model.trim() : '';
    const candidate = model ? `[${identity}/${model}🐾]` : undefined;
    const canonical = candidate && candidate.length <= 510 && PAW_SIGNATURE_RE.test(candidate) ? candidate : undefined;
    let observed;
    let output = false;
    return {
        read(text, complete) {
            output ||= text.trim().length > 0;
            if (!complete) return { content: text };
            const { content, signature } = stripOwnTrailingTurnSignature(text, identity, aliases, canonical, roleId);
            if (!signature) return { content };
            if (signature.length <= 510) observed = signature;
            return { content, removedSuffix: text.slice(content.length) };
        },
        finish() {
            if (!output || (!canonical && !observed)) return;
            output = false;
            return {
                text: `\n\n${canonical ?? observed}`,
                basis: canonical ? 'runtime_canonical' : 'provider_observed_fallback',
            };
        },
    };
}
