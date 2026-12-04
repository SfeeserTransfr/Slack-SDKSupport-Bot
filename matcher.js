import { query } from '@anthropic-ai/claude-agent-sdk';

/**
 * Asks Claude (via the Agent SDK, which uses your local Claude Code auth)
 * to find threads in the channel history, and pages in the SDK docs, that
 * answer a new question.
 *
 * Returns: {
 *   matches: [{ index, confidence, reason }],      // threads, index into the thread cache
 *   docMatches: [{ index, confidence, reason }],   // docs, index into the docs cache
 *   suggestedReply: string | null,
 * }
 *
 * Auth: this uses whatever Claude Code on your machine is logged in with —
 * your Pro/Max subscription if you've authed that way. No API key needed.
 */
export class SimilarityMatcher {
  constructor({ threshold = 0.55, docsThreshold = 0.7 } = {}) {
    this.threshold = threshold;
    // Stricter than threads: a doc match can trigger a reply on its own, and BM25
    // surfaces plenty of pages that merely mention the same feature.
    this.docsThreshold = docsThreshold;
  }

  async findMatches({ newQuestion, contextDocument, docsDocument = '' }) {
    const systemPrompt = `You are a support triage assistant for SDK / sim-support channels at Transfr.

You will be given a NEW question from a user, plus two kinds of context:
- CHANNEL HISTORY: past threads, each tagged [N] with the date it was asked (and of its last reply). Threads are drawn from the live #sdk2-sim-support Slack channel (source=sdk-support) and a mirror of incoming customer help-desk tickets (source=helpdesk-mirror). Treat both sources as equally valid context; cross-source matches are valuable.
- SDK DOCS: excerpts from the official Transfr SDK documentation site, each tagged [D<N>]. as_of is the date the page was last checked against the SDK source code (or reviewed by hand). as_of=unknown means nothing on the page is verified and it may be older than recent threads.

Your job:
1. Find past threads that are genuinely similar to the new question — same error, same feature, same root cause. Give each a confidence score (0.0-1.0) and a one-sentence reason.
2. Find doc pages that directly answer the question or explain the exact feature or error it is about. Give each a confidence score and a one-sentence reason. Report them in docMatches using the number after D (for [D12], index is 12).
3. Newer information wins. When sources disagree, trust the most recent one (thread date or doc as_of) and do not repeat the outdated advice. Among equally relevant matches, prefer the more recent.
4. If a match gives a clear answer, draft a short Slack reply (under 100 words) that:
   - Summarizes the likely solution in plain language
   - Does NOT invent details — only use what's in the matched threads and docs
   - Says briefly when older advice has been superseded
   - Contains no links, URLs, or [N] / [D<N>] references — the bot lists the sources above your reply
   - Uses Slack formatting (*bold*, \`code\`, simple bullets), not Markdown links, headings or **double asterisks**
   - Uses a friendly, helpful tone
5. If nothing is a strong match, return empty arrays and null suggestedReply.

Be strict. A weak keyword overlap is not a match, and a doc that only mentions the same feature in passing is not a match. Bug reports about a specific sim, review requests, and access or credential requests rarely have a doc answer. Prefer 0-2 high-quality matches of each kind over 5 mediocre ones.`;

    const userPrompt = `TODAY: ${new Date().toISOString().slice(0, 10)}

CHANNEL HISTORY:
${contextDocument || '(none)'}

---

SDK DOCS:
${docsDocument || '(none)'}

---

NEW QUESTION:
${newQuestion}

Return ONLY the structured JSON output. Do not use any tools.`;

    const matchList = {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'number' },
          confidence: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['index', 'confidence', 'reason'],
        additionalProperties: false,
      },
    };

    // Structured output schema — the SDK guarantees the response matches this shape.
    const schema = {
      type: 'object',
      properties: {
        matches: matchList,
        docMatches: matchList,
        suggestedReply: {
          type: ['string', 'null'],
        },
      },
      required: ['matches', 'docMatches', 'suggestedReply'],
      additionalProperties: false,
    };

    let parsed = null;
    let rawResultText = '';
    let resultSubtype = null;

    // The Agent SDK is built for tool-using coding agents — we don't need any tools here,
    // so we lock it down: no allowed tools, no settings sources, one turn, structured response.
    for await (const message of query({
      prompt: userPrompt,
      options: {
        model: 'claude-sonnet-4-6',
        systemPrompt,
        allowedTools: [],
        settingSources: [],
        maxTurns: 3,
        outputFormat: {
          type: 'json_schema',
          schema,
        },
      },
    })) {
      if (message.type === 'result') {
        resultSubtype = message.subtype;
        if (message.subtype === 'success') {
          parsed = message.structured_output ?? null;
          rawResultText = typeof message.result === 'string' ? message.result : '';
        } else {
          console.warn(`[matcher] result subtype=${message.subtype}`, message);
        }
      }
    }

    // Fallback: if structured_output wasn't populated (older SDK, strict mode failed,
    // etc.), try to parse the text result as JSON.
    if (!parsed && rawResultText) {
      const jsonMatch = rawResultText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsed = JSON.parse(jsonMatch[0]);
        } catch (err) {
          console.warn('[matcher] failed to parse fallback JSON:', err.message);
        }
      }
    }

    if (!parsed) {
      console.warn(
        `[matcher] no structured output returned (subtype=${resultSubtype}, raw len=${rawResultText.length})`,
      );
      if (rawResultText) console.warn('[matcher] raw preview:', rawResultText.slice(0, 500));
      return { matches: [], docMatches: [], suggestedReply: null };
    }

    const matches = (parsed.matches || []).filter((m) => m.confidence >= this.threshold);
    const docMatches = (parsed.docMatches || []).filter((m) => m.confidence >= this.docsThreshold);
    const suggestedReply = matches.length > 0 || docMatches.length > 0 ? parsed.suggestedReply : null;

    return { matches, docMatches, suggestedReply };
  }
}
