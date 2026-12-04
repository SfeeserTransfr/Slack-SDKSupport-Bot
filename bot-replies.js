/**
 * Persisted map of (channel, parentTs) → botReplyTs.
 *
 * Used by the auto-cleanup feature: when a user deletes a question we
 * replied to, we want to delete our threaded reply too — otherwise the
 * channel ends up with a bot citation floating under a tombstoned parent.
 *
 * In-memory only would be fine in steady state, but the bot restarts often
 * during development. Persisting to a small JSON file means cleanup still
 * works for messages we replied to before the latest restart.
 *
 * Capped at 500 entries; oldest evicted first. The cap is well above the
 * "deletes happen within a few hours of posting" window we expect, so the
 * eviction is mostly a guardrail rather than a real concern.
 */
import fs from 'fs/promises';
import path from 'path';

const PATH = path.join(process.cwd(), '.bot-replies.json');
const DEFAULT_MAX = 500;

export class BotReplyTracker {
  constructor({ maxEntries = DEFAULT_MAX } = {}) {
    this.maxEntries = maxEntries;
    // key = `${channel}:${parentTs}` ; value = { channel, parentTs, botReplyTs, postedAt }
    // Map preserves insertion order so oldest-first eviction is just .keys().next().
    this.replies = new Map();
  }

  async load() {
    try {
      const raw = await fs.readFile(PATH, 'utf-8');
      const entries = JSON.parse(raw);
      this.replies = new Map(
        entries.map((r) => [`${r.channel}:${r.parentTs}`, r]),
      );
      console.log(`[cleanup] loaded ${this.replies.size} bot-reply mapping(s)`);
    } catch (_) {
      console.log('[cleanup] no existing bot-reply state, starting fresh');
    }
  }

  async _save() {
    await fs.writeFile(
      PATH,
      JSON.stringify([...this.replies.values()], null, 2),
    );
  }

  async record(channel, parentTs, botReplyTs) {
    const key = `${channel}:${parentTs}`;
    // Drop oldest if at cap (and we're inserting a new key, not refreshing).
    if (!this.replies.has(key) && this.replies.size >= this.maxEntries) {
      const oldestKey = this.replies.keys().next().value;
      this.replies.delete(oldestKey);
    }
    this.replies.set(key, {
      channel,
      parentTs,
      botReplyTs,
      postedAt: Date.now(),
    });
    await this._save();
  }

  lookup(channel, parentTs) {
    return this.replies.get(`${channel}:${parentTs}`);
  }

  async forget(channel, parentTs) {
    if (this.replies.delete(`${channel}:${parentTs}`)) {
      await this._save();
    }
  }
}
