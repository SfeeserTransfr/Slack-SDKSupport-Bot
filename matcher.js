import { query } from '@anthropic-ai/claude-agent-sdk';

/**
 * Asks Claude (via the Agent SDK, which uses your local Claude Code auth)
 * to find threads in the channel history that look similar to a new question.
 *
 * Returns: { matches: [{ index, confidence, reason }], suggestedReply: string | null }
 *
 * Auth: this uses whatever Claude Code on your machine is logged in with —
 * your Pro/Max subscription if you've authed that way. No API key needed.
 */
export class SimilarityMatcher {
  constructor({ threshold = 0.55 } = {}) {
    this.threshold = threshold;
  }

  async findMatches({ newQuestion, contextDocument }) {
    const systemPrompt = `You are a support triage assistant for the #sdk2-sim-support Slack channel.

You will be given a NEW question from a user, plus a CHANNEL HISTORY containing past threads (each tagged [N]).

Your job:
1. Find past threads that are genuinely similar to the new question — same error, same feature, same root cause.
2. For each match, give a confidence score (0.0-1.0) and a one-sentence reason.
3. If at least one match has a clear resolution in its replies, draft a short Slack reply (under 100 words) that:
   - Summarizes the likely solution in plain language
   - Does NOT invent details — only use what's in the matched threads
   - Uses a friendly, helpful tone
4. If no strong matches exist, return an empty matches array and null suggestedReply.

Be strict. A weak keyword overlap is not a match. Prefer 0-2 high-quality matches over 5 mediocre ones.`;

    const userPrompt = `CHANNEL HISTORY:
${contextDocument}

---

NEW QUESTION:
${newQuestion}

Return ONLY the structured JSON output. Do not use any tools.`;

    // Structured output schema — the SDK guarantees the response matches this shape.
    const schema = {
      type: 'object',
      properties: {
        matches: {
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
        },
        suggestedReply: {
          type: ['string', 'null'],
        },
      },
      required: ['matches', 'suggestedReply'],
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
      return { matches: [], suggestedReply: null };
    }

    const matches = (parsed.matches || []).filter((m) => m.confidence >= this.threshold);
    const suggestedReply = matches.length > 0 ? parsed.suggestedReply : null;

    return { matches, suggestedReply };
  }
}
