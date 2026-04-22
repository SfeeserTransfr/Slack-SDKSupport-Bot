import Anthropic from '@anthropic-ai/sdk';

const MODEL = 'claude-sonnet-4-5';

/**
 * Asks Claude to find threads in the channel history that look similar to a new question.
 * Returns: { matches: [{ index, confidence, reason }], suggestedReply: string | null }
 *
 * We use prompt caching on the (large, stable) history dump so repeat calls are cheap —
 * after the first call, the history is cached for 5 min and re-uses cost ~10% of normal.
 */
export class SimilarityMatcher {
  constructor({ apiKey, threshold = 0.55 }) {
    this.client = new Anthropic({ apiKey });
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

Be strict. A weak keyword overlap is not a match. Prefer 0-2 high-quality matches over 5 mediocre ones.

Respond ONLY with valid JSON, no preamble, in this exact shape:
{
  "matches": [
    { "index": <number>, "confidence": <0.0-1.0>, "reason": "<one sentence>" }
  ],
  "suggestedReply": "<string or null>"
}`;

    const userPrompt = `CHANNEL HISTORY:
${contextDocument}

---

NEW QUESTION:
${newQuestion}

Return JSON now.`;

    const res = await this.client.messages.create({
      model: MODEL,
      max_tokens: 1024,
      system: [
        { type: 'text', text: systemPrompt },
      ],
      messages: [
        {
          role: 'user',
          content: [
            // Cache the bulky history block so repeat questions in the same 5-min window
            // skip re-processing the entire channel history.
            {
              type: 'text',
              text: userPrompt,
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
    });

    const text = res.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');

    const parsed = parseJsonLoose(text);
    if (!parsed) {
      console.warn('[matcher] could not parse Claude response:', text.slice(0, 200));
      return { matches: [], suggestedReply: null };
    }

    // Filter by confidence threshold so we don't post on weak matches
    const matches = (parsed.matches || []).filter((m) => m.confidence >= this.threshold);
    const suggestedReply = matches.length > 0 ? parsed.suggestedReply : null;

    return { matches, suggestedReply };
  }
}

/**
 * Claude usually returns clean JSON when asked, but occasionally wraps it in ```json fences
 * or adds a stray sentence. Be forgiving.
 */
function parseJsonLoose(text) {
  const cleaned = text.replace(/```json\s*|\s*```/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Try extracting the first {...} block
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (_) {
      return null;
    }
  }
}
