const verifiedByApp = new WeakMap();
const maxEntries = 128;
const cacheLifetimeMs = 5 * 60_000;

function hostHasConversation(app, id) {
  try {
    const { response, error } = app.getConversationMetadata(id);
    const metadata = (response?.conversationMetadata ?? response?.conversation_metadata)?.metadata;
    return !error && metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata) && Object.keys(metadata).length > 0;
  } catch {
    return false;
  }
}

export function resolvePolicyConversation(app, requested) {
  const pinned = app.config.conversationId;
  if (requested === undefined) return pinned || null;
  if (pinned && requested === pinned) return pinned;
  if (!pinned && typeof requested === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,511}$/.test(requested)) {
    let verified = verifiedByApp.get(app);
    const now = Date.now();
    if (verified?.get(requested) > now) return requested;
    if (hostHasConversation(app, requested)) {
      if (!verified) {
        verified = new Map();
        verifiedByApp.set(app, verified);
      }
      verified.delete(requested);
      verified.set(requested, now + cacheLifetimeMs);
      if (verified.size > maxEntries) verified.delete(verified.keys().next().value);
      return requested;
    }
  }
  throw Object.assign(new Error('Conversation binding changed.'), { status: 409 });
}
