/**
 * Parser for ProProfs Help Desk messages forwarded into the helpdesk-mirror
 * Slack channel.
 *
 * Every forwarded message follows this template:
 *   *<https://www.proprofsdesk.com/app/v2/ticket/NNNNNN|Ticket #NNNNNN: TITLE>* *Message*
 *   <newest reply text>
 *   On <day>, <Mon> <DD>, <YYYY>, <name> wrote:
 *   <quoted history>
 *   --------------------
 *   <signature>
 *
 * Both customer messages AND support team replies come through the same
 * integration with identical Slack metadata, so we have to use content
 * patterns to tell them apart. The signature line (containing "SDK VR
 * Support") is the durable signal — it's only present on outbound replies
 * from the support team, never on customer messages.
 */

// Match the template prefix and capture ticket ID + title.
// Example: *<https://www.proprofsdesk.com/app/v2/ticket/4410456|Ticket #4410456: Sim doesn't start...>* *Message*
const TEMPLATE_RE =
  /^\*<https:\/\/www\.proprofsdesk\.com\/app\/v2\/ticket\/(\d+)\|Ticket #\1:\s*([^>]+)>\*\s*\*Message\*/;

// Match the start of an email-quoted history block. Real-world examples:
//   "On Wed, Apr 29, 2026 at 4:30 PM, Santiago Febles <a@b.com> wrote:"     (US)
//   "On Wed, 29 Apr 2026 at 16:30, Santiago Febles <a@b.com> wrote:"        (EU)
// The distinguishing feature is a line starting with "On " + abbreviated day
// name. Regular prose almost never starts a line that way, so this is a
// reliable cut-point regardless of the date format that follows.
const QUOTED_HISTORY_RE = /\nOn (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/;

// "--------------------" (signature divider for support replies)
const SIGNATURE_DIVIDER_RE = /\n-{10,}/;

// Durable support team signal — appended to every outbound reply by the
// helpdesk integration. If this changes (e.g. team renamed to "SDK Team"),
// update here.
const SUPPORT_SIGNATURE_RE = /SDK VR Support|SDK Support Team/i;

/**
 * Parse a forwarded ProProfs message.
 *
 * Returns null if the message isn't a ProProfs forward (channel_join,
 * malformed, etc.). Otherwise returns:
 *   { ticketId, title, newContent, isSupportReply }
 *
 * `newContent` is just the latest reply (with email history and signature
 * stripped) — that's what we feed into the matcher.
 *
 * `isSupportReply` is checked against the FULL forwarded text, not just
 * newContent, because the signature lives below the divider that we strip
 * out of newContent.
 */
export function parseHelpdeskMessage(text) {
  if (!text) return null;
  const m = TEMPLATE_RE.exec(text);
  if (!m) return null;

  const [matched, ticketId, rawTitle] = m;
  const title = rawTitle.trim();
  const afterPrefix = text.slice(matched.length).trim();

  // Find the earliest divider (history quote OR signature divider) and cut
  // newContent there. Both can appear; we want only the latest reply text.
  const dividerIdxs = [];
  const histIdx = afterPrefix.search(QUOTED_HISTORY_RE);
  if (histIdx > 0) dividerIdxs.push(histIdx);
  const divIdx = afterPrefix.search(SIGNATURE_DIVIDER_RE);
  if (divIdx > 0) dividerIdxs.push(divIdx);
  const cutoff = dividerIdxs.length ? Math.min(...dividerIdxs) : afterPrefix.length;

  const newContent = afterPrefix.slice(0, cutoff).trim();

  // Signature check has to be position-aware: the support signature also
  // appears inside email-quoted history of customer replies, so we'd get
  // false positives if we just searched the full text. The rule:
  //   SUPPORT if signature appears AND (no quoted history OR signature is
  //   before the quoted history).
  // That's true exactly when this forward is an outbound support reply
  // (signature lives at the bottom of the latest reply, before any quoted
  // history) and false for customer replies (signature only appears nested
  // inside the quoted block below "On <date>, <name> wrote:").
  const sigIdx = afterPrefix.search(SUPPORT_SIGNATURE_RE);
  const isSupportReply = sigIdx >= 0 && (histIdx < 0 || sigIdx < histIdx);

  return { ticketId, title, newContent, isSupportReply };
}
