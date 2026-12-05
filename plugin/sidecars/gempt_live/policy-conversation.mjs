const verifiedByApp = new WeakMap();
const maxEntries = 128;
const cacheLifetimeMs = 5 * 60_000;

function policyError(code, message) {
  return Object.assign(new Error(message), { status: 409, code });
}

function inspectConversation(app, id) {
  let result;
  try {
    result = app.getConversationMetadata(id);
  } catch {
    return { code: 'conversation_not_found', message: `Conversation ${JSON.stringify(id)} was not found by the host.` };
  }
  if (result?.error) return { code: 'conversation_lookup_failed', message: `Conversation ${JSON.stringify(id)} metadata lookup failed.` };
  const response = result?.response;
  if (!response || typeof response !== 'object') {
    return { code: 'conversation_not_found', message: `Conversation ${JSON.stringify(id)} was not found by the host.` };
  }
  const envelope = response.conversationMetadata ?? response.conversation_metadata;
  if (!envelope || typeof envelope !== 'object') {
    return { code: 'conversation_not_found', message: `Conversation ${JSON.stringify(id)} was not found by the host.` };
  }
  const metadata = envelope.metadata;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata) || Object.keys(metadata).length === 0) {
    return { code: 'conversation_metadata_empty', message: `Conversation ${JSON.stringify(id)} has no usable host metadata.` };
  }
  return { metadata };
}

export function resolvePolicyConversation(app, requested) {
  const pinned = app.config.conversationId;
  if (requested === undefined) return pinned || null;
  if (pinned && requested === pinned) return pinned;
  if (pinned) {
    throw policyError('conversation_binding_mismatch', `Conversation binding changed: requested ${JSON.stringify(requested)}, but the sidecar is pinned to ${JSON.stringify(pinned)}.`);
  }
  if (typeof requested !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,511}$/.test(requested)) {
    throw policyError('invalid_conversation_id', 'Conversation ID must be 1–512 characters using letters, digits, dots, underscores or hyphens, starting with a letter or digit.');
  }
  let verified = verifiedByApp.get(app);
  const now = Date.now();
  if (verified?.get(requested) > now) return requested;
  const inspected = inspectConversation(app, requested);
  if (inspected.code) throw policyError(inspected.code, inspected.message);
  if (!verified) {
    verified = new Map();
    verifiedByApp.set(app, verified);
  }
  verified.delete(requested);
  verified.set(requested, now + cacheLifetimeMs);
  if (verified.size > maxEntries) verified.delete(verified.keys().next().value);
  return requested;
}
