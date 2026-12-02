import { getCardById } from './card-store.js';
import { buildFullStepsModal, buildDraftModal, buildExpiredModal, buildSourcesModal } from './blocks.js';

const BUILDERS = { steps: buildFullStepsModal, draft: buildDraftModal };

export function cardModalView(kind, rawValue) {
  let id;
  try { id = JSON.parse(rawValue)?.id; } catch { /* a bad button value shows the expired modal */ }
  const cached = typeof id === 'string' ? getCardById(id) : null;
  return cached ? BUILDERS[kind](cached) : buildExpiredModal();
}

// The stored card holds every ref and the coverage; the button value holds at most 3 refs per type, so it
// only serves once the card has expired (or for a legacy card that never had an id).
export function sourcesModalView(rawValue) {
  let value = null;
  try { value = JSON.parse(rawValue); } catch { /* a bad button value shows the empty modal */ }
  if (!value || typeof value !== 'object') return buildSourcesModal({});
  return buildSourcesModal(getCardById(value.id) ?? value);
}
