export function bindFormSubmit(form, button, submit) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  // A sandbox without allow-forms can block native submission before the submit event.
  button.addEventListener('click', (event) => {
    event.preventDefault();
    if (form.reportValidity()) submit();
  });
}

// An SDK host can change between dispatching a poll and receiving its response.
export function createScopeSelection(currentConversation) {
  let conversation = currentConversation();
  let scope;
  let revision = 0;
  return {
    get value() { return scope; },
    get revision() { return revision; },
    select(next) { scope = next; revision++; },
    accept(next) { scope = next || scope; },
    isCurrent(request) { return request === revision && conversation === currentConversation(); },
    syncConversation() {
      if (conversation === currentConversation()) return false;
      conversation = currentConversation();
      scope = undefined;
      revision++;
      return true;
    },
  };
}

export function mountProfileBar($, { tr, readOnly, changeScope, changeProfile }) {
  const picker = $('policy-profile');
  const scope = $('policy-scope');
  const editor = $('profile-editor');
  const name = $('profile-name');
  let state;
  let action;
  let selected = '';
  let optionKey;
  let busy = false;
  let generation = 0;

  function close() {
    action = null;
    editor.hidden = true;
    name.value = '';
  }

  function render(next) {
    state = next;
    scope.value = state.scope || 'global';
    scope.disabled = !state.can_scope_conversation;
    scope.options[0].disabled = !state.can_scope_conversation;
    const meta = state.scope_meta || {};
    const conversation = scope.value === 'conversation';
    $('policy-status').hidden = !conversation;
    $('policy-status').textContent = tr(meta.has_overrides ? '已自定义覆盖' : meta.profile ? '使用预设' : '跟随全局');
    $('policy-reset').hidden = !conversation || !(meta.has_overrides || meta.profile);
    const presets = state.profiles || [];
    if (!presets.some(p => p.id === selected)) selected = meta.profile || '';
    const prompt = tr(presets.length ? '选择预设' : '暂无预设');
    const key = JSON.stringify([prompt, presets]);
    if (key !== optionKey) {
      optionKey = key;
      picker.replaceChildren(new Option(prompt, ''), ...presets.map(p => new Option(p.label, p.id)));
    }
    picker.value = selected;
    picker.disabled = !presets.length || busy;
    for (const id of ['save', 'apply', 'rename', 'delete']) {
      $('profile-' + id).disabled = readOnly || busy || (id !== 'save' && !selected);
    }
    $('policy-reset').disabled = readOnly || busy;
    $('profile-submit').disabled = busy;
  }

  async function apply(operation, field = undefined) {
    if (busy || readOnly) return;
    const serial = generation;
    busy = true;
    render(state);
    try {
      const result = field ? await changeProfile({ action: operation, field }, 'conversation')
        : await changeProfile({ action: operation, id: selected, label: name.value.trim() });
      if (serial !== generation || !result) return;
      if (result.id) selected = result.id;
      close();
    } finally {
      if (serial === generation) { busy = false; render(state); }
    }
  }

  function reset() {
    generation++;
    busy = false;
    selected = '';
    for (const id of ['policy-profile', 'profile-apply', 'profile-save', 'profile-rename', 'profile-delete', 'policy-reset']) $(id).disabled = true;
    close();
  }
  scope.onchange = () => changeScope(scope.value);
  picker.onchange = () => { selected = picker.value; close(); render(state); };
  $('policy-reset').onclick = () => void apply('reset');
  $('work-follow-global').onclick = async () => {
    const button = $('work-follow-global');
    button.disabled = true;
    try { await apply('reset', 'work_split'); }
    finally { if (!readOnly && state?.configured && !button.hidden) button.disabled = false; }
  };
  $('profile-apply').onclick = () => void apply('apply');
  for (const mode of ['save', 'rename', 'delete']) {
    $('profile-' + mode).onclick = () => {
      action = mode;
      const label = picker.selectedOptions[0]?.textContent || '';
      const removing = mode === 'delete';
      name.disabled = name.hidden = removing;
      name.value = mode === 'rename' ? label : '';
      $('profile-label').textContent = removing ? tr('确认删除预设 {0}？', label) : tr('预设名称');
      editor.hidden = false;
      (removing ? $('profile-submit') : name).focus();
    };
  }
  bindFormSubmit(editor, $('profile-submit'), () => { if (action) void apply(action); });
  $('profile-cancel').onclick = close;
  return { render, reset };
}
