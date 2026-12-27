// OmniQA's own in-page code: the locator steps the driver resolves in one call, and the element helpers its actions need.
// Runs inside the vendored bundle (injected.ts), so Playwright's role, name, text and visibility functions are in scope.
// The query engines follow Playwright's internal:text, internal:label, internal:attr and internal:role and its css with :visible;
// retarget, elementState, fill, selectText, selectOptions and focusNode are ported from Playwright's injectedScript.ts
// (packages/injected/src, Apache-2.0, Copyright (c) Microsoft Corporation); see NOTICE.

/** A text matcher after Playwright's createTextMatcher: a string is exact (normalized equality) or lax (lower-cased includes); `{ source, flags }` is a regular expression over the full text. */
function textMatcher(text, exact) {
  if (typeof text !== 'string') {
    const re = new RegExp(text.source, text.flags);
    return { kind: 'regex', matcher: (t) => { re.lastIndex = 0; return re.test(t.full); } };
  }
  const normalized = normalizeWhiteSpace(text);
  if (exact) return { kind: 'strict', matcher: (t) => t.normalized === normalized };
  const lower = normalized.toLowerCase();
  return { kind: 'lax', matcher: (t) => t.normalized.toLowerCase().includes(lower) };
}

/** Playwright's internal:attr matcher: exact equality, a lower-cased substring, or a regular expression. */
function attributeMatcher(text, exact) {
  if (typeof text !== 'string') {
    const re = new RegExp(text.source, text.flags);
    return (s) => { re.lastIndex = 0; return re.test(s); };
  }
  if (exact) return (s) => s === text;
  const lower = text.toLowerCase();
  return (s) => s.toLowerCase().includes(lower);
}

/** Every element under `root` matching `css`, in the light tree first and then in every open shadow root below it (Playwright pierces shadow roots by default). */
function queryDeep(root, css) {
  const out = [];
  const walk = (r) => {
    out.push(...r.querySelectorAll(css));
    for (const el of r.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(root);
  if (root.shadowRoot) walk(root.shadowRoot);
  return out;
}

/**
 * A Playwright-style css selector into alternatives of descendant chunks: a top-level comma separates alternatives, top-level
 * whitespace not beside a combinator separates chunks (a chunk is resolved inside the previous match and its shadow roots,
 * so a recorded `host inner` path crosses the shadow boundary), and `:visible` anywhere at the top level of an alternative
 * becomes its visibility filter. Brackets, parentheses and quotes are respected.
 * ponytail: `:visible` is the only Playwright pseudo-class understood, and it filters the alternative's final elements wherever it
 * stands (`div:visible > span` filters the spans; Playwright filters the divs); `:has-text`, `:text`, `:nth-match` and `>>` are not.
 */
function parseCss(selector) {
  const alternatives = [];
  let chunks = [];
  let chunk = '';
  let visible = false;
  let depth = 0;
  let quote = '';
  const flush = () => {
    if (chunk.trim() !== '') chunks.push(chunk.trim());
    chunk = '';
  };
  const end = () => {
    flush();
    if (chunks.length > 0) alternatives.push({ chunks, visible });
    chunks = [];
    visible = false;
  };
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (quote !== '') {
      chunk += c;
      if (c === '\\') chunk += selector[++i] ?? '';
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; chunk += c; continue; }
    if (c === '[' || c === '(') depth++;
    if (c === ']' || c === ')') depth--;
    if (depth === 0) {
      if (c === ',') { end(); continue; }
      if (selector.startsWith(':visible', i) && !/[\w-]/.test(selector[i + 8] ?? '')) { visible = true; i += 7; continue; }
      if (/\s/.test(c)) {
        const before = chunk.trimEnd().slice(-1);
        const rest = selector.slice(i).trimStart();
        const after = rest[0] ?? '';
        if ('>+~'.includes(before) || '>+~'.includes(after) || after === '' || after === ',') { chunk += ' '; continue; }
        flush();
        continue;
      }
    }
    chunk += c;
  }
  end();
  return alternatives;
}

function queryCss(root, selector) {
  const out = [];
  for (const { chunks, visible } of parseCss(selector)) {
    let scopes = [root];
    for (const chunk of chunks) scopes = scopes.flatMap((s) => queryDeep(s, chunk));
    out.push(...(visible ? scopes.filter((el) => isElementVisible(el)) : scopes));
  }
  return out;
}

/**
 * The elements a chain of locator steps resolves to under `root` (a document or an element): `css`, `role`, `label`,
 * `placeholder`, `testid`, `text` and `nth`, each applied to every element of the previous step, duplicates dropped; `seen`,
 * the one element (or iframe) a description of what a user sees means on the page as it is (seen.js); `held`, an element
 * kept for a locator of its own.
 */
export function query(root, steps) {
  const cache = new Map();
  let scopes = [root];
  for (const step of steps) {
    let next = [];
    switch (step.kind) {
      case 'css':
        next = scopes.flatMap((s) => queryCss(s, step.selector));
        break;
      case 'role':
        beginAriaCaches();
        try {
          next = scopes.flatMap((s) => queryRole(s, { role: step.role, ...(step.name === undefined ? {} : { name: typeof step.name === 'string' ? step.name : new RegExp(step.name.source, step.name.flags), nameExact: typeof step.name !== 'string' || step.exact === true, nameOp: '=' }) }, true));
        } finally {
          endAriaCaches();
        }
        break;
      case 'label': {
        const { matcher } = textMatcher(step.text, step.exact === true);
        next = scopes.flatMap((s) => queryDeep(s, '*').filter((el) => getElementLabels(cache, el).some(matcher)));
        break;
      }
      case 'placeholder':
      case 'testid': {
        const name = step.kind === 'testid' ? step.attribute : 'placeholder';
        const matches = attributeMatcher(step.kind === 'testid' ? step.value : step.text, step.kind === 'testid' || step.exact === true);
        next = scopes.flatMap((s) => queryDeep(s, `[${name}]`).filter((el) => matches(el.getAttribute(name))));
        break;
      }
      case 'text': {
        const { matcher, kind } = textMatcher(step.text, step.exact === true);
        for (const s of scopes) {
          let lastDidNotMatchSelf = null;
          const consider = (el) => {
            if (kind === 'lax' && lastDidNotMatchSelf !== null && lastDidNotMatchSelf.contains(el)) return;
            const m = elementMatchesText(cache, el, matcher);
            if (m === 'none') lastDidNotMatchSelf = el;
            if (m === 'self') next.push(el);
          };
          if (s.nodeType === 1) consider(s);
          for (const el of queryDeep(s, '*')) consider(el);
        }
        break;
      }
      case 'seen': {
        // One look at the document, whatever the scope: the element it finds counts where the scope holds it.
        const found = step.frame === true ? seen.findFrame(step.seen).el : seen.find(step.seen).el;
        next = found === null ? [] : scopes.some((s) => s.nodeType === 9 || s.contains(found)) ? [found] : [];
        // Of a place, what stands there counts once it has stood there for a while.
        if (step.still && !seen.stood(step.still, next[0])) next = [];
        break;
      }
      case 'held': {
        const el = seen.held(step.id);
        next = el === null ? [] : [el];
        break;
      }
      case 'nth': {
        const picked = scopes.at(step.index);
        next = picked === undefined ? [] : [picked];
        break;
      }
      default:
        throw new Error(`unknown locator step ${JSON.stringify(step)}`);
    }
    scopes = [...new Set(next)];
  }
  return scopes;
}

/** Playwright's retarget: the element an action means when it starts from a text node, a label or a button's child. */
export function retarget(node, behavior) {
  let element = node.nodeType === 1 ? node : node.parentElement;
  if (!element) return null;
  if (behavior === 'none') return element;
  if (!element.matches('input, textarea, select') && !element.isContentEditable) {
    element = element.closest(behavior === 'button-link' ? 'button, [role=button], a, [role=link]' : 'button, [role=button], [role=checkbox], [role=radio]') || element;
  }
  if (behavior === 'follow-label' && !element.matches('a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=radio]') && !element.isContentEditable) {
    const label = element.closest('label');
    if (label && label.control) element = label.control;
  }
  return element;
}

/** Whether `node` is in `state`: visible, hidden, enabled, disabled, editable, checked, unchecked; after Playwright's elementState. */
export function elementState(node, state) {
  const element = retarget(node, state === 'visible' || state === 'hidden' ? 'none' : 'follow-label');
  if (!element) throw new Error('Element is not attached to the DOM');
  if (state === 'visible') return isElementVisible(element);
  if (state === 'hidden') return !isElementVisible(element);
  if (state === 'enabled') return !getAriaDisabled(element);
  if (state === 'disabled') return getAriaDisabled(element);
  if (state === 'editable') {
    const readonly = getReadonly(element);
    if (readonly === 'error') throw new Error('Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]');
    return !getAriaDisabled(element) && !readonly;
  }
  const checked = getCheckedAllowMixed(element);
  if (checked === 'error') throw new Error('Not a checkbox or radio button');
  return state === 'checked' ? checked === true : checked === false;
}

/** The first of `states` the element is not in, or null. */

/** Playwright's selectText: focus with the whole value selected, so inserted text replaces it. */
function selectText(element) {
  if (element.nodeName.toLowerCase() === 'input') {
    element.select();
    element.focus();
    return;
  }
  if (element.nodeName.toLowerCase() === 'textarea') {
    element.selectionStart = 0;
    element.selectionEnd = element.value.length;
    element.focus();
    return;
  }
  element.focus();
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  const selection = element.ownerDocument.defaultView.getSelection();
  if (selection) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
}

/** Playwright's fill: date-like inputs take the value here (`done`); text-like ones are selected and need Input.insertText (`needsinput`). */
export function fill(node, value) {
  const element = retarget(node, 'follow-label');
  if (!element) return 'error:notconnected';
  const tag = element.nodeName.toLowerCase();
  if (tag === 'input') {
    const type = element.type.toLowerCase();
    const setValue = new Set(['color', 'date', 'time', 'datetime-local', 'month', 'range', 'week']);
    const typeInto = new Set(['', 'email', 'number', 'password', 'search', 'tel', 'text', 'url']);
    if (!typeInto.has(type) && !setValue.has(type)) throw new Error(`Input of type "${type}" cannot be filled`);
    if (type === 'number') {
      value = value.trim();
      if (Number.isNaN(Number(value))) throw new Error('Cannot type text into input[type=number]');
    }
    if (type === 'color') value = value.toLowerCase();
    if (setValue.has(type)) {
      value = value.trim();
      element.focus();
      // ponytail: the instance setter, as Playwright's fill; HTMLInputElement.prototype's if a React controlled date input swallows the change.
      element.value = value;
      if (element.value !== value) throw new Error('Malformed value');
      element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return 'done';
    }
  } else if (tag !== 'textarea' && !element.isContentEditable) {
    throw new Error('Element is not an <input>, <textarea> or [contenteditable] element');
  }
  selectText(element);
  return 'needsinput';
}

/** Playwright's selectOptions for `{ label }`, `{ value }` and `{ index }`: the selected values, or an error word. */
export function selectOptions(node, wanted) {
  const element = retarget(node, 'follow-label');
  if (!element) return 'error:notconnected';
  if (element.nodeName.toLowerCase() !== 'select') throw new Error('Element is not a <select> element');
  const options = [...element.options];
  const selected = [];
  let remaining = wanted.slice();
  for (let index = 0; index < options.length; index++) {
    const option = options[index];
    const normalizedLabel = normalizeWhiteSpace(option.label);
    const matchesLabel = (label) => label === option.label || normalizeWhiteSpace(label) === normalizedLabel;
    const filter = (w) => (w.valueOrLabel === undefined || w.valueOrLabel === option.value || matchesLabel(w.valueOrLabel)) && (w.value === undefined || w.value === option.value) && (w.label === undefined || matchesLabel(w.label)) && (w.index === undefined || w.index === index);
    if (!remaining.some(filter)) continue;
    if (getAriaDisabled(option)) return 'error:optionnotenabled';
    selected.push(option);
    if (element.multiple) remaining = remaining.filter((w) => !filter(w));
    else {
      remaining = [];
      break;
    }
  }
  if (remaining.length > 0) return 'error:optionsnotfound';
  element.value = undefined;
  for (const option of selected) option.selected = true;
  element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
  return selected.map((option) => option.value);
}

/** Playwright's focusNode: focus (twice, for Firefox's sake upstream) and, when asked, the caret at the start of an input that was not focused. */
export function focusNode(node, resetSelectionIfNotFocused) {
  if (!node.isConnected) return 'error:notconnected';
  if (node.nodeType !== 1) throw new Error('Node is not an element');
  const active = node.getRootNode().activeElement;
  const wasFocused = active === node && node.ownerDocument.hasFocus();
  if (node.isContentEditable && !wasFocused && active && active.blur) active.blur();
  node.focus();
  node.focus();
  if (resetSelectionIfNotFocused && !wasFocused && node.nodeName.toLowerCase() === 'input') {
    try {
      node.setSelectionRange(0, 0);
    } catch {
      // some inputs do not allow selection
    }
  }
  return 'done';
}

/**
 * The first line of Playwright's aria snapshot for `element`, `- role "name"`, by the vendored role and name functions; '' for an
 * element without a role of its own (Playwright renders its children instead). ponytail: no state flags after the name (Playwright
 * appends [checked], [disabled], [level=N] and the like, and quotes the key for YAML); ariaOf in packages/web reads neither.
 */
export function ariaLine(element) {
  beginAriaCaches();
  try {
    const role = getAriaRole(element);
    if (!role || role === 'presentation' || role === 'none') return '';
    const name = normalizeWhiteSpace(getElementAccessibleNameText(element, false));
    return name ? `- ${role} ${JSON.stringify(name)}` : `- ${role}`;
  } finally {
    endAriaCaches();
  }
}
