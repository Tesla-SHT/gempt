// Reusable auto-growing, CJK IME-safe textarea composer helper.

export function isImeComposing(event, composingState = false) {
  return Boolean(
    composingState
    || event?.isComposing
    || event?.keyCode === 229
    || event?.which === 229
    || event?.key === 'Process',
  );
}

export function shouldSubmitComposerKey(event, { enterSubmits = false, composing = false } = {}) {
  if (!event || event.key !== 'Enter') return false;
  if (isImeComposing(event, composing)) return false;
  if (event.metaKey || event.ctrlKey) return true;
  if (enterSubmits && !event.shiftKey && !event.altKey) return true;
  return false;
}

export function autoResizeTextarea(textarea, { minHeight = 32, maxHeight = 160 } = {}) {
  if (!textarea || !textarea.style) return minHeight;
  textarea.style.height = 'auto';
  const measured = Number(textarea.scrollHeight || 0);
  const lineEstimate = Math.max(1, String(textarea.value || '').split('\n').length) * 20 + 12;
  const raw = measured > 0 ? measured : lineEstimate;
  const clamped = Math.max(minHeight, Math.min(maxHeight, raw));
  textarea.style.height = `${clamped}px`;
  textarea.style.overflowY = raw > maxHeight ? 'auto' : 'hidden';
  return clamped;
}

export function enhanceComposerInput(textarea, {
  onSubmit,
  onInput,
  enterSubmits = false,
  minHeight = 32,
  maxHeight = 160,
  isDisabled,
} = {}) {
  if (!textarea) {
    return { resize() {}, clear() {}, setValue() {}, destroy() {} };
  }
  let composing = false;

  const resize = () => autoResizeTextarea(textarea, { minHeight, maxHeight });

  const handleCompositionStart = () => {
    composing = true;
  };

  const handleCompositionEnd = () => {
    composing = false;
  };

  const handleInput = () => {
    resize();
    onInput?.(textarea.value);
  };

  const handleKeyDown = (event) => {
    if (!shouldSubmitComposerKey(event, { enterSubmits, composing })) return;
    const disabled = Boolean(textarea.disabled || isDisabled?.());
    const trimmed = String(textarea.value || '').trim();
    if (disabled || !trimmed) {
      if (event.metaKey || event.ctrlKey) event.preventDefault?.();
      return;
    }
    event.preventDefault?.();
    onSubmit?.(trimmed, event);
  };

  textarea.addEventListener('compositionstart', handleCompositionStart);
  textarea.addEventListener('compositionend', handleCompositionEnd);
  textarea.addEventListener('input', handleInput);
  textarea.addEventListener('keydown', handleKeyDown);
  resize();

  return {
    resize,
    setValue(value) {
      textarea.value = String(value ?? '');
      resize();
      onInput?.(textarea.value);
    },
    clear() {
      textarea.value = '';
      resize();
      onInput?.('');
    },
    destroy() {
      textarea.removeEventListener('compositionstart', handleCompositionStart);
      textarea.removeEventListener('compositionend', handleCompositionEnd);
      textarea.removeEventListener('input', handleInput);
      textarea.removeEventListener('keydown', handleKeyDown);
    },
  };
}
