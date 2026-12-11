export function setupLookup({input, options, status, lookup, onSelect, min = 3, debounce = 650, timeout = 7000,
  requireSelection = false, empty = 'Ничего не найдено', unavailable = 'Поиск временно недоступен. Повторите запрос.'}) {
  let suggestions = [];
  let active = -1;
  let timer, deadline, controller, currentQuery;
  let composing = false;

  function message(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function close() {
    clearTimeout(timer);
    clearTimeout(deadline);
    controller?.abort();
    controller = null;
    currentQuery = null;
    suggestions = [];
    active = -1;
    options.hidden = true;
    options.replaceChildren();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    message('');
  }

  function choose(item) {
    close();
    input.value = item.label;
    onSelect(item);
  }

  function show(items) {
    suggestions = items;
    options.replaceChildren(...items.map((item, i) => {
      const option = document.createElement('li');
      option.id = `${options.id}-${i}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.dataset.index = i;
      const title = document.createElement('strong');
      title.textContent = item.label;
      const detail = document.createElement('small');
      detail.textContent = [item.kind, item.area].filter(Boolean).join(' · ');
      option.append(title, detail);
      return option;
    }));
    options.hidden = !items.length;
    input.setAttribute('aria-expanded', String(Boolean(items.length)));
    message(items.length ? '' : empty);
  }

  function queue() {
    const value = input.value.trim();
    // IMEs can commit the same text via input, compositionend and change.
    // Keep an in-flight request or visible choices when only whitespace changed.
    if (value === currentQuery) return;
    close();
    if (value.length < min) return;
    currentQuery = value;
    timer = setTimeout(async () => {
      if (input.value.trim() !== value) return queue();
      const request = new AbortController();
      controller = request;
      deadline = setTimeout(() => {
        if (controller !== request) return;
        request.abort();
        controller = null;
        currentQuery = null;
        message(unavailable);
      }, timeout);
      message('Ищем…');
      try {
        const items = await lookup(value, request.signal);
        if (controller !== request) return;
        if (input.value.trim() !== value) return queue();
        show(items);
      } catch {
        if (controller === request) message(unavailable);
      } finally {
        if (controller === request) {
          clearTimeout(deadline);
          controller = null;
          if (!suggestions.length) currentQuery = null;
        }
      }
    }, debounce);
  }

  // Predictive keyboards may keep a whole word composing until Space. Search
  // its current value on input, but leave keyboard navigation to the IME.
  function commit() {
    composing = false;
    if (document.activeElement === input) queue();
  }
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', commit);
  input.addEventListener('input', queue);
  input.addEventListener('change', commit);
  input.addEventListener('blur', () => { composing = false; close(); });
  input.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || composing || event.keyCode === 229) return;
    if (event.key === 'Escape') { close(); return; }
    if (event.key === 'Enter') {
      event.preventDefault();
      const item = suggestions[active] ?? (!requireSelection && suggestions.length === 1 ? suggestions[0] : null);
      if (item) choose(item);
      else if (suggestions.length) message('Выберите подходящий вариант из списка.');
      else queue();
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || !suggestions.length) return;
    event.preventDefault();
    active = (active + (event.key === 'ArrowDown' ? 1 : active < 0 ? 0 : -1) + suggestions.length) % suggestions.length;
    [...options.children].forEach((option, i) => option.setAttribute('aria-selected', String(i === active)));
    input.setAttribute('aria-activedescendant', options.children[active].id);
    options.children[active].scrollIntoView({block: 'nearest'});
  });
  options.addEventListener('pointerdown', event => event.preventDefault());
  options.addEventListener('click', event => {
    const option = event.target.closest('[data-index]');
    if (option) choose(suggestions[Number(option.dataset.index)]);
  });
  return close;
}
