import { basename, extname } from "node:path";
import PostalMime from "postal-mime";
import TurndownService from "turndown";
import { countWords } from "./mime.ts";
import type { ExtractedDocument } from "./types.ts";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

function formatAddr(
  addr?: { name?: string | undefined; address?: string | undefined; group?: Array<{ name?: string | undefined; address?: string | undefined }> | undefined } | null,
): string {
  if (!addr) return "";
  if (addr.address) {
    return addr.name ? `${addr.name} <${addr.address}>` : addr.address;
  }
  if (Array.isArray(addr.group) && addr.group.length > 0) {
    return addr.group.map((g) => formatAddr(g)).filter(Boolean).join(", ");
  }
  return addr.name ?? "";
}

export async function extractEmailDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): Promise<ExtractedDocument> {
  const email = await PostalMime.parse(bytes);
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title = email.subject?.trim() || stem;
  const from = formatAddr(email.from);
  const to = (email.to ?? []).map(formatAddr).filter(Boolean);
  const cc = (email.cc ?? []).map(formatAddr).filter(Boolean);
  const attachments = (email.attachments ?? []).map((a) => a.filename).filter((x): x is string => Boolean(x));

  const headerLines = [
    `Subject: ${title}`,
    from ? `From: ${from}` : null,
    to.length > 0 ? `To: ${to.join(", ")}` : null,
    cc.length > 0 ? `Cc: ${cc.join(", ")}` : null,
    email.date ? `Date: ${email.date}` : null,
    attachments.length > 0 ? `Attachments: ${attachments.join(", ")}` : null,
  ].filter((x): x is string => x !== null);

  const bodyContent =
    email.text && email.text.trim().length > 0
      ? email.text.trim()
      : email.html
        ? turndown.turndown(email.html).trim()
        : "";

  const bodyText = `${headerLines.join("\n")}\n\n${bodyContent}`.trim();
  const emailMeta: Record<string, unknown> = {
    subject: title,
    ...(from ? { from } : {}),
    ...(to.length > 0 ? { to } : {}),
    ...(cc.length > 0 ? { cc } : {}),
    ...(email.date ? { date: email.date } : {}),
    ...(email.messageId ? { message_id: email.messageId } : {}),
    ...(attachments.length > 0 ? { attachment_names: attachments } : {}),
  };

  return {
    title,
    aliases: [],
    kind: "email",
    mime,
    ext: "eml",
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { email: emailMeta },
    formatMetadata: { email: emailMeta },
    warnings: [],
  };
}
