const windowSize = 5;
const margin = 2;
const cooldown = 3;

function direction(gpt, total, [low, high], padding) {
  if (gpt * 100 < (low - padding) * total) return 'under_target';
  if (gpt * 100 > (high + padding) * total) return 'over_target';
  return 'on_target';
}

export function observeFresh(previous, ratio, turn) {
  const { profile, status, actual_gpt_share: share, target_band: band,
    gpt_fresh_tokens: gpt, gemini_fresh_tokens: gemini } = ratio;
  const prior = previous?.profile === profile && Array.isArray(previous.recent)
    && previous.gpt <= gpt && previous.gemini <= gemini ? previous : null;
  const sameTurn = prior?.turn === turn;
  if (sameTurn && !['warming_up', 'no_data'].includes(prior.status)) return prior;
  const recent = prior ? prior.recent.slice() : [];
  const delta = { gpt: gpt - (prior?.gpt ?? gpt), gemini: gemini - (prior?.gemini ?? gemini) };
  const valid = delta.gpt + delta.gemini > 0;
  if (valid) {
    if (sameTurn && prior.sampled) {
      const last = recent.pop();
      delta.gpt += last.gpt;
      delta.gemini += last.gemini;
    }
    recent.push(delta);
    if (recent.length > windowSize) recent.shift();
  }
  let recentGpt = 0, recentTotal = 0;
  for (const sample of recent) {
    recentGpt += sample.gpt;
    recentTotal += sample.gpt + sample.gemini;
  }
  const control = {
    turn, profile, status, share, epoch_share: share, gpt, gemini, recent,
    recent_share: recentTotal ? Math.round(recentGpt * 1000 / recentTotal) / 10 : null,
    sampled: valid || Boolean(sameTurn && prior.sampled),
    mode: prior?.mode ?? 'on_target', candidate: prior?.candidate ?? 'on_target',
    confirmations: prior?.confirmations ?? 0, hinted: prior?.hinted ?? false,
    last_hint_turn: prior?.last_hint_turn,
  };
  if (!valid || ['off', 'warming_up', 'no_data'].includes(status)) return control;
  const agreement = padding => {
    const epoch = direction(gpt, gpt + gemini, band, padding);
    return epoch === direction(recentGpt, recentTotal, band, padding) ? epoch : 'on_target';
  };
  const signal = agreement(margin);
  const candidate = control.mode !== 'on_target' && agreement(0) === control.mode ? control.mode : signal;
  control.confirmations = candidate === control.candidate ? Math.min(2, control.confirmations + 1) : 1;
  control.candidate = candidate;
  if (control.confirmations === 2 && control.mode !== candidate) {
    control.mode = candidate;
    control.hinted = false;
  }
  control.low = signal === 'under_target';
  return control;
}

export function freshHint(control, { serial, delegatable, pending, verification, repair }) {
  if (!control?.low || control.mode !== 'under_target' || control.confirmations < 2 || control.hinted ||
      !Number.isSafeInteger(serial) || (control.last_hint_turn != null && serial - control.last_hint_turn <= cooldown) ||
      !delegatable || pending || verification || repair) return null;
  const message = control.profile === 'assist'
    ? '[GemPT] Consider asking GPT for a focused read-only investigation of this task.'
    : '[GemPT] Consider assigning an independent part of this task to a GPT worker.';
  return { message, control: { ...control, hinted: true, last_hint_turn: serial } };
}
