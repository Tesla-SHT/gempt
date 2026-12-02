export function resolvePolicyConversation(app, requested) {
  const { conversationId, projectId } = app.config;
  if (requested == null || requested === '') return conversationId || null;
  if (conversationId === requested) return conversationId;
  if (!conversationId && projectId && typeof requested === 'string' && requested.trim() && !requested.startsWith('-')) {
    try {
      const { response } = app.getConversationMetadata(requested);
      const metadata = (response?.conversationMetadata ?? response?.conversation_metadata)?.metadata;
      if ((metadata?.projectId || metadata?.project_id) === projectId) return requested;
    } catch {}
  }
  throw Object.assign(new Error('Conversation binding changed.'), { status: 409 });
}
