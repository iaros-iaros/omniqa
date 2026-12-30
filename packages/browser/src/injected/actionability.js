/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
// Ported from microsoft/playwright v1.64.1, packages/injected/src/injectedScript.ts (Apache-2.0, header above): the actionability
// half of InjectedScript as plain functions in the bundle (injected.ts), over the vendored domUtils and OmniQA's retarget and
// elementState (query.js). OmniQA's changes: the page's requestAnimationFrame instead of utility-world builtins; one stable frame
// (Chromium's rafCountForStablePosition); mouse and hover interceptors only (no tap, no drag); no Firefox or WebKit branches;
// the capture listeners are installed when the bundle evaluates, once per execution context; a hit on the <label> of the target
// counts as a hit on the target, and so does one on the element around a target that takes no pointer events itself
// (expectHitTarget); a click none of whose events arrived anywhere says so (setupHitTargetInterceptor's stop);
// a link to another application is not followed (staysInTheBrowser, guard.js: the listener is added here again for a document
// that was written over, where the one every new document starts with is gone).

/** Chromium's rafCountForStablePosition: the rect must repeat over this many animation frames. */
const STABLE_FRAMES = 1;

/** Playwright's _checkElementIsStable: true once the element's rect stopped changing between animation frames. */
export function checkElementIsStable(node) {
  return new Promise((resolve, reject) => {
    let lastRect;
    let stableFrames = 0;
    const check = () => {
      const element = retarget(node, 'no-follow-label');
      if (!element) return 'error:notconnected';
      const r = element.getBoundingClientRect();
      const rect = { x: r.top, y: r.left, width: r.width, height: r.height };
      if (lastRect) {
        if (rect.x !== lastRect.x || rect.y !== lastRect.y || rect.width !== lastRect.width || rect.height !== lastRect.height) return false;
        if (++stableFrames >= STABLE_FRAMES) return true;
      }
      lastRect = rect;
      return undefined;
    };
    const frame = () => {
      try {
        const result = check();
        if (result === undefined) requestAnimationFrame(frame);
        else resolve(result);
      } catch (err) {
        reject(err);
      }
    };
    requestAnimationFrame(frame);
  });
}

/** Playwright's checkElementStates: undefined when every state holds, else `{ missingState }` for the first that does not, or 'error:notconnected'. */
export async function checkElementStates(node, states) {
  if (states.includes('stable')) {
    const stable = await checkElementIsStable(node);
    if (stable === false) return { missingState: 'stable' };
    if (stable === 'error:notconnected') return 'error:notconnected';
  }
  for (const state of states) {
    if (state === 'stable') continue;
    const element = retarget(node, state === 'visible' ? 'none' : 'follow-label');
    if (!element || !element.isConnected) return 'error:notconnected';
    if (!elementState(node, state)) return { missingState: state };
  }
  return undefined;
}

const AUTO_CLOSING = new Set(['AREA', 'BASE', 'BR', 'COL', 'COMMAND', 'EMBED', 'HR', 'IMG', 'INPUT', 'KEYGEN', 'LINK', 'MENUITEM', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR']);
const BOOLEAN_ATTRIBUTES = new Set(['checked', 'selected', 'disabled', 'readonly', 'multiple']);
const oneLine = (s) => s.replace(/\n/g, '↵').replace(/\t/g, '⇆');
const trim = (s, cap) => (s.length > cap ? s.substring(0, cap - 1) + '…' : s);

/** Playwright's previewNode: the node as its call log prints it, `<div id="x" class="y">…</div>`. */
export function previewNode(node) {
  if (node.nodeType === 3) return oneLine(`#text=${node.nodeValue || ''}`);
  if (node.nodeType !== 1) return oneLine(`<${node.nodeName.toLowerCase()} />`);
  const attrs = [];
  for (const { name, value } of node.attributes) {
    if (name === 'style') continue;
    attrs.push(!value && BOOLEAN_ATTRIBUTES.has(name) ? ` ${name}` : ` ${name}="${value}"`);
  }
  attrs.sort((a, b) => a.length - b.length);
  const attrText = trim(attrs.join(''), 500);
  const tag = node.nodeName.toLowerCase();
  if (AUTO_CLOSING.has(node.nodeName)) return oneLine(`<${tag}${attrText}/>`);
  const children = node.childNodes;
  const onlyText = children.length <= 5 && [...children].every((c) => c.nodeType === 3);
  const text = onlyText ? node.textContent || '' : children.length ? '…' : '';
  return oneLine(`<${tag}${attrText}>${trim(text, 50)}</${tag}>`);
}

/**
 * Playwright's expectHitTarget: 'done' when what is at `hitPoint` is `targetElement` or inside it; else `{ hitTargetDescription }`,
 * the preview of what intercepts. OmniQA's change: a <label> whose control is the target is a hit too, unless other interactive
 * content of the label (a link, a button) is hit first: a click there activates the control, which is how a user reaches a radio
 * or a checkbox the page hides under its label (Tailwind's sr-only input in a card). @omniqa/web's hitTest says the same of the
 * point the executor answers, so the two agree on what a click reaches.
 * And a target that takes no pointer events itself (`pointer-events: none`) is hit where the element around it is what is at the
 * point: the click a user makes there is that element's, and nothing lies over the two. A switch gave the option that is selected
 * no pointer events, and a click on that option waited out its time as intercepted by the switch.
 * ponytail: the control's own point must lie on its label (the input inside the label, or the label laid over the card); a label
 * drawn elsewhere (an sr-only input beside its label) still reports what is at the input's point: click the label's point then.
 * A part of such a target that an element around it clips away counts as shown; the clip's box held against the point if that bites.
 */
export function expectHitTarget(hitPoint, targetElement) {
  const roots = [];
  let parentElement = targetElement;
  while (parentElement) {
    const root = enclosingShadowRootOrDocument(parentElement);
    if (!root) break;
    roots.push(root);
    if (root.nodeType === 9) break;
    parentElement = root.host;
  }
  let hitElement;
  for (let index = roots.length - 1; index >= 0; index--) {
    const root = roots[index];
    const elements = root.elementsFromPoint(hitPoint.x, hitPoint.y);
    const singleElement = root.elementFromPoint(hitPoint.x, hitPoint.y);
    if (singleElement && elements[0] && parentElementOrShadowHost(singleElement) === elements[0]) {
      const style = window.getComputedStyle(singleElement);
      if (style?.display === 'contents') elements.unshift(singleElement);
    }
    if (elements[0] && elements[1] === singleElement && roots.slice(index).some((r) => r.host === elements[0])) elements.shift();
    const innerElement = elements[0];
    if (!innerElement) break;
    hitElement = innerElement;
    if (index && innerElement !== roots[index - 1].host) break;
  }
  const hitParents = [];
  let interactive = false;
  while (hitElement && hitElement !== targetElement) {
    if (hitElement.nodeName === 'LABEL' && !interactive && hitElement.control === targetElement) return 'done';
    if (hitElement.matches('a[href],button,input,select,textarea,iframe,label')) interactive = true;
    hitParents.push(hitElement);
    hitElement = hitElement.assignedSlot ?? parentElementOrShadowHost(hitElement);
  }
  if (hitElement === targetElement) return 'done';
  const hitTargetDescription = previewNode(hitParents[0] || document.documentElement);
  let rootHitTargetDescription;
  let element = targetElement;
  while (element) {
    const index = hitParents.indexOf(element);
    if (index !== -1) {
      if (index === 0 && window.getComputedStyle(targetElement).pointerEvents === 'none') return 'done';
      if (index > 1) rootHitTargetDescription = previewNode(hitParents[index - 1]);
      break;
    }
    element = parentElementOrShadowHost(element);
  }
  if (rootHitTargetDescription) return { hitTargetDescription: `${hitTargetDescription} from ${rootHitTargetDescription} subtree` };
  return { hitTargetDescription };
}

const HOVER_EVENTS = new Set(['mousemove']);
const MOUSE_EVENTS = new Set(['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'auxclick', 'dblclick', 'contextmenu']);
let hitTargetInterceptor;
const interceptorListener = (event) => hitTargetInterceptor?.(event);
const addInterceptorListeners = () => {
  for (const type of [...HOVER_EVENTS, ...MOUSE_EVENTS]) window.addEventListener(type, interceptorListener, { capture: true, passive: false });
  for (const type of ['click', 'auxclick']) window.addEventListener(type, staysInTheBrowser, { capture: true, passive: false });
};
addInterceptorListeners();

// Playwright's _setupGlobalListenersRemovalDetection: document.open() (setContent, a page writing itself) keeps the execution context
// but drops every listener on the window; a new documentElement is the sign to probe for them and add them again.
{
  const probe = '__omniqa_global_listeners_check__';
  let seen = false;
  const onProbe = () => (seen = true);
  window.addEventListener(probe, onProbe);
  new MutationObserver((entries) => {
    if (!entries.some((entry) => Array.from(entry.addedNodes).includes(document.documentElement))) return;
    seen = false;
    window.dispatchEvent(new CustomEvent(probe));
    if (seen) return;
    window.addEventListener(probe, onProbe);
    addInterceptorListeners();
  }).observe(document, { childList: true });
}

/**
 * Playwright's setupHitTargetInterceptor for mouse and hover actions: checks `hitPoint` first (when given), then the first trusted
 * event's point, blocking the events that would land elsewhere. Answers 'error:notconnected', the intercepting element's preview,
 * or `{ stop }`, whose answer is 'done' or `{ hitTargetDescription }`.
 */
export function setupHitTargetInterceptor(node, action, hitPoint) {
  const element = retarget(node, 'button-link');
  if (!element || !element.isConnected) return 'error:notconnected';
  if (hitPoint) {
    const preliminary = expectHitTarget(hitPoint, element);
    if (preliminary !== 'done') return preliminary.hitTargetDescription;
  }
  const events = action === 'hover' ? HOVER_EVENTS : MOUSE_EVENTS;
  // OmniQA's: the events of a click this document has had so far, by its own count (see stop).
  const counted = () => ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].reduce((n, type) => n + (performance.eventCounts?.get(type) ?? 0), 0);
  const countedBefore = counted();
  let result;
  let listener = (event) => {
    if (!events.has(event.type) || !event.isTrusted) return;
    if (result === undefined) result = expectHitTarget({ x: event.clientX, y: event.clientY }, element);
    if (result !== 'done') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  };
  const stop = () => {
    if (hitTargetInterceptor === listener) hitTargetInterceptor = undefined;
    listener = undefined;
    if (result !== undefined || action === 'hover') return result || 'done';
    // OmniQA's (Playwright answers 'done'): none of the click's events came to this listener. They did arrive when the
    // document counted one: a listener of the page stopped them first, or a control of the browser's own took
    // them (a media element's). And they went to another document when the element is one or holds one (a frame, an
    // embed). Only otherwise the page's input is held and the click did nothing; the caller makes no second one.
    const arrived = () => counted() > countedBefore;
    if (arrived() || element.matches('iframe, frame, object, embed') || element.querySelector('iframe, frame, object, embed') !== null) return 'done';
    // Firefox counts an event a moment after it dispatched it: the count is read again for half a second before the verdict.
    return new Promise((resolve) => {
      let reads = 0;
      const again = () => (arrived() ? resolve('done') : ++reads >= 10 ? resolve('error:noevents') : setTimeout(again, 50));
      setTimeout(again, 50);
    });
  };
  hitTargetInterceptor = listener;
  return { stop };
}
