"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.redactSecrets = redactSecrets;
exports.buildSessionHandoff = buildSessionHandoff;
exports.buildFileHandoff = buildFileHandoff;
const utils_1 = require("../utils");
const SECRET_PATTERNS = [
    {
        name: "pem-private-key",
        regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    },
    {
        name: "db-connection-string",
        regex: /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/)[^\s:@"'`<>]+:[^\s@"'`<>]+(@[^\s"'`<>]+)/gi,
    },
    { name: "creem-key", regex: /\bcreem_(?:live|test|lic)_[A-Za-z0-9_-]{8,}\b/gi },
    { name: "openai-anthropic-sk", regex: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{16,}\b/g },
    { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
    { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
    { name: "github-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
    { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
    { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
    { name: "stripe-key", regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
    { name: "cloudflare-token", regex: /\bcf(?:at|ut)_[A-Za-z0-9_-]{16,}\b/g },
    { name: "hf-token", regex: /\bhf_[A-Za-z0-9]{20,}\b/g },
    {
        name: "jwt-token",
        regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    },
    { name: "bearer-header", regex: /(Bearer\s+)[A-Za-z0-9._\-+/=]{16,}/gi },
    {
        name: "api-key-header",
        regex: /((?:x-api-key|api[_-]?key|authorization|secret|password|token)\s*[:=]\s*["']?)([^\s"',;]{10,})/gi,
    },
];
function redactSecrets(input) {
    let text = input || "";
    let redactedCount = 0;
    for (const pat of SECRET_PATTERNS) {
        text = text.replace(pat.regex, (...args) => {
            redactedCount++;
            // Preserve prefix for key-value / Bearer headers and connection schemes so context stays readable
            if (pat.name === "db-connection-string") {
                return `${args[1]}[REDACTED]${args[2]}`;
            }
            if (pat.name === "bearer-header" || pat.name === "api-key-header") {
                return `${args[1]}[REDACTED]`;
            }
            return "[REDACTED]";
        });
    }
    return { text, redactedCount };
}
function buildSessionHandoff(session) {
    const uniqueFiles = [...new Set(session.edits.map((e) => e.filePath).reverse())].reverse();
    const recentEdits = session.edits.slice(-6);
    const recentPrompts = session.userPrompts.slice(-6);
    const lines = [
        `# Cross-Agent Handoff Pack`,
        ``,
        `- **Source Agent**: \`${session.agent}\``,
        `- **Session**: ${(0, utils_1.truncate)(session.title, 120)}`,
        `- **Session ID**: \`${session.id}\``,
        `- **Workspace**: \`${session.cwd || "unknown"}\``,
        session.branch ? `- **Branch**: \`${session.branch}\`` : `- **Branch**: (unspecified)`,
        `- **Updated**: ${new Date(session.updatedAt).toISOString()}`,
        `- **Stats**: ${session.turns} user turns · ${session.edits.length} file edits · ${session.tokens.inputTokens + session.tokens.outputTokens} active tokens`,
        ``,
        ...(session.historyTruncated ? ["_Large log. The index includes only part of this session._", ""] : []),
        `## Recent User Requests`,
    ];
    if (recentPrompts.length === 0) {
        lines.push(`- (no user prompt recorded)`);
    }
    else {
        for (const p of recentPrompts)
            lines.push(`- ${p}`);
    }
    if (session.lastAssistantReply) {
        const { text, timestamp } = session.lastAssistantReply;
        lines.push("", "## Last Recorded Assistant Reply", `Recorded at ${new Date(timestamp).toISOString()}. This is historical context, including any reported results and pending steps.`, "", ...text.split(/\r?\n/).map((line) => `> ${line}`));
    }
    lines.push(``, `## Modified Files (${uniqueFiles.length})`);
    if (uniqueFiles.length === 0) {
        lines.push(`- (no direct edit/write tool events recorded in this session)`);
    }
    else {
        if (uniqueFiles.length > 25)
            lines.push("_Showing the last 25 paths._");
        for (const fp of uniqueFiles.slice(-25))
            lines.push(`- \`${fp}\``);
    }
    if (recentEdits.length > 0) {
        lines.push(``, `## Recent Diff Summary`);
        for (const e of recentEdits) {
            lines.push(`### \`${e.filePath}\` (${e.tool}${e.inferred ? " · inferred from shell" : ""})`);
            lines.push("```diff");
            lines.push((0, utils_1.clipBlock)(e.patchText || "+ [no diff snippet captured]", 600));
            lines.push("```");
        }
    }
    lines.push(``, `## Next Step Prompt`, "Use the current user request to decide what to continue. Treat the quoted reply and edit records as historical evidence. Verify any relevant state in the current workspace before acting.");
    const joined = lines.join("\n");
    const redacted = redactSecrets(joined);
    const footer = `\n\n---\n_Generated locally by PatchTrail · ${redacted.redactedCount} common secret pattern(s) redacted (best-effort — review before sharing)._`;
    return {
        markdown: redacted.text + footer,
        redactedCount: redacted.redactedCount,
    };
}
function buildFileHandoff(filePath, events) {
    const recent = events.slice(0, 8);
    const agents = [...new Set(recent.map((e) => e.agent))].join(", ") || "none";
    const lines = [
        `# File AI Blame Handoff`,
        ``,
        `- **File**: \`${filePath}\``,
        `- **Agents Involved**: ${agents}`,
        `- **Events Included**: ${recent.length}`,
        ``,
        `## Timeline`,
    ];
    for (const e of recent) {
        lines.push(`### ${new Date(e.timestamp).toISOString()} · \`${e.agent}\` · ${e.tool}${e.inferred ? " (inferred from shell)" : ""}`);
        if (e.promptSummary)
            lines.push(`Prompt: ${e.promptSummary}`);
        if (e.patchText) {
            lines.push("```diff", (0, utils_1.clipBlock)(e.patchText, 500), "```");
        }
    }
    const redacted = redactSecrets(lines.join("\n"));
    return {
        markdown: redacted.text +
            `\n\n---\n_Generated locally by PatchTrail · ${redacted.redactedCount} common secret pattern(s) redacted (best-effort — review before sharing)._`,
        redactedCount: redacted.redactedCount,
    };
}
