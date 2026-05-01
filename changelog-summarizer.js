import { query } from '@anthropic-ai/claude-agent-sdk';

/**
 * Asks Claude (via the Agent SDK + your local Claude Code auth) to turn a
 * raw bundle of merged PRs + resolved Jira tickets into a grouped, end-user-
 * facing changelog for content authors using the SDK.
 *
 * Returns: { groups: [{ title, emoji, items: [{ summary, prRefs, jiraKeys }] }] }
 *
 * Important: this function does NOT do attribution. It returns groups +
 * summaries + which PR/ticket each item references. The caller resolves
 * authors / reviewers / assignees from the original PR + ticket data and
 * renders @mentions itself. This keeps Claude from inventing names.
 */
export class ChangelogSummarizer {
  async summarize({ bundle, weekStart, weekEnd }) {
    const systemPrompt = `You are writing a weekly changelog for the #sdk2-sim-support Slack channel. The audience is content authors (sim creators) who use the SDK packages to build VR simulations.

You will be given a raw bundle of:
- PRs merged into the develop branch of 4 SDK repos in the past 7 days
- Jira tickets (ENG-*) marked Done in the past 7 days, scoped to SDK-* components

Your job:
1. Group related work together. A single user-facing change may span multiple PRs and tickets — combine them into one item. Use natural categories like "Sim loading & runtime", "Node Flow authoring", "QA & debug tooling", "Sim creation pipeline", "Content & visuals". Pick categories that fit this week's actual work.
2. Write a 1–2 sentence summary per item, focused on the impact for content authors. NO technical implementation details. NO file names, class names, or code references.
3. Drop anything that doesn't affect the content-author experience: pure tech-debt, internal refactors with no behavior change, fleet/device ops (e.g. ManageXR), backend app issues unrelated to authoring.
4. Each item must list which PRs and Jira tickets it covers, by ID. Do NOT invent IDs. Use only IDs present in the bundle.
5. Do NOT attribute work to people. The caller handles that.

Be selective. A thin week is fine — better to drop weak items than pad. If absolutely nothing is user-facing, return an empty groups array.`;

    const userPrompt = `WEEK: ${weekStart} → ${weekEnd}

BUNDLE:
${JSON.stringify(bundle, null, 2)}

Return ONLY the structured JSON output. Do not use any tools.`;

    const schema = {
      type: 'object',
      properties: {
        groups: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              emoji: { type: 'string' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    summary: { type: 'string' },
                    prRefs: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          repo: { type: 'string' },
                          number: { type: 'number' },
                        },
                        required: ['repo', 'number'],
                        additionalProperties: false,
                      },
                    },
                    jiraKeys: {
                      type: 'array',
                      items: { type: 'string' },
                    },
                  },
                  required: ['summary', 'prRefs', 'jiraKeys'],
                  additionalProperties: false,
                },
              },
            },
            required: ['title', 'emoji', 'items'],
            additionalProperties: false,
          },
        },
      },
      required: ['groups'],
      additionalProperties: false,
    };

    let parsed = null;
    let rawResultText = '';
    let resultSubtype = null;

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
          console.warn(`[changelog-summarizer] result subtype=${message.subtype}`, message);
        }
      }
    }

    // Same fallback pattern as matcher.js — older SDKs sometimes drop structured_output.
    if (!parsed && rawResultText) {
      const jsonMatch = rawResultText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsed = JSON.parse(jsonMatch[0]);
        } catch (err) {
          console.warn('[changelog-summarizer] failed to parse fallback JSON:', err.message);
        }
      }
    }

    if (!parsed) {
      console.warn(
        `[changelog-summarizer] no structured output (subtype=${resultSubtype}, raw len=${rawResultText.length})`,
      );
      if (rawResultText) {
        console.warn('[changelog-summarizer] raw preview:', rawResultText.slice(0, 500));
      }
      return { groups: [] };
    }

    return parsed;
  }
}
