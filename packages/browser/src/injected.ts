import { readFileSync } from "node:fs";

/** In dependency order: the content tokenizer and the whitespace helpers before roleUtils, selectorUtils and queryRole after. */
const ORDER = ["cssContent.js", "stringUtils.js", "domUtils.js", "roleUtils.js", "selectorUtils.js", "roleSelectorEngine.js", "seen.js", "query.js", "guard.js", "actionability.js"];
/** What the driver calls: Playwright's functions, OmniQA's query.js and seen.js (an element by what a user sees of it) and the ported actionability.js. */
const API = ["getAriaRole", "getElementAccessibleName", "getElementAccessibleNameText", "getElementAccessibleDescription", "isElementHiddenForAria", "isElementIgnoredForAria", "beginAriaCaches", "endAriaCaches", "beginDOMCaches", "endDOMCaches", "cacheNormalizedWhitespaces", "normalizeWhiteSpace", "isElementVisible", "isElementStyleVisibilityVisible", "getElementComputedStyle", "elementText", "elementMatchesText", "getElementLabels", "queryRole", "getAriaDisabled", "getAriaChecked", "getCheckedAllowMixed", "getAriaLevel", "getAriaSelected", "getAriaExpanded", "getAriaPressed", "getReadonly", "receivesPointerEvents", "getCSSContent", "setGlobalOptions", "seen", "query", "retarget", "elementState", "fill", "selectOptions", "focusNode", "checkElementStates", "checkElementIsStable", "previewNode", "expectHitTarget", "setupHitTargetInterceptor", "ariaLine"];

let cached: string | undefined;

/** The vendored in-page code as one expression: an IIFE returning Playwright's role, name, visibility and text functions. Evaluate it once per execution context and keep the object. (tsc re-emits the files into dist with an `export {};` where a module has no export: dropped like the other export keywords.) */
export function injectedSource(): string {
  cached ??= `(() => {\n${ORDER.map((file) => readFileSync(new URL(`./injected/${file}`, import.meta.url), "utf8").replace(/^export \{\};?\s*$/gm, "").replace(/^export (default )?/gm, "")).join("\n")}\nreturn { ${API.join(", ")} };\n})()`;
  return cached;
}

let guard: string | undefined;

/**
 * What every new document runs before any script of its own (guard.js): a link to another application is not followed. As a
 * statement block: an init script on Chrome, the body of a preload script on Firefox.
 */
export function guardSource(): string {
  guard ??= `{\n${readFileSync(new URL("./injected/guard.js", import.meta.url), "utf8").replace(/^export (default )?/gm, "")}\nfor (const type of ["click", "auxclick"]) window.addEventListener(type, staysInTheBrowser, { capture: true, passive: false });\n}`;
  return guard;
}
