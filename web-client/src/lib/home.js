// Pure Home-view helpers — kept out of Home.svelte so they are
// unit-testable without rendering.
//
// providerCardVisible: the "Connect a model provider" card shows only
// once the live session has settled AND reports no usable models. The
// modelFallbackMessage is the guard against a transient empty list:
// refreshAvailableModels() runs async after attach, so models can be []
// briefly even with a provider configured — but then there is no
// fallback message, and the card stays hidden. With no provider at all
// the session attaches with the "No models available. Use /login…"
// fallback and an empty list, so the card shows.
//
// isFreshHome: a workspace pane with no open session and no messages yet
// is Home, not an empty transcript — it is the landing state. Once
// the live session has messages (a prompt was sent) the pane is a chat.
export function providerCardVisible(state) {
  if (!state || typeof state !== 'object') return false;
  const s = state.session && typeof state.session === 'object' ? state.session : state;
  const ready = s.liveSessionReady ?? state.liveSessionReady ?? false;
  if (!ready) return false;
  const models = Array.isArray(s.models) ? s.models : [];
  const fallback = s.modelFallbackMessage ?? state.modelFallbackMessage ?? '';
  return models.length === 0 && typeof fallback === 'string' && fallback.length > 0;
}

export function isFreshHome(sessionId, session) {
  if (sessionId) return false;
  if (!session) return true;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  return messages.length === 0;
}
