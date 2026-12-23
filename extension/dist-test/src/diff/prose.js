"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isProseFile = isProseFile;
exports.extractBeforeAfter = extractBeforeAfter;
exports.tokenizeProse = tokenizeProse;
exports.countProseUnits = countProseUnits;
exports.computeProseDiff = computeProseDiff;
const PROSE_EXTENSIONS = new Set([
    ".md",
    ".markdown",
    ".mdx",
    ".txt",
    ".rst",
    ".adoc",
    ".org",
    ".tex",
    ".prompt",
]);
const TOKEN_RE = /([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3000-\u303f\uff00-\uffef]|[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*|\r?\n|[ \t]+|[^\s])/g;
const UNIT_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]|[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*/g;
function isProseFile(filePath) {
    const norm = String(filePath || "").trim().replace(/\\/g, "/");
    const base = norm.slice(norm.lastIndexOf("/") + 1);
    const dot = base.lastIndexOf(".");
    if (dot < 0)
        return false;
    return PROSE_EXTENSIONS.has(base.slice(dot).toLowerCase());
}
function extractBeforeAfter(beforeSnippet, afterSnippet, patchText) {
    const bRaw = String(beforeSnippet ?? "");
    const aRaw = String(afterSnippet ?? "");
    if (bRaw.length > 0 || aRaw.length > 0) {
        return { before: bRaw, after: aRaw };
    }
    const patch = String(patchText ?? "");
    if (!patch.trim())
        return { before: "", after: "" };
    const rawLines = patch.split(/\r?\n/);
    const contentLines = rawLines.filter((line) => {
        if (!line)
            return false;
        if (/^(@@|\*\*\*|---\s|\+\+\+\s|diff --git|index )/i.test(line))
            return false;
        if (/^\+\s*\[(exec:write|no diff snippet captured)\]/i.test(line))
            return false;
        if (line.startsWith("… [truncated]"))
            return false;
        return true;
    });
    const changeLines = contentLines.filter((l) => l.startsWith("+") || l.startsWith("-"));
    const hasPreviewSpacer = changeLines.length > 0 &&
        changeLines.every((l) => l.length === 1 || l[1] === " ");
    const beforeLines = [];
    const afterLines = [];
    for (const line of contentLines) {
        if (line.startsWith("-")) {
            const stripped = hasPreviewSpacer && line[1] === " " ? line.slice(2) : line.slice(1);
            beforeLines.push(stripped);
        }
        else if (line.startsWith("+")) {
            const stripped = hasPreviewSpacer && line[1] === " " ? line.slice(2) : line.slice(1);
            afterLines.push(stripped);
        }
        else if (line.startsWith(" ")) {
            const stripped = line.slice(1);
            beforeLines.push(stripped);
            afterLines.push(stripped);
        }
        else {
            beforeLines.push(line);
            afterLines.push(line);
        }
    }
    return {
        before: beforeLines.join("\n"),
        after: afterLines.join("\n"),
    };
}
function tokenizeProse(text) {
    if (!text)
        return [];
    return text.match(TOKEN_RE) ?? [];
}
function countProseUnits(text) {
    if (!text)
        return 0;
    const matches = text.match(UNIT_RE);
    if (matches && matches.length > 0)
        return matches.length;
    return text.replace(/\s+/g, "").length;
}
function pushSegment(out, kind, text) {
    if (!text)
        return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) {
        last.text += text;
    }
    else {
        out.push({ kind, text });
    }
}
function computeProseDiff(before, after) {
    const bStr = String(before ?? "");
    const aStr = String(after ?? "");
    if (bStr === aStr) {
        return {
            segments: bStr ? [{ kind: "eq", text: bStr }] : [],
            changedBlocks: 0,
            removedUnits: 0,
            addedUnits: 0,
            isFullCreate: false,
            isFullDelete: false,
            hasDiff: false,
        };
    }
    if (bStr.trim() === "" && aStr.trim() !== "") {
        return {
            segments: [{ kind: "add", text: aStr }],
            changedBlocks: 1,
            removedUnits: 0,
            addedUnits: countProseUnits(aStr),
            isFullCreate: true,
            isFullDelete: false,
            hasDiff: true,
        };
    }
    if (aStr.trim() === "" && bStr.trim() !== "") {
        return {
            segments: [{ kind: "del", text: bStr }],
            changedBlocks: 1,
            removedUnits: countProseUnits(bStr),
            addedUnits: 0,
            isFullCreate: false,
            isFullDelete: true,
            hasDiff: true,
        };
    }
    const a = tokenizeProse(bStr);
    const b = tokenizeProse(aStr);
    let prefix = 0;
    const minLen = Math.min(a.length, b.length);
    while (prefix < minLen && a[prefix] === b[prefix])
        prefix++;
    let suffix = 0;
    while (suffix < a.length - prefix &&
        suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
        suffix++;
    }
    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);
    const m = midA.length;
    const n = midB.length;
    const segments = [];
    if (prefix > 0)
        pushSegment(segments, "eq", a.slice(0, prefix).join(""));
    if (m === 0 && n > 0) {
        pushSegment(segments, "add", midB.join(""));
    }
    else if (n === 0 && m > 0) {
        pushSegment(segments, "del", midA.join(""));
    }
    else if (m > 0 && n > 0) {
        if (m * n <= 160_000) {
            const cols = n + 1;
            const dp = new Int32Array((m + 1) * cols);
            for (let i = m - 1; i >= 0; i--) {
                const rowOff = i * cols;
                const nextRowOff = (i + 1) * cols;
                const tokA = midA[i];
                for (let j = n - 1; j >= 0; j--) {
                    if (tokA === midB[j]) {
                        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
                    }
                    else {
                        const down = dp[nextRowOff + j];
                        const right = dp[rowOff + j + 1];
                        dp[rowOff + j] = down >= right ? down : right;
                    }
                }
            }
            let i = 0;
            let j = 0;
            while (i < m && j < n) {
                if (midA[i] === midB[j]) {
                    pushSegment(segments, "eq", midA[i]);
                    i++;
                    j++;
                }
                else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
                    pushSegment(segments, "del", midA[i]);
                    i++;
                }
                else {
                    pushSegment(segments, "add", midB[j]);
                    j++;
                }
            }
            while (i < m) {
                pushSegment(segments, "del", midA[i]);
                i++;
            }
            while (j < n) {
                pushSegment(segments, "add", midB[j]);
                j++;
            }
        }
        else {
            pushSegment(segments, "del", midA.join(""));
            pushSegment(segments, "add", midB.join(""));
        }
    }
    if (suffix > 0)
        pushSegment(segments, "eq", a.slice(a.length - suffix).join(""));
    let changedBlocks = 0;
    let removedUnits = 0;
    let addedUnits = 0;
    let inChangeBlock = false;
    for (const seg of segments) {
        if (seg.kind === "eq") {
            inChangeBlock = false;
        }
        else {
            if (!inChangeBlock) {
                changedBlocks++;
                inChangeBlock = true;
            }
            if (seg.kind === "del")
                removedUnits += countProseUnits(seg.text);
            else
                addedUnits += countProseUnits(seg.text);
        }
    }
    return {
        segments,
        changedBlocks,
        removedUnits,
        addedUnits,
        isFullCreate: false,
        isFullDelete: false,
        hasDiff: changedBlocks > 0,
    };
}
