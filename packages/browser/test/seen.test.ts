import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Browser } from "../src/context.ts";
import type { Browser as FirefoxBrowser } from "../src/bidi/page.ts";
import type { Seen } from "../src/locator.ts";
import type { PageBase } from "../src/model.ts";
import { launchBrowser } from "./helpers.ts";
import { startSite, type Site } from "./site.ts";

// An element by what a user sees of it (injected/seen.js): what is kept of one, and what a lookup finds once the page has changed.
let site: Site;
let browser: Browser | FirefoxBrowser;
let page: PageBase;
before(async () => {
  site = await startSite();
  browser = await launchBrowser();
  page = await browser.newPage({ baseURL: site.url });
});
after(async () => {
  await browser.close();
  site.close();
});

/** What is kept of the element `css` finds on the page as it is; `step`: the words of the step that acts on it. */
const seenOf = async (css: string, o: { by?: "place" | "end"; step?: string } = {}): Promise<Seen> => {
  const seen = await page.locator(css).seen(o);
  assert.ok(seen !== null, `${css} is a control of the page`);
  return seen;
};
/** The `data-is` of the element a description finds now, or why it finds none. */
const found = async (seen: Seen): Promise<string> => (await page.getBySeen(seen).missing()) ?? `found ${await page.getBySeen(seen).getAttribute("data-is")}`;
/** Runs in the page: the changes a product makes between two runs of a test. */
const change = (fn: () => void) => page.evaluate(fn);

test("a control alone in its words is kept by its role and its words, and found whatever the page does around it", async () => {
  await page.setContent(`<main><h1>Shop</h1><nav aria-label="Top"><a href="/cart" data-is="cart">Cart</a><a href="/help">Help</a></nav><button data-is="pay">Pay now</button></main>`);
  const pay = await seenOf("[data-is=pay]");
  assert.deepEqual(pay, { role: "button", name: "Pay now", under: "Shop", in: "main", after: "link Help", before: "" });
  // One of a list is kept with its place in it, which says where it stood once its words have changed.
  assert.deepEqual(await seenOf("[data-is=cart]"), { role: "link", name: "Cart", under: "Shop", in: 'navigation "Top"', after: "", before: "link Help", item: { nth: 1, of: 2, lists: 1, row: 1, after: "", before: "button Pay now", under: "Shop", in: "main" } });
  // A wrapper, a banner before it, other class names, a new control beside it, another heading: none of them is what a user goes by.
  await change(() => {
    const button = document.querySelector("button") as HTMLElement;
    const wrap = document.createElement("div");
    wrap.className = "css-1x2y3";
    button.replaceWith(wrap);
    wrap.append(Object.assign(document.createElement("button"), { textContent: "Save for later" }), button);
    document.body.insertAdjacentHTML("afterbegin", "<div><p>We use cookies.</p><button>Accept all</button></div>");
    (document.querySelector("h1") as HTMLElement).textContent = "Checkout";
  });
  assert.equal(await found(pay), "found pay");
  // Its words, whatever their capitals and the spaces between them.
  await change(() => ((document.querySelector("[data-is=pay]") as HTMLElement).innerHTML = "PAY   <b>NOW</b>"));
  assert.equal(await found(pay), "found pay");
  await change(() => ((document.querySelector("[data-is=pay]") as HTMLElement).textContent = "Order"));
  assert.equal(await found(pay), 'no button reads "Pay now"');
});

test("a field is named by its label, its placeholder or its aria-placeholder, never by what was typed into it", async () => {
  await page.setContent(`<form><label>Email <input type="email" data-is="email"></label><input placeholder="Search products" data-is="search"><div contenteditable="true" role="textbox" aria-placeholder="Write a message" data-is="message">Hello there</div><textarea data-is="note">typed before</textarea></form>`);
  const [email, search, message, note] = [await seenOf("[data-is=email]"), await seenOf("[data-is=search]"), await seenOf("[data-is=message]"), await seenOf("[data-is=note]")];
  assert.deepEqual([email.name, email.type, search.name, message.name, message.type, note.name], ["Email", "input:email", "Search products", "Write a message", "div", ""]);
  await change(() => {
    (document.querySelector("[data-is=message]") as HTMLElement).textContent = "Another text";
    (document.querySelector("[data-is=note]") as HTMLTextAreaElement).value = "other words";
    (document.querySelector("[data-is=email]") as HTMLInputElement).value = "ada@example.com";
  });
  assert.deepEqual([await found(email), await found(search), await found(message), await found(note)], ["found email", "found search", "found message", "found note"]);
});

const TEAM = `<main><h2>Team</h2><table><tbody>
  <tr><td>Ada Lovelace</td><td>Admin</td><td><button data-is="edit-ada">Edit</button><button data-is="remove-ada">Remove</button></td></tr>
  <tr><td>Grace Hopper</td><td>Member</td><td><button data-is="edit-grace">Edit</button><button data-is="remove-grace">Remove</button></td></tr>
  <tr><td>Alan Turing</td><td>Member</td><td><button data-is="edit-alan">Edit</button><button data-is="remove-alan">Remove</button></td></tr>
</tbody></table></main>`;

test("one of several that read the same is kept with the words beside it, and found by them in another row of a longer table", async () => {
  await page.setContent(TEAM);
  const remove = await seenOf("[data-is=remove-grace]");
  assert.deepEqual(remove, { role: "button", name: "Remove", under: "Team", in: "table", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true, beside: [{ words: "Grace Hopper", apart: 1 }] }, item: { nth: 2, of: 3, lists: 1, row: 2, after: "", before: "", under: "Team", in: "table" } });
  // A new first row, the rows sorted another way, a button more in each row.
  await change(() => {
    const body = document.querySelector("tbody") as HTMLElement;
    body.insertAdjacentHTML("afterbegin", '<tr><td>Barbara Liskov</td><td>Member</td><td><button>Edit</button><button data-is="remove-barbara">Remove</button></td></tr>');
    body.append(body.children[1] as Element);
    for (const cell of document.querySelectorAll("td:last-child")) cell.insertAdjacentHTML("afterbegin", "<button>Invite</button>");
  });
  assert.equal(await found(remove), "found remove-grace");
  // Her row is gone: no other Remove is hers, and the second of them is not looked for.
  await change(() => (document.querySelector("[data-is=remove-grace]") as HTMLElement).closest("tr")?.remove());
  assert.equal(await found(remove), 'none that reads "Remove" has "Grace Hopper" beside it');
});

test("words that stand beside several of them are no answer", async () => {
  await page.setContent(TEAM);
  const remove = await seenOf("[data-is=remove-grace]");
  await change(() => ((document.querySelector("tr:last-child td") as HTMLElement).textContent = "Grace Hopper"));
  assert.equal(await found(remove), '2 that read "Remove" have "Grace Hopper" beside them');
});

test("two tables of the same people: the words beside it among those under its heading", async () => {
  await page.setContent(`<main><h2>Admins</h2><table><tbody><tr><td>Smith</td><td><a href="#1" data-is="admin-smith">edit</a></td></tr><tr><td>Jones</td><td><a href="#2">edit</a></td></tr></tbody></table>
    <h2>Members</h2><table><tbody><tr><td>Smith</td><td><a href="#3" data-is="member-smith">edit</a></td></tr><tr><td>Jones</td><td><a href="#4">edit</a></td></tr></tbody></table></main>`);
  const edit = await seenOf("[data-is=member-smith]");
  assert.deepEqual(edit.twin, { nth: 3, of: 4, near: 1, nearOf: 2, shows: "words", alike: 4, listed: true, scoped: true, beside: [{ words: "Smith", apart: 0 }] });
  await change(() => (document.querySelector("tbody") as HTMLElement).insertAdjacentHTML("afterbegin", '<tr><td>Brown</td><td><a href="#0">edit</a></td></tr>'));
  assert.equal(await found(edit), "found member-smith");
});

// Rows that stand side by side in one block, with no block around each: the card of a row's control is the control itself, and
// nothing but its number tells it from the others. The texts around it that its step's words cover are kept with it: a lookup
// finds it by its number, as without them, and it stands only where one of those texts still stands around it.
/** A cart: each row's words, then its button. */
const cart = (...names: string[]): string => `<main><h1>Cart</h1><div>${names.map((n) => `<span>${n}</span><span>$10</span><button data-is="${n}">Remove</button>`).join("")}</div></main>`;
/** A to-do list: each row's control, then its words (which no label ties to it). */
const todo = (...names: string[]): string => `<main><h1>To do</h1><div>${names.map((n) => `<input type="checkbox" data-is="${n}"><span>${n}</span><br>`).join("")}</div></main>`;
/** A gallery: each row's words, then a button that shows the same picture in every row. */
const gallery = (...names: string[]): string => `<main><h1>Gallery</h1><div>${names.map((n) => `<img alt="" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><span>${n}</span><button data-is="${n}"><svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>`).join("")}</div></main>`;
/** Rows of several words each, then a button that reads the same in every row. */
const rowsOf = (button: string, ...all: string[][]): string => `<main><h1>All of them</h1><div>${all.map((words) => `${words.map((w) => `<span>${w}</span>`).join("")}<button data-is="${words[0]}">${button}</button>`).join("")}</div></main><footer>Terms</footer>`;
/** Plans: each under a heading of its own, with a line of text and a button. */
const plans = (...names: string[]): string => `<main>${names.map((n) => `<h2>${n}</h2><p>Made for a ${n.toLowerCase()} team</p><button data-is="${n}">Choose</button>`).join("")}</main>`;
/** The gallery's rows, each name a heading with another one under it. */
const cards = (...names: string[]): string => `<main><h1>Chairs and more</h1>${gallery(...names).replace(/<\/?main>/g, "").replace(/<span>(\w+)<\/span>/g, "<h3>$1</h3><h4>Details</h4>")}</main>`;
/** A team: each row's name, a button in words and one without, which shows the same picture in every row. */
const members = (...names: string[]): string => `<main><h1>Team</h1><div>${names.map((n) => `<span>${n}</span><button>Rename</button><button data-is="${n}"><svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>`).join("")}</div></main>`;
/** Two lists of rows side by side, each under a heading of its own. */
const lists = (bought: string[], saved: string[]): string => `<main>${[["Cart", bought], ["Saved for later", saved]].map(([title, names]) => `<h2>${title as string}</h2><div>${(names as string[]).map((n) => `<span>${n}</span><span>$10</span><button data-is="${n}">Remove</button>`).join("")}</div>`).join("")}</main>`;
/** Who may read and who may write: each row's name, then two checkboxes that nothing tells apart. */
const access = (...names: string[]): string => `<main><h1>Access</h1><div>${names.map((n) => `<span>${n}</span><input type="checkbox" data-is="${n} reads"><input type="checkbox" data-is="${n} writes">`).join("")}</div></main>`;
/** Tasks: each row's name and a link, then a checkbox that no label ties to them. */
const tasks = (...names: string[]): string => `<main><h1>Tasks</h1><div>${names.map((n) => `<span>${n}</span><a href="#rename">Rename</a><input type="checkbox" data-is="${n}">`).join("")}</div></main>`;
/** A chat: each message, then its Copy button. */
const chat = (...messages: string[]): string => `<main>${messages.map((m, k) => `<p>${m}</p><button data-is="${k + 1}">Copy</button>`).join("")}</main>`;
/** What a description finds on a page of these rows. */
const foundOn = async (html: string, seen: Seen): Promise<string> => {
  await page.setContent(html);
  return found(seen);
};
/** What a description finds on a page, and what it finds there without the texts around its element, as 0.41.0 keeps it. */
const both = async (html: string, seen: Seen): Promise<[string, string]> => {
  const { between: _, ...plain } = seen;
  return [await foundOn(html, seen), await found(plain)];
};

test("of rows that stand side by side, one of several that read the same keeps the texts around it that its step's words cover: it is found by its number, as without them, and stands only where one of them stands around it and none around another", async () => {
  await page.setContent(cart("Lamp", "Chair", "Desk"));
  const remove = await seenOf("[data-is=Chair]", { step: "Remove the Chair from the cart" });
  // "Chair" stands before it and the step says it. "$10" holds no letter, and the step says nothing of the next row.
  assert.deepEqual(remove, { role: "button", name: "Remove", under: "Cart", in: "main", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true }, between: { after: ["Chair"], before: [] }, item: { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "Cart", in: "main" } });
  // The second of three is still the Chair's: the page as it was, its rows turned around, a line or a button more in every row.
  const more = (html: string): string => cart("Lamp", "Chair", "Desk").replaceAll('<button data-is', `${html}<button data-is`);
  for (const html of [cart("Lamp", "Chair", "Desk"), cart("Desk", "Chair", "Lamp"), more("<span>In stock</span>"), more("<button>Save for later</button>")]) assert.deepEqual(await both(html, remove), ["found Chair", "found Chair"], html);
  // More rows or fewer: their number says nothing then, with the texts as without them.
  for (const [html, n] of [[cart("Rug", "Lamp", "Chair", "Desk"), 4], [cart("Lamp", "Chair", "Desk", "Rug"), 4], [cart("Lamp", "Chair", "Rug", "Desk"), 4], [cart("Chair", "Desk"), 2], [cart("Lamp", "Chair"), 2]] as const) {
    assert.deepEqual(await both(html, remove), [`${n} read "Remove", 3 when recorded`, `${n} read "Remove", 3 when recorded`], html);
  }
  // Three rows in another order, or another row in the Chair's place: the second of three is another row's, and 0.41.0 takes it.
  assert.deepEqual(await both(cart("Chair", "Desk", "Lamp"), remove), ['number 1 of the 3 that read "Remove" stands after "Chair", and number 2 was found by its place among the same', "found Desk"]);
  assert.deepEqual(await both(cart("Lamp", "Rug", "Desk"), remove), ['no text around those that read "Remove" reads "Chair"', "found Rug"]);
  assert.deepEqual(await both(cart("Lamp", "Armchair", "Desk"), remove), ['no text around those that read "Remove" reads "Chair"', "found Armchair"]);
  // Two rows read "Chair" now: the one at its number, and another.
  assert.deepEqual(await both(cart("Lamp", "Chair", "Chair"), remove), ['number 3 of the 3 that read "Remove" stands after "Chair" too, and number 2 was found by its place among the same', "found Chair"]);
  // The limit: the Chair has lost its button, and a new row stands below it. The second of three is the Rug's, and it stands after "Chair" too.
  assert.deepEqual(await both(cart("Lamp", "Chair", "Rug", "Desk").replace('<button data-is="Chair">Remove</button>', ""), remove), ["found Rug", "found Rug"]);
  // What the page says outside the block of the rows is not around one of them: a "Chair" above the list, or below it.
  const seen = '<aside>Seen last: <a href="#chair">Chair</a></aside>';
  assert.deepEqual([await foundOn(`${seen}${cart("Lamp", "Chair", "Desk")}`, remove), await foundOn(`${cart("Lamp", "Chair", "Desk")}${seen}`, remove)], ["found Chair", "found Chair"]);
});

test("the texts a step's words cover are kept, each on its side, and no other: an order by its number and not by its status, the words after a control that stands before them, a status where the step says it", async () => {
  await page.setContent(rowsOf("Cancel", ["Order 1003", "Pending"], ["Order 1002", "Shipped"], ["Order 1001", "Delivered"]));
  assert.deepEqual((await seenOf('[data-is="Order 1002"]', { step: "Cancel order 1002" })).between, { after: ["Order 1002"], before: [] });
  assert.deepEqual((await seenOf('[data-is="Order 1002"]', { step: "Cancel the order 1002 that has shipped" })).between, { after: ["Order 1002", "Shipped"], before: [] });
  // A control before its words: the words the step says stand after it. Two that stand between words of the step: each side has its own.
  await page.setContent(todo("Lamp", "Chair", "Desk"));
  const check = await seenOf("[data-is=Chair]", { step: "Tick off the Chair" });
  assert.deepEqual(check, { role: "checkbox", name: "", under: "To do", in: "main", after: "", before: "", bare: { gap: 2, run: 3, nth: 2, of: 3 }, between: { after: [], before: ["Chair"] }, item: { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "To do", in: "main" } });
  assert.deepEqual(await both(todo("Chair", "Lamp", "Desk"), check), ['number 1 of the 3 without words stands before "Chair", and number 2 was found by its neighbours', "found Lamp"]);
  await page.setContent(`<main><div><span>Lamp</span><button data-is="first">Swap</button><span>Chair</span><button data-is="second">Swap</button><span>Desk</span></div></main>`);
  assert.deepEqual([(await seenOf("[data-is=first]", { step: "Swap the Lamp and the Chair" })).between, (await seenOf("[data-is=second]", { step: "Swap the Lamp and the Chair" })).between], [{ after: ["Lamp"], before: ["Chair"] }, { after: ["Chair"], before: [] }]);
  // A step's words cover a text where they say more than half of its words, whatever their capitals. A sign that goes with a
  // letter is a part of its word.
  const covered = async (words: string, step: string): Promise<boolean> => {
    await page.setContent(cart("Lamp", words, "Desk"));
    return (await seenOf(`[data-is="${words}"]`, { step })).between !== undefined;
  };
  assert.deepEqual([await covered("Blue office chair", "Remove the OFFICE CHAIR"), await covered("Blue office chair", "Remove the chair"), await covered("Order 1002", "Cancel the last order")], [true, false, false]);
  assert.deepEqual([await covered("Video 3", "Remove video 3"), await covered("Video 3", "Remove the last video"), await covered("कुर्सी", "कार्ट से कुर्सी हटाओ")], [true, false, true]);
  // A word of one character covers a text only where the step writes it as the page does, capitals too: a size "M", and not
  // the "a" every sentence has.
  assert.deepEqual([await covered("M", "Remove the M"), await covered("M", "Remove the m"), await covered("A", "Remove a row"), await covered("A", "Remove the row A")], [true, false, false, true]);
  // What tells the row is kept with what the step says of it besides: the size and that it is in stock. In stock is another size
  // on a later day: its number finds the M's button as before, and the texts say that the step's row may be another one.
  const sizes = (...stock: string[]): string => rowsOf("Choose", ...["S", "M", "L"].map((size, k) => [size, stock[k] as string]));
  await page.setContent(sizes("Sold out", "In stock", "Sold out"));
  const choose = await seenOf("[data-is=M]", { step: "Choose the M that is in stock" });
  assert.deepEqual(choose.between, { after: ["M", "In stock"], before: [] });
  assert.deepEqual(await both(sizes("Sold out", "In stock", "In stock"), choose), ['number 3 of the 3 that read "Choose" stands after "In stock" too, and number 2 was found by its place among the same', "found M"]);
  assert.deepEqual(await both(sizes("In stock", "Sold out", "Sold out"), choose), ['number 1 of the 3 that read "Choose" stands after "In stock", and number 2 was found by its place among the same', "found M"]);
  assert.deepEqual(await both(sizes("Sold out", "Sold out", "Sold out"), choose), ["found M", "found M"]);
  // A step's words can cover a status: the verb "Open" is the first row's status, and of its name "Fix login" the step says
  // half. The step is planned again once another row is open.
  await page.setContent(rowsOf("Menu", ["Fix login", "Open"], ["Add tests", "Closed"], ["Write docs", "Draft"]));
  const menu = await seenOf('[data-is="Fix login"]', { step: "Open the menu of the login issue" });
  assert.deepEqual(menu.between, { after: ["Open"], before: [] });
  assert.deepEqual(await both(rowsOf("Menu", ["Fix login", "In review"], ["New issue", "Open"], ["Write docs", "Draft"]), menu), ['number 2 of the 3 that read "Menu" stands after "Open", and number 1 was found by its place among the same', "found Fix login"]);
});

test("a text that stands around another of those alike too says nowhere which it is, and is not kept; said twice in one row it is that row's, once", async () => {
  // A product's picture and its title say the same words.
  const pictured = cart("Lamp", "Chair", "Desk").replace(/<span>([A-Z]\w+)<\/span>/g, '<img alt="$1" width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">$&');
  await page.setContent(pictured);
  const remove = await seenOf("[data-is=Chair]", { step: "Remove the Chair" });
  assert.deepEqual([remove.between, await found(remove)], [{ after: ["Chair"], before: [] }, "found Chair"]);
  await page.setContent(`${cart("Lamp", "Chair", "Desk")}<aside>Seen last: <a href="#chair">Chair</a></aside>`);
  assert.equal((await seenOf("[data-is=Chair]", { step: "Remove the Chair" })).between, undefined);
  await page.setContent(cart("Chair", "Lamp", "Chair"));
  assert.equal((await seenOf("[data-is=Lamp]", { step: "Remove the Lamp and the Chair" })).between?.before.length, 0);
});

test("a button without words that shows the same picture in every row keeps the texts its step's words cover like one in words, on top of what 0.41.0 keeps of it, its item of its list too", async () => {
  const step = "Open the menu of the Chair";
  await page.setContent(gallery("Lamp", "Chair", "Desk"));
  const open = await seenOf("[data-is=Chair]", { step });
  const { between, ...rest } = open;
  assert.deepEqual([open.name, open.bare?.alike, between, rest], ["", 3, { after: ["Chair"], before: [] }, await seenOf("[data-is=Chair]")]);
  assert.deepEqual(await both(gallery("Lamp", "Chair", "Desk"), open), ["found Chair", "found Chair"]);
  assert.deepEqual(await both(gallery("Chair", "Lamp", "Desk"), open), ['number 1 of the 3 without words that show its picture stands after "Chair", and number 2 was found by its picture and its neighbours', "found Lamp"]);
  assert.deepEqual(await both(gallery("Lamp", "Rug", "Desk"), open), ['no text around those without words that show its picture reads "Chair"', "found Rug"]);
  // Rows with a button in words and one without in each: nothing the second shows, and no control beside it, tells it from the
  // others, and it is kept by its item of its list. The texts are kept on top of that, and asked of the control in that item.
  await page.setContent(members("Ada", "Grace", "Alan"));
  const plain = await seenOf("[data-is=Grace]");
  const menu = await seenOf("[data-is=Grace]", { step: "Open the menu of Grace" });
  assert.deepEqual([plain.by, menu], ["item", { ...plain, between: { after: ["Grace"], before: [] } }]);
  // A new first row: every item of the list is another one now, and a list of another length is a miss with the texts and
  // without them. Another member in Grace's place: it is that one's.
  assert.deepEqual(await both(members("Zoe", "Ada", "Grace", "Alan"), menu), ["its list has 8 items, 6 when recorded", "its list has 8 items, 6 when recorded"]);
  assert.deepEqual(await both(members("Ada", "Zoe", "Alan"), menu), ['no text around those without words that show its picture reads "Grace"', "found Zoe"]);
  assert.deepEqual(await both(members("Ada", "Grace", "Zoe"), menu), ["found Grace", "found Grace"]);
});

test("the last one left of those alike has no other one beside it, and what stands around it is the page on its side", async () => {
  await page.setContent(tasks("Write docs", "Fix login"));
  const select = await seenOf('[data-is="Fix login"]', { step: "Select Fix login" });
  assert.deepEqual([select.name, select.after, select.between], ["", "link Rename", { after: ["Fix login"], before: [] }]);
  // The row above is gone, or its own: one checkbox is left after a "Rename", and 0.41.0 takes it.
  assert.deepEqual(await both(tasks("Fix login"), select), ["found Fix login", "found Fix login"]);
  assert.deepEqual(await both(tasks("Write docs"), select), ['no text around those without words reads "Fix login"', "found Write docs"]);
});

test("the texts around a control in a shape this version does not write are read as none: a lookup goes by what else is kept, and never fails on them", async () => {
  await page.setContent(cart("Lamp", "Chair", "Desk"));
  const { between: _, ...plain } = await seenOf("[data-is=Chair]", { step: "Remove the Chair from the cart" });
  for (const between of [{ after: "Chair", before: "Desk", apart: { after: 0 } }, { after: "Chair", before: "Desk" }, { after: ["Chair"] }, { after: ["Chair"], before: "Desk" }, { after: [{ words: "Chair", past: "" }], before: [] }, { after: [], before: [] }, { texts: ["Chair"] }, "Chair", 2, null]) {
    const other = { ...plain, between } as unknown as Seen;
    // Its number among the three that read the same, while they are three: what 0.41.0 goes by.
    assert.deepEqual([await foundOn(cart("Lamp", "Chair", "Desk"), other), await foundOn(cart("Rug", "Lamp", "Chair"), other), await foundOn(cart("Lamp", "Chair"), other)], ["found Chair", "found Lamp", '2 read "Remove", 3 when recorded'], JSON.stringify(between));
  }
});

test("under which heading the one at its number stands is asked as without the texts: among those under its heading where they stood under several, and not where all of them stood under one", async () => {
  await page.setContent(lists(["Lamp", "Chair", "Desk"], ["Rug", "Sofa"]));
  const remove = await seenOf("[data-is=Chair]", { step: "Remove the Chair from the cart" });
  assert.deepEqual([remove.under, remove.twin?.near, remove.twin?.nearOf, remove.between], ["Cart", 2, 3, { after: ["Chair"], before: [] }]);
  // The Chair is saved for later: three stood under "Cart", and one does now.
  assert.deepEqual(await both(lists(["Lamp"], ["Rug", "Sofa", "Chair", "Desk"]), remove), ['5 read "Remove", 5 when recorded', '5 read "Remove", 5 when recorded']);
  // The limit: all three stood under one heading, so their number on the whole page is taken, with the texts as without them.
  // The Chair's is the second of three still, and takes it off another list now.
  await page.setContent(lists(["Lamp", "Chair", "Desk"], []));
  const only = await seenOf("[data-is=Chair]", { step: "Remove the Chair from the cart" });
  assert.deepEqual(await both(lists(["Lamp"], ["Chair", "Desk"]), only), ["found Chair", "found Chair"]);
});

test("the only one of them under its heading is told by that, and keeps no texts around it", async () => {
  await page.setContent(plans("Small", "Growing", "Large"));
  const choose = await seenOf("[data-is=Growing]", { step: "Choose the plan made for a growing team" });
  assert.deepEqual([choose.between, await found(choose)], [undefined, "found Growing"]);
  for (const now of [plans("Small", "Growing"), plans("Small", "Growing", "Middle", "Large"), plans("Large", "Growing", "Small")]) assert.equal(await foundOn(now, choose), "found Growing");
});

test("what a step says of the list covers no row's text: its heading, in one piece or in two, one above that, or a word of the navigation; a heading of the row's own is that row's", async () => {
  // Each page has the first row's control described by a step that says the list alone, and by one that says the row too.
  const nav = '<nav><a href="#home">Home</a><a href="#cart">Cart</a></nav>', rows = cart("Lamp", "Chair", "Desk").replace(/<\/?main>/g, "");
  for (const html of [cart("Lamp", "Chair", "Desk"), rows.replace(/<\/?div>/g, ""), rows.replace("Cart</h1>", "Cart <span>(3 items)</span></h1>").replace(/<\/?div>/g, ""), rows.replace("</h1>", "</h1><h2>Furniture</h2>").replace(/<\/?div>/g, ""), `${nav}<main>${rows.replace("Cart</h1>", "Your things</h1>")}</main>`]) {
    await page.setContent(html);
    const [list, row] = [await seenOf("[data-is=Lamp]", { step: "Remove the first item from the cart" }), await seenOf("[data-is=Lamp]", { step: "Remove the Lamp from the cart" })];
    assert.deepEqual([list.between, row.between], [undefined, { after: ["Lamp"], before: [] }], html);
  }
  // Cards titled by a heading each, with a button that shows the same picture in each: the title is the row's.
  await page.setContent(cards("Lamp", "Chair", "Desk"));
  const open = await seenOf("[data-is=Chair]", { step: "Open the menu of the Chair" });
  assert.deepEqual([open.under, open.between, await found(open)], ["Details", { after: ["Chair"], before: [] }, "found Chair"]);
  assert.equal((await both(cards("Chair", "Lamp", "Desk"), open))[0], 'number 1 of the 3 without words that show its picture stands after "Chair", and number 2 was found by its picture and its neighbours');
});

test("of several in one row that nothing tells apart, the first after the row's words keeps them and the others keep none: each is its number among them, as before", async () => {
  await page.setContent(access("Ada", "Grace"));
  const kept: Record<string, Seen> = {};
  for (const is of ["Ada reads", "Ada writes", "Grace reads"]) kept[is] = await seenOf(`[data-is="${is}"]`, { step: `Let ${is.split(" ")[0]} in` });
  assert.deepEqual(Object.values(kept).map((box) => box.between), [{ after: ["Ada"], before: [] }, undefined, { after: ["Grace"], before: [] }]);
  for (const [is, box] of Object.entries(kept)) assert.equal(await found(box), `found ${is}`);
  // The two rows change places: the first of four is Grace's.
  assert.deepEqual(await both(access("Grace", "Ada"), kept["Ada reads"] as Seen), ['number 3 of the 4 without words stands after "Ada", and number 1 was found by its neighbours', "found Grace reads"]);
  assert.deepEqual(await both(access("Grace", "Ada"), kept["Ada writes"] as Seen), ["found Grace writes", "found Grace writes"]);
});

test("a step that says no text around its element keeps none: it is described and found as 0.41.0 did, by its number among the same while they are as many", async () => {
  // What a step in other words says, and one that says the list alone: the heading a control stands under is no row's text.
  await page.setContent(cart("Lamp", "Chair", "Desk"));
  const remove = await seenOf("[data-is=Chair]");
  assert.deepEqual(remove, { role: "button", name: "Remove", under: "Cart", in: "main", twin: { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true }, item: { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "Cart", in: "main" } });
  for (const step of ["", "Remove the second item from the cart", "Take the seat out"]) assert.deepEqual(await seenOf("[data-is=Chair]", { step }), remove, step);
  const first = await seenOf("[data-is=Lamp]", { step: "Remove the first item from the cart" });
  assert.deepEqual([first.between, await found(first)], [undefined, "found Lamp"]);
  assert.equal(await foundOn(cart("Rug", "Chair", "Desk"), first), "found Rug");
  assert.equal(await foundOn(cart("Rug", "Lamp", "Chair", "Desk"), remove), '4 read "Remove", 3 when recorded');
  assert.equal(await foundOn(cart("Chair", "Lamp", "Desk"), remove), "found Lamp");
  await page.setContent(todo("Lamp", "Chair", "Desk"));
  const done = await seenOf("[data-is=Chair]", { step: "Tick off the second one" });
  assert.deepEqual(done, { role: "checkbox", name: "", under: "To do", in: "main", after: "", before: "", bare: { gap: 2, run: 3, nth: 2, of: 3 }, item: { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "To do", in: "main" } });
  assert.equal(await foundOn(todo("Rug", "Lamp", "Chair", "Desk"), done), "4 without words, 3 when recorded");
  assert.equal(await foundOn(todo("Chair", "Lamp", "Desk"), done), "found Lamp");
});

test("what a product writes is kept in no recording: of a chat, the question a step says and no word of the reply under it, and nothing at all where the step says a place", async () => {
  const question = "How long does delivery take?";
  await page.setContent(chat(question, "Two days within the city."));
  const copy = await seenOf("[data-is='1']", { step: "Copy my question about how long delivery takes" });
  assert.deepEqual([copy.between, await found(copy)], [{ after: [question], before: [] }, "found 1"]);
  // The next run: another reply. With a greeting before the question there are three of them, and their number says nothing.
  assert.deepEqual(await both(chat(question, "Usually 48 hours, longer abroad."), copy), ["found 1", "found 1"]);
  assert.deepEqual(await both(chat("Hello, how can I help?", question, "Usually 48 hours, longer abroad."), copy), ['3 read "Copy", 2 when recorded', '3 read "Copy", 2 when recorded']);
  await page.setContent(chat("Hello, what shall we talk about?", "Once there was a fox who could not sleep."));
  const last = await seenOf("[data-is='2']", { step: "Copy the last answer" });
  assert.deepEqual([last.between, await foundOn(chat("Hi there.", "The last train left without a sound."), last)], [undefined, "found 2"]);
});

test("the picture and the title of a card read the same: the one that is a picture", async () => {
  await page.setContent(`<main><h1>Mugs</h1><article><a href="/blue" data-is="picture"><img alt="Blue mug" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><h3><a href="/blue" data-is="title">Blue mug</a></h3></article></main>`);
  const [picture, title] = [await seenOf("[data-is=picture]"), await seenOf("[data-is=title]")];
  assert.deepEqual([picture.twin, title.twin].map((t) => [(t as { shows: string }).shows, (t as { alike: number }).alike]), [["picture", 1], ["words", 1]]);
  await change(() => (document.querySelector("article") as HTMLElement).append(document.querySelector("[data-is=picture]") as HTMLElement));
  assert.deepEqual([await found(picture), await found(title)], ["found picture", "found title"]);
});

test("a look-alike elsewhere on the page: the one under its heading, then the one between its neighbours", async () => {
  await page.setContent(`<header><a href="/">Home</a></header><main><h2>Plans</h2><section><a href="/pro">Pro</a><button data-is="choose">Choose</button><a href="/terms">Terms</a></section></main>`);
  const choose = await seenOf("[data-is=choose]");
  await change(() => document.body.insertAdjacentHTML("afterbegin", "<div><button>Choose</button></div>"));
  assert.equal(await found(choose), "found choose");
  // One more under the same heading: the one that stands where it stood.
  await change(() => (document.querySelector("section") as HTMLElement).insertAdjacentHTML("beforeend", "<a href='/team'>Team</a><button>Choose</button>"));
  assert.equal(await found(choose), "found choose");
  await change(() => (document.querySelector("[data-is=choose]") as HTMLElement).insertAdjacentHTML("afterend", "<a href='/new'>New</a>"));
  assert.equal(await found(choose), '3 read "Choose", one when recorded');
});

const ICONS = `<main><form><textarea aria-label="Message" data-is="box"></textarea>
  <button data-is="attach"><svg width="16" height="16"><path d="M1 1h14v14z"/></svg></button>
  <button data-is="send"><svg width="16" height="16"><path d="M2 8l12-6-4 12z"/></svg></button><a href="/help">Help</a></form></main>`;

test("a control without words is kept by its picture and by the named ones beside it", async () => {
  await page.setContent(ICONS);
  const send = await seenOf("[data-is=send]");
  assert.deepEqual({ ...send, bare: { ...(send.bare as object), picture: "" } }, { role: "button", name: "", in: "form", after: "textbox Message", before: "link Help", bare: { gap: 2, run: 2, nth: 2, of: 2, picture: "", alike: 1 }, item: { nth: 2, of: 2, lists: 1, row: 1, after: "textbox Message", before: "link Help", in: "main" } });
  // Another icon button before it: its picture is still the only one of its kind.
  await change(() => (document.querySelector("[data-is=attach]") as HTMLElement).insertAdjacentHTML("beforebegin", '<button><svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>'));
  assert.equal(await found(send), "found send");
  // A second button with its picture elsewhere: the one that stands between the same named controls.
  await change(() => document.body.insertAdjacentHTML("afterbegin", '<button><svg width="16" height="16"><path d="M2 8l12-6-4 12z"/></svg></button>'));
  assert.equal(await found(send), "2 without words show its picture, 1 when recorded");
});

test("a control whose picture changed is the one that stands exactly where it stood", async () => {
  await page.setContent(ICONS);
  const send = await seenOf("[data-is=send]");
  await change(() => (document.querySelector("[data-is=send] path") as SVGPathElement).setAttribute("d", "M4 2h3v12H4z"));
  assert.equal(await found(send), "found send");
  await change(() => (document.querySelector("[data-is=attach]") as HTMLElement).remove());
  assert.equal(await found(send), "no button without words shows its picture");
});

/** A chat's message box and the buttons without words beside it: the send button is drawn on a gradient, a lighter one under the pointer. */
const CHAT = `<style>
  button { width: 40px; height: 40px; border: 0 }
  .send { background-image: linear-gradient(rgb(200, 0, 200), rgb(120, 0, 200)) }
  .send:hover { background-image: linear-gradient(rgb(230, 90, 230), rgb(160, 80, 230)) }
</style><main><form><textarea aria-label="Message"></textarea>
  <button data-is="menu"><svg width="16" height="16"><use href="#icons-menu"/></svg></button>
  <button class="send" data-is="send"><svg width="16" height="16"><use href="#icons-send"/></svg></button>
  <button data-is="call"><svg width="16" height="16"><use href="#icons-phone"/></svg></button><a href="/terms">Terms</a></form></main>`;
/** The digest a description keeps of a picture (`digest` in injected/seen.js), for a test that writes what an earlier version kept. */
const digest = (s: string): string => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

test("a control without words is told by what it draws, never by what it is drawn on: under the pointer its background is another, and it is found there among other neighbours", async () => {
  await page.setContent(CHAT);
  await page.mouse.move(0, 0);
  const drawnOn = () => page.evaluate(() => getComputedStyle(document.querySelector("[data-is=send]") as HTMLElement).backgroundImage);
  const [send, plain] = [await seenOf("[data-is=send]"), await drawnOn()];
  // The page is a phone's: no menu beside it, an offer before the terms. And the pointer rests on it, as after the click before.
  await change(() => {
    (document.querySelector("[data-is=menu]") as HTMLElement).remove();
    (document.querySelector("a") as HTMLElement).insertAdjacentHTML("beforebegin", "<button>Upgrade</button>");
  });
  await page.locator("[data-is=send]").hover();
  assert.notEqual(await drawnOn(), plain, "the page draws it on another background under the pointer");
  assert.equal(await found(send), "found send");
  // Described under the pointer, it is the same picture, and found away from it.
  const hovered = await seenOf("[data-is=send]");
  await page.mouse.move(0, 0);
  assert.equal(await drawnOn(), plain);
  assert.equal(await found(hovered), "found send");
  assert.deepEqual(hovered.bare, { ...(send.bare as object), gap: 1, run: 2, nth: 1, of: 2 });
});

test("a recording says which picture it keeps: an earlier version's counts the background (`icon`) and is found as that version found it, this one's does not (`picture`)", async () => {
  await page.setContent(CHAT);
  await page.mouse.move(0, 0);
  const send = await seenOf("[data-is=send]");
  const { picture, icon: _, ...rest } = send.bare as { picture?: string; icon?: string };
  // As 0.45.4 digested it: what it draws, then its background as the browser computes it.
  const drawnOn = await page.evaluate(() => getComputedStyle(document.querySelector("[data-is=send]") as HTMLElement).backgroundImage);
  const old: Seen = { ...send, bare: { ...rest, icon: digest(`use:#icons-send||bg:${drawnOn}`) } };
  await change(() => (document.querySelector("[data-is=menu]") as HTMLElement).remove());
  assert.equal(await found(old), "found send");
  assert.deepEqual([typeof picture, rest], ["string", { gap: 2, run: 3, nth: 2, of: 3, alike: 1 }]);
  assert.equal(await found(send), "found send");
});

/** A picture written into the page: an svg of one shape as a `data:` address. */
const svgAs = (shape: string) => `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3C${shape}/%3E%3C/svg%3E`;

test("a control that draws nothing itself shows the picture file of its background, whatever serves it; a gradient is no picture, and a picture written into the page is told by all of it", async () => {
  await page.setContent(`<style>button { width: 24px; height: 24px; border: 0 }</style><main><h1>Player</h1>
    <button data-is="play" style="background-image: url('${site.url}/a/play.svg?v=3'), linear-gradient(#eee, #ccc)"></button>
    <button data-is="stop" style="background-image: url('${site.url}/a/stop.svg?v=3')"></button>
    <button data-is="plain" style="background-image: linear-gradient(#eee, #ccc)"></button>
    <button data-is="next" style="background-image: url(&quot;${svgAs("path d='M1 1h9'")}&quot;)"></button>
    <button data-is="last" style="background-image: url(&quot;${svgAs("path d='M5 5h3'")}&quot;)"></button>
    <button data-is="up"><img alt="" width="16" height="16" src="${svgAs("circle r='2'")}"></button>
    <button data-is="down"><img alt="" width="16" height="16" src="${svgAs("circle r='4'")}"></button><a href="/help">Help</a></main>`);
  const all = ["play", "stop", "plain", "next", "last", "up", "down"];
  const kept: Seen[] = [];
  for (const is of all) kept.push(await seenOf(`[data-is=${is}]`));
  const bare = kept.map((seen) => seen.bare as { picture?: string; alike?: number });
  assert.deepEqual([bare[2]?.picture, new Set(bare.map((b) => b.picture)).size, bare.map((b) => b.alike)], [undefined, 7, [1, 1, undefined, 1, 1, 1, 1]]);
  // Another host serves the file, another build asks it under another number, the gradient is gone; and the controls beside each are others.
  await page.evaluate((host) => {
    (document.querySelector("[data-is=play]") as HTMLElement).style.backgroundImage = `url("${host}/b/c/play.svg?v=4")`;
    (document.querySelector("h1") as HTMLElement).insertAdjacentHTML("afterend", "<button></button><a href='/new'>New</a>");
    for (const is of ["stop", "last", "down"]) (document.querySelector(`[data-is=${is}]`) as HTMLElement).insertAdjacentHTML("afterend", "<a href='/more'>More</a>");
  }, site.deadUrl);
  for (const [k, is] of all.entries()) if (is !== "plain") assert.equal(await found(kept[k] as Seen), `found ${is}`);
});

const GALLERY = `<main><h2>Videos</h2><ul>
  <li data-is="first"><a href="/v/1" data-is="first-link"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button data-is="first-menu"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>
  <li><a href="/v/2" data-is="second-link"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button data-is="second-menu"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>
  <li><a href="/v/3"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>
</ul></main>`;

test("one of many without words that look the same is kept by its item of its list, since nothing it shows finds it; what stands there is that control only while the list is as long and it has no words", async () => {
  await page.setContent(GALLERY);
  const menu = await seenOf("[data-is=second-menu]");
  assert.equal(menu.by, "item");
  assert.deepEqual(menu.item, { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "Videos", in: "main" });
  // A new first tile: every tile is another one now, and nothing says which was the second.
  await change(() => (document.querySelector("ul") as HTMLElement).insertAdjacentHTML("afterbegin", '<li><a href="/v/0"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button data-is="new-menu"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>'));
  assert.equal(await found(menu), "its list has 4 items, 3 when recorded");
  // The list as long as it was: the control of its second item.
  await change(() => (document.querySelector("ul") as HTMLElement).lastElementChild?.remove());
  assert.equal(await found(menu), "found first-menu");
  // The control at its place reads something now: it had no words, so it is another, and what it reads is a deny list's to judge.
  await change(() => (document.querySelector("[data-is=first-menu]") as HTMLElement).setAttribute("aria-label", "Delete"));
  assert.equal(await found(menu), 'the button at its place reads "Delete", and it had no words');
  await change(() => (document.querySelector("[data-is=first-menu]") as HTMLElement).removeAttribute("aria-label"));
  assert.equal(await found(menu), "found first-menu");
  await change(() => (document.querySelector("ul") as HTMLElement).replaceChildren((document.querySelector("li") as HTMLElement)));
  assert.equal(await found(menu), "0 lists where its list was, 1 when recorded");
});

test("a description finds its own element on the page it was made on: of several without words that show the same after the same named control, the one with the same control after it, else its number among them; asked for the control around an element, there is none where it would not", async () => {
  const icon = '<svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg>';
  const model = '<a href="/models/one">Model one</a>';
  // In two parts of the page that are no list; and three in a row of words, where nothing but their number tells them apart.
  await page.setContent(`<main><section>${model}<button data-is="a">${icon}</button></section><p>Some words between</p><article>${model}<button data-is="b">${icon}</button></article></main>`);
  const [a, b] = [await seenOf("[data-is=a]"), await seenOf("[data-is=b]")];
  assert.deepEqual([a.by, a.before, b.before, await found(a), await found(b)], [undefined, "link Model one", "", "found a", "found b"]);
  await page.setContent(`<main><p>${model} <button data-is="a">${icon}</button> and ${model} <button data-is="b">${icon}</button> and ${model} <button data-is="c">${icon}</button> or ${model}</p></main>`);
  for (const is of ["a", "b", "c"]) {
    const seen = await seenOf(`[data-is=${is}]`);
    assert.deepEqual([seen.by, await found(seen)], ["item", `found ${is}`], "one of a row of the same is kept by its item of the row");
  }
  // The same three in three parts of the page: no list to have a place in, so the first two are found by their number.
  await page.setContent(`<main><section>${model}<button data-is="a">${icon}</button></section><article>${model}<button data-is="b">${icon}</button></article><aside>${model}<button data-is="c">${icon}</button></aside></main>`);
  for (const is of ["a", "b", "c"]) {
    const seen = await seenOf(`[data-is=${is}]`);
    assert.deepEqual([seen.by, await found(seen)], [undefined, `found ${is}`]);
  }
  // The words inside a card are the card, for a caller that had them in its place (an earlier version's recording); words in no control are nothing.
  await page.setContent(`<style>.hand { cursor: pointer }</style><main><div class="hand" data-is="card"><b>Blue widget</b></div><button data-is="go"><span>Go</span></button><p>Plain words</p></main>`);
  const [card, go] = [await page.locator("b").seen({ around: true }), await page.locator("span").seen({ around: true })];
  assert.deepEqual([card?.role, card?.name, go?.name, await page.locator("b").seen(), await page.locator("p").seen({ around: true })], ["clickable", "Blue widget", "Go", null, null]);
  assert.deepEqual([await found(card as Seen), await found(go as Seen)], ["found card", "found go"]);
});

test("a step that names a place is kept by the item of its list, whatever stands there reads", async () => {
  await page.setContent(`<main><h2>Projects</h2><ul><li><a href="/p/1" data-is="first">Apollo</a></li><li><a href="/p/2" data-is="second">Gemini</a></li></ul><h2>Archive</h2><ul><li><a href="/p/8">Mercury</a></li><li><a href="/p/9">Vostok</a></li></ul></main>`);
  const first = await seenOf("[data-is=first]", { by: "place" });
  assert.deepEqual([first.name, first.by, first.item], ["Apollo", "place", { nth: 1, of: 2, lists: 1, row: 1, as: "item", after: "", before: "link Mercury", under: "Projects", in: "main" }]);
  // By its words it is found where its words went; by its place, the item that stands first now.
  const named = await seenOf("[data-is=first]");
  await change(() => (document.querySelector("ul") as HTMLElement).insertAdjacentHTML("afterbegin", '<li><a href="/p/0" data-is="newest">Skylab</a></li>'));
  assert.deepEqual([await found(first), await found(named)], ["found newest", "found first"]);
  // The two sections change places: its list is still the one under its heading.
  await change(() => (document.querySelector("main") as HTMLElement).append(document.querySelector("h2") as HTMLElement, document.querySelector("ul") as HTMLElement));
  assert.equal(await found(first), "found newest");
  // A control that is in no list has no place to be kept by.
  await page.setContent(`<main><button data-is="only">Save</button></main>`);
  assert.equal(await page.locator("[data-is=only]").seen({ by: "place" }), null);
});

/** A page with one list, of messages named `a`, `b`… */
const messages = (...all: string[]) => page.setContent(`<main><h2>Messages</h2><ul>${all.map((is) => `<li><a href="#${is}" data-is="${is}">Message ${is}</a></li>`).join("")}</ul></main>`);
/** A place as a recording keeps it once it is known to count from the start alone: without the other count. */
const fromItsStart = (seen: Seen): Seen => {
  const { from: _, ...item } = seen.item as NonNullable<Seen["item"]>;
  return { ...seen, item };
};
/** The same list with a link that writes a new message as its first item. */
const afterNew = (...all: string[]) => page.setContent(`<main><h2>Messages</h2><ul><li><a href="#new" data-is="new">New message</a></li>${all.map((is) => `<li><a href="#${is}" data-is="${is}">Message ${is}</a></li>`).join("")}</ul></main>`);

test("a place counted from the end of its list is the item as far from the last one as it was: a new last item is the last, a new first one changes nothing, and a list too short for it is a miss", async () => {
  await messages("a", "b", "c", "d");
  // The last three as a step counts them from the end, and the third as one counts it from the start.
  const [last, second, third, fromStart] = [await seenOf("[data-is=d]", { by: "end" }), await seenOf("[data-is=c]", { by: "end" }), await seenOf("[data-is=b]", { by: "end" }), fromItsStart(await seenOf("[data-is=c]", { by: "place" }))];
  // Its number and its list's length are counted from the start as any item's, and the end the step counts from is kept beside them.
  assert.deepEqual([last.name, last.by, last.item], ["Message d", "place", { nth: 4, of: 4, lists: 1, row: 1, as: "item", after: "", before: "", under: "Messages", in: "main", from: "end" }]);
  assert.deepEqual([fromStart.item?.nth, "from" in (fromStart.item as object)], [3, false]);
  const all = async () => [await found(last), await found(second), await found(third), await found(fromStart)];
  assert.deepEqual(await all(), ["found d", "found c", "found b", "found c"]);
  await messages("a", "b", "c", "d", "e");
  assert.deepEqual(await all(), ["found e", "found d", "found c", "found c"], "a new last message");
  await messages("z", "a", "b", "c", "d");
  assert.deepEqual(await all(), ["found d", "found c", "found b", "found b"], "a new first message");
  await messages("a", "b", "c");
  assert.deepEqual(await all(), ["found c", "found b", "found a", "found c"], "one message fewer");
  await messages("a", "b");
  assert.deepEqual(await all(), ["found b", "found a", "its list has 2 items, and it was item 3 from the end", "its list has 2 items, and it was item 3"]);
  // One message is left, and the page says that it is an item of a list (an `li` of a `ul`): a list of one, whose last item it is.
  await messages("a");
  assert.deepEqual(await all(), ["found a", "its list has 1 items, and it was item 2 from the end", "its list has 1 items, and it was item 3 from the end", "its list has 1 items, and it was item 3"]);
  // The last row's control of its words, where the row holds several of its kind.
  await page.setContent(TEAM);
  const remove = await seenOf("[data-is=remove-alan]", { by: "end" });
  await change(() => (document.querySelector("tbody") as HTMLElement).insertAdjacentHTML("beforeend", '<tr><td>Barbara Liskov</td><td>Member</td><td><button>Edit</button><button data-is="remove-barbara">Remove</button></td></tr>'));
  assert.equal(await found(remove), "found remove-barbara");
});

test("a place keeps both counts where its step's words may have counted from the other end, for an executor says now and then that `the second to last message` counts from the start: any item but the first that was said to count from the start, and the first of several that was said to count from the end. It is found while the two counts point at one item, and is a miss once they point at two; the first of several counted from the start and every other counted from the end keep that count alone. An only item is its list's first and its last: said to count from the start it keeps both counts too, and said to count from the end that count alone", async () => {
  await messages("a", "b", "c", "d");
  const [last, third, first] = [await seenOf("[data-is=d]", { by: "place" }), await seenOf("[data-is=c]", { by: "place" }), await seenOf("[data-is=a]", { by: "place" })];
  assert.deepEqual([last.item?.from, third.item?.from, first.item?.from], ["both", "both", undefined]);
  assert.deepEqual(await seenOf("[data-is=d]", { by: "end" }), { ...last, item: { ...last.item, from: "end" } }, "said to count from the end, it counts from there alone");
  assert.deepEqual(await seenOf("[data-is=c]", { by: "end" }), { ...third, item: { ...third.item, from: "end" } }, "and so does one before it");
  assert.equal((await seenOf("[data-is=a]", { by: "end" })).item?.from, "both", "the first of four is the fourth from the end, and `the first message` may have been meant");
  assert.deepEqual([await found(last), await found(third)], ["found d", "found c"]);
  await messages("a", "b", "x", "y");
  assert.deepEqual([await found(last), await found(third)], ["found y", "found x"], "the same item from either end, whatever it reads");
  // The fourth is d and the last is e, the third is c and the second to last is d: the step may have meant the one or the other.
  await messages("a", "b", "c", "d", "e");
  assert.deepEqual([await found(last), await found(third), await found(first)], ["its list has 5 items, 4 when recorded", "its list has 5 items, 4 when recorded", "found a"]);
  // A recording keeps one count alone once a plan on such a list has shown which was meant.
  assert.deepEqual([await found(fromItsStart(third)), await found({ ...third, item: { ...third.item, from: "end" } } as Seen)], ["found c", "found d"]);
  await messages("a", "b", "c");
  assert.deepEqual([await found(last), await found(third)], ["its list has 3 items, 4 when recorded", "its list has 3 items, 4 when recorded"]);
  // Of two, the second is the last and the first is the second from the end. So is the one message after a link of its list that
  // writes a new one, though `the first message` was said of it: once a second message has come it is a miss, and not the last of them.
  await messages("a", "b");
  const fromOf = async (is: string, by: "place" | "end") => (await seenOf(`[data-is=${is}]`, { by })).item?.from;
  assert.deepEqual([await fromOf("b", "place"), await fromOf("a", "place"), await fromOf("a", "end"), await fromOf("b", "end")], ["both", undefined, "both", "end"]);
  await afterNew("a");
  const second = await seenOf("[data-is=a]", { by: "place" });
  assert.deepEqual([second.item?.nth, second.item?.of, second.item?.from], [2, 2, "both"]);
  await afterNew("b", "a");
  assert.equal(await found(second), "its list has 3 items, 2 when recorded");
  // The only item of a list is its first and its last, and `the last message` of one is said to count from the start as the last
  // of several is: it keeps both counts, and is a miss once a second message has come. Said to count from the end, it is the last.
  await messages("a");
  const [only, onlyLast] = [await seenOf("[data-is=a]", { by: "place" }), await seenOf("[data-is=a]", { by: "end" })];
  assert.deepEqual([only.item?.nth, only.item?.of, only.item?.from, onlyLast.item?.from], [1, 1, "both", "end"]);
  assert.deepEqual([await found(only), await found(onlyLast)], ["found a", "found a"]);
  await messages("x");
  assert.deepEqual([await found(only), await found(onlyLast)], ["found x", "found x"], "another only message");
  await messages("a", "b");
  assert.deepEqual([await found(only), await found(onlyLast)], ["its list has 2 items, 1 when recorded", "found b"]);
  // The one count a plan on the two has left it: the first of them, or the last.
  assert.deepEqual([await found(fromItsStart(only)), await found({ ...only, item: { ...only.item, from: "end" } } as Seen)], ["found a", "found b"]);
});

test("an only item is a list of one to a step that names a place, where the page itself says that it is an item of a list: of the two that stand there later, the place is the last where the step counts from the end, and the first or the last where it was said to count from the start, which a plan on the two settles; a lone block of plain elements has no place, and what is kept by words keeps no item of one", async () => {
  /** A page with one list of projects, named `a`, `b`… */
  const projects = (...all: string[]) => page.setContent(`<main><h2>Projects</h2><ul>${all.map((is) => `<li><a href="/p/${is}" data-is="${is}">Project ${is}</a></li>`).join("")}</ul></main>`);
  await projects("a");
  const [first, last, named] = [await seenOf("[data-is=a]", { by: "place" }), await seenOf("[data-is=a]", { by: "end" }), await seenOf("[data-is=a]")];
  assert.deepEqual([first.name, first.by, first.item], ["Project a", "place", { nth: 1, of: 1, lists: 1, row: 1, as: "item", after: "", before: "", under: "Projects", in: "main", from: "both" }]);
  assert.deepEqual([last.by, last.item], ["place", { ...first.item, from: "end" }]);
  // Kept by its words it is in no list, as before: only a place counts one item as a list.
  assert.deepEqual([named.by, named.item], [undefined, undefined]);
  assert.deepEqual([await found(first), await found(last), await found(named)], ["found a", "found a", "found a"]);
  // A second project in the same list: the one said to count from the start may be either of the two, until a plan on them has
  // left it one count (`start`); the last is the new one where that was put after the old one.
  const start = fromItsStart(first);
  await projects("b", "a");
  assert.deepEqual([await found(first), await found(start), await found(last), await found(named)], ["its list has 2 items, 1 when recorded", "found b", "found a", "found a"], "a new first project");
  await projects("a", "b");
  assert.deepEqual([await found(first), await found(start), await found(last), await found(named)], ["its list has 2 items, 1 when recorded", "found a", "found b", "found a"], "a new last project");
  // The page says it in four ways: a list's `li`, a row of a table's body, and the roles of a list's item and of a row of a table or a grid.
  const marked: [string, (...all: string[]) => string][] = [
    ["an li of an ol", (...all) => `<ol>${all.map((is) => `<li><button data-is="${is}">Open ${is}</button></li>`).join("")}</ol>`],
    ["a row of a table's body", (...all) => `<table><thead><tr><th>Name</th><th><button data-is="sort">Sort</button></th></tr></thead><tbody>${all.map((is) => `<tr><td>Order ${is}</td><td><button data-is="${is}">Open ${is}</button></td></tr>`).join("")}</tbody></table>`],
    ["a listitem", (...all) => `<div role="list">${all.map((is) => `<div role="listitem"><button data-is="${is}">Open ${is}</button></div>`).join("")}</div>`],
    ["a row of a grid", (...all) => `<div role="grid">${all.map((is) => `<div role="row"><div><button data-is="${is}">Open ${is}</button></div></div>`).join("")}</div>`],
  ];
  for (const [what, list] of marked) {
    await page.setContent(`<main><h2>Orders</h2>${list("a")}</main>`);
    const only = await page.locator("[data-is=a]").seen({ by: "place" });
    assert.deepEqual([only?.by, only?.item?.nth, only?.item?.of], ["place", 1, 1], what);
    await page.setContent(`<main><h2>Orders</h2>${list("b", "a")}</main>`);
    assert.deepEqual([await found(only as Seen), await found(fromItsStart(only as Seen))], ["its list has 2 items, 1 when recorded", "found b"], what);
  }
  // The one row of a table's head is no item of its body, and a row is one only inside a table or a grid.
  await page.setContent(`<main>${(marked[1] as (typeof marked)[number])[1]("a")}<div><div role="row"><button data-is="alone">Open</button></div></div></main>`);
  assert.deepEqual([await page.locator("[data-is=sort]").seen({ by: "place" }), await page.locator("[data-is=alone]").seen({ by: "place" })], [null, null]);
  // Nor is a grid's row of column headers one: its button to sort by is in no list, and the one row under it is a list of one.
  await page.setContent(`<main><h2>Orders</h2><div role="grid"><div role="rowgroup"><div role="row"><div role="columnheader"><button data-is="sort">Sort</button></div></div></div><div role="rowgroup"><div role="row"><div role="gridcell"><a href="/o/a" data-is="a">Order a</a></div></div></div></div></main>`);
  assert.deepEqual([await page.locator("[data-is=sort]").seen({ by: "place" }), (await page.locator("[data-is=a]").seen({ by: "place" }))?.item?.of], [null, 1]);
  // A lone block built of plain elements: nothing on the page says that it is one of a list, and it has no place as before.
  await page.setContent(`<main><h2>Projects</h2><div class="cards"><div class="card"><a href="/p/a" data-is="a">Project a</a></div></div></main>`);
  assert.deepEqual([await page.locator("[data-is=a]").seen({ by: "place" }), await page.locator("[data-is=a]").seen({ by: "end" })], [null, null]);
});

/** A side bar and the content, plain blocks that hold links both, with the projects `a`, `b`… in a list of the content. */
const shell = (...all: string[]) => page.setContent(`<div><div><ul><li><a href="/">Home</a></li><li><a href="/settings">Settings</a></li></ul></div><div><h2>Projects</h2><a href="/new">New project</a><ul>${all.map((is) => `<li><a href="/p/${is}" data-is="${is}">Project ${is}</a></li>`).join("")}</ul></div></div>`);
/** Blocks that hold a list each under a heading of their own, a block `[its heading, its items]`. */
const blocks = (...all: [string, string[]][]) => page.setContent(`<main>${all.map(([heading, items]) => `<section><h2>${heading}</h2><ul>${items.map((is) => `<li><a href="/${is}" data-is="${is}">${heading}: ${is}</a></li>`).join("")}</ul></section>`).join("")}</main>`);

test("a list of one is the nearest that the page marks, whatever the blocks around it hold: not the side bar and the content of a page, nor the sections of one project and of one team; the price is that cards with one link in a list each look the same, and a place on one stays with its card", async () => {
  // The side bar and the content are two blocks that hold links, until the list has two items of its own.
  await shell("a");
  const [either, last] = [await seenOf("[data-is=a]", { by: "place" }), await seenOf("[data-is=a]", { by: "end" })];
  assert.deepEqual(either.item, { nth: 1, of: 1, lists: 1, row: 1, as: "item", after: "link New project", before: "", under: "Projects", from: "both" });
  // The one count of it that a plan on a longer list leaves, from the start.
  const first = fromItsStart(either);
  await shell("b", "a");
  assert.deepEqual([await found(either), await found(first), await found(last)], ["its list has 2 items, 1 when recorded", "found b", "found a"]);
  await shell("a", "b");
  assert.deepEqual([await found(first), await found(last)], ["found a", "found b"]);
  // One project and one team, a section each: the first project is the first of the projects, whatever stands around them later.
  await blocks(["Projects", ["a"]], ["Teams", ["t"]]);
  const project = await seenOf("[data-is=a]", { by: "place" });
  assert.deepEqual([project.item?.of, project.item?.under], [1, "Projects"]);
  await blocks(["Projects", ["b", "a"]], ["Teams", ["t"]]);
  assert.deepEqual([await found(project), await found(fromItsStart(project))], ["its list has 2 items, 1 when recorded", "found b"], "a new first project");
  await blocks(["Favourites", ["f"]], ["Projects", ["a"]], ["Teams", ["t", "u"]]);
  assert.equal(await found(project), "found a", "a section before it, and a second team");
  // The price: plans as cards, one link in a list in each, are the same page to it. `The first plan` is the only item of its
  // card's list, and that card is found by its heading wherever it stands: not the plan that stands first on a later day.
  await blocks(["Basic", ["basic"]], ["Pro", ["pro"]]);
  const plan = await seenOf("[data-is=basic]", { by: "place" });
  await blocks(["Free", ["free"]], ["Basic", ["basic"]], ["Pro", ["pro"]]);
  assert.equal(await found(plan), "found basic");
});

test("a place stays in a list of the kind it was counted in, items the page marks, the controls themselves or plain blocks: with every project gone, the two links an empty page offers are no list of projects", async () => {
  /** The projects of an account, and what the page offers where there are none. */
  const projects = (...all: string[]) => page.setContent(`<main><h2>Projects</h2>${all.length === 0 ? `<div><p>No projects yet</p><div><a href="/new" data-is="create">Create a project</a></div><div><a href="/import" data-is="import">Import</a></div></div>` : `<ul>${all.map((is) => `<li><a href="/p/${is}" data-is="${is}">Project ${is}</a></li>`).join("")}</ul>`}</main>`);
  await projects("a", "b");
  const first = await seenOf("[data-is=a]", { by: "place" });
  assert.equal(first.item?.as, "item");
  await projects("c", "a", "b");
  assert.equal(await found(first), "found c");
  await projects();
  assert.equal(await found(first), "0 lists where its list was, 1 when recorded");
  // The other way round: a place counted among plain blocks is not found in a list the page marks, nor among bare links.
  const create = await seenOf("[data-is=create]", { by: "place" });
  assert.equal(create.item?.as, "block");
  await projects("a", "b");
  assert.equal(await found(create), "0 lists where its list was, 1 when recorded");
  await page.setContent(`<main><h2>Projects</h2><p><a href="/new" data-is="create">Create a project</a> <a href="/import" data-is="import">Import</a></p></main>`);
  assert.deepEqual([await found(create), (await seenOf("[data-is=create]", { by: "place" })).item?.as], ["0 lists where its list was, 1 when recorded", "control"]);
});

test("a place is counted in the list the page marks as one before the blocks inside one of its items: a project's name and its owner, two links of one item, are no list of two", async () => {
  /** Projects as items of a list, each with its name and its owner as links in a block of their own. */
  const projects = (...all: [string, string][]) => page.setContent(`<main><h2>Projects</h2><ul>${all.map(([name, owner]) => `<li><div><a href="/p/${name}" data-is="${name}">${name}</a></div><div><a href="/u/${owner}" data-is="${name}-owner">${owner}</a></div></li>`).join("")}</ul></main>`);
  await projects(["Apollo", "Ada"], ["Gemini", "Grace"]);
  const [first, owner] = [await seenOf("[data-is=Apollo]", { by: "place" }), await seenOf("[data-is=Apollo-owner]", { by: "place" })];
  // The first link and the second of the first project of two: not the first and the last of an item's two links.
  assert.deepEqual([first.item?.nth, first.item?.of, first.item?.row, first.item?.lists], [1, 2, 1, 1]);
  assert.deepEqual([owner.item?.nth, owner.item?.of, owner.item?.row, owner.item?.from], [1, 2, 2, undefined]);
  await projects(["Skylab", "Alan"], ["Apollo", "Ada"], ["Gemini", "Grace"]);
  assert.deepEqual([await found(first), await found(owner)], ["found Skylab", "found Skylab-owner"]);
  // The two links side by side with no block around each: the same.
  const inline = (...all: [string, string][]) => page.setContent(`<main><h2>Projects</h2><ul>${all.map(([name, its]) => `<li><a href="/p/${name}" data-is="${name}">${name}</a> by <a href="/u/${its}" data-is="${name}-owner">${its}</a></li>`).join("")}</ul></main>`);
  await inline(["Apollo", "Ada"], ["Gemini", "Grace"]);
  const named = await seenOf("[data-is=Apollo]", { by: "place" });
  await inline(["Skylab", "Alan"], ["Apollo", "Ada"], ["Gemini", "Grace"]);
  assert.equal(await found(named), "found Skylab");
  // Blocks that no list of the page holds are a list as before: the nearest ones that hold a control each.
  await page.setContent(`<main><h2>Plans</h2><div><div><a href="/basic" data-is="basic">Basic</a></div><div><a href="/pro" data-is="pro">Pro</a></div></div></main>`);
  assert.deepEqual([(await seenOf("[data-is=pro]", { by: "end" })).item?.nth, (await seenOf("[data-is=pro]", { by: "end" })).item?.as], [2, "block"]);
});

test("a place is counted in the order a user sees the items of its list: of a chat that is drawn from the bottom up, the first message is the one at the top and the last the one at the bottom, whichever of them the page holds first", async () => {
  /** A chat's messages as the page holds them, the newest first, drawn from the bottom up: the last one it holds stands at the top. */
  const drawnUp = (...held: string[]) => page.setContent(`<main><h2>Messages</h2><ul style="display: flex; flex-direction: column-reverse; margin: 0; padding: 0; list-style: none">${held.map((is) => `<li><a href="#${is}" data-is="${is}">Message ${is}</a></li>`).join("")}</ul><button>Send</button></main>`);
  await drawnUp("c", "b", "a");
  const [first, last] = [await seenOf("[data-is=a]", { by: "place" }), await seenOf("[data-is=c]", { by: "end" })];
  // What stands before the list and after it is said as the page reads, whichever way its items are drawn.
  assert.deepEqual([first.item, last.item], [{ nth: 1, of: 3, lists: 1, row: 1, as: "item", after: "", before: "button Send", under: "Messages", in: "main" }, { nth: 3, of: 3, lists: 1, row: 1, as: "item", after: "", before: "button Send", under: "Messages", in: "main", from: "end" }]);
  // A new message comes at the bottom, which the page holds before the others.
  await drawnUp("d", "c", "b", "a");
  assert.deepEqual([await found(first), await found(last)], ["found a", "found d"]);
  // A row of cards drawn from the right: the first card is the one on the left.
  const row = (...held: string[]) => page.setContent(`<main><h2>Plans</h2><div style="display: flex; flex-direction: row-reverse">${held.map((is) => `<div style="width: 120px"><a href="#${is}" data-is="${is}">Plan ${is}</a></div>`).join("")}</div></main>`);
  await row("b", "a");
  const left = await seenOf("[data-is=a]", { by: "place" });
  assert.deepEqual([left.item?.nth, left.item?.from], [1, undefined]);
  await row("c", "b", "a");
  assert.equal(await found(left), "found a");
  // A list drawn as the page holds it is counted as before.
  await messages("a", "b", "c");
  assert.deepEqual([(await seenOf("[data-is=a]", { by: "place" })).item?.nth, (await seenOf("[data-is=c]", { by: "end" })).item?.nth], [1, 3]);
  // So is one whose items have no box of their own (`display: contents`): nothing says which way they are drawn.
  await page.setContent(`<main><h2>Messages</h2><ul>${["a", "b", "c"].map((is) => `<li style="display: contents"><a href="#${is}" data-is="${is}">Message ${is}</a></li>`).join("")}</ul></main>`);
  assert.deepEqual([(await seenOf("[data-is=a]", { by: "place" })).item?.nth, (await seenOf("[data-is=c]", { by: "end" })).item?.nth], [1, 3]);
});

/** Lists under their headings, each `[its heading, its items]`: an item reads the heading's first word and its letter. */
const headed = (...all: [string, string[]][]) => page.setContent(`<main>${all.map(([heading, items]) => `<h2>${heading}</h2><ul>${items.map((is) => `<li><a href="#${is}" data-is="${is}">${heading.split(" ")[0]} ${is}</a></li>`).join("")}</ul>`).join("")}</main>`);

test("a heading that says how many its list holds is the same heading under another number: the messages under `Messages (3)` are the ones under `Messages (4)`", async () => {
  await headed(["Messages (3)", ["a", "b", "c"]], ["Drafts (3)", ["x", "y", "z"]]);
  const [first, last] = [await seenOf("[data-is=a]", { by: "place" }), await seenOf("[data-is=c]", { by: "end" })];
  assert.equal(first.item?.under, "Messages (3)");
  await headed(["Messages (4)", ["n", "a", "b", "c"]], ["Drafts (3)", ["x", "y", "z"]]);
  assert.deepEqual([await found(first), await found(last)], ["found n", "found c"]);
  // The other list is the one that has three now: a number says nothing of which list it is, and its name does.
  await headed(["Drafts (3)", ["x", "y", "z"]], ["Messages (4)", ["a", "b", "c", "d"]]);
  assert.deepEqual([await found(first), await found(last)], ["found a", "found d"]);
  // Written without brackets, the number that is the list's length is its count: `3 messages`, then `4 messages`.
  await headed(["3 messages", ["a", "b", "c"]], ["1 drafts", ["x"]]);
  const third = await seenOf("[data-is=c]", { by: "end" });
  await headed(["4 messages", ["a", "b", "c", "d"]], ["1 drafts", ["x"]]);
  assert.equal(await found(third), "found d");
  // Another number in a heading is a part of its name: the list under `Top 10` is not the one under `Top 20`.
  await headed(["Top 10", ["a", "b"]], ["Drafts", ["x"]]);
  const top = await seenOf("[data-is=a]", { by: "place" });
  await headed(["Top 20", ["a", "b"]], ["Drafts", ["x"]]);
  assert.equal(await found(top), "0 lists where its list was, 1 when recorded");
});

test("a locator that waits for a place to stand still takes the item there once its own looks have found the same one for that long on end, begins again with every other that comes, and acts on none before", async () => {
  const changing = "its list is still changing: nothing has stood at its place for 300 ms on end";
  await messages("a", "b");
  const seen = await seenOf("[data-is=b]", { by: "end" });
  const last = page.getBySeen(seen, { still: 300 });
  /** What the last of so many looks says, each a little more than 100 ms after the one before it. */
  const look = async (times: number): Promise<string | null> => {
    let said: string | null = null;
    for (; times > 0; times--) {
      await page.waitForTimeout(120);
      said = await last.missing();
    }
    return said;
  };
  assert.equal(await last.missing(), changing, "one look does not say how long it has stood there");
  // Nobody looked for a second. A page may have been busy with its next item all the while, so that counts as the time between two looks.
  await page.waitForTimeout(1_000);
  assert.equal(await last.missing(), changing);
  assert.deepEqual([await look(1), await look(1)], [changing, null]);
  assert.equal(await page.getBySeen(seen, { still: 300 }).missing(), changing, "another locator goes by its own looks");
  assert.equal(await found(seen), "found b", "one that does not wait finds it at the first");
  const put = (is: string, ms = 0) => page.evaluate((o: { is: string; ms: number }) => {
    const item = () => (document.querySelector("ul") as HTMLElement).insertAdjacentHTML("beforeend", `<li><a href="#${o.is}" data-is="${o.is}" onclick="document.title = this.dataset.is">Message ${o.is}</a></li>`);
    if (o.ms === 0) item();
    else setTimeout(item, o.ms);
  }, { is, ms });
  await put("c");
  assert.deepEqual([await look(3), await look(1), await last.getAttribute("data-is")], [changing, null, "c"]);
  // The action looks for itself: the message that comes while it waits for the one before it to stand still is the one it is done on.
  await put("d");
  await put("e", 150);
  await last.click();
  assert.equal(await page.title(), "e");
});

/** Runs in the page: draws the list as it is in new elements, now and every 1.3 seconds from then on. A click on an item writes down which one it was. */
const redrawForGood = (): void => {
  const list = document.querySelector("ul") as HTMLElement;
  list.addEventListener("click", (event) => void (document.title = (event.target as HTMLElement).dataset.is as string));
  const html = list.innerHTML;
  const draw = () => void (list.innerHTML = html);
  draw();
  setInterval(draw, 1_300);
};

test("an action by a place whose element left the page under it is done on the next one there, on a page that goes on drawing its list anew: that one counts as standing still as soon as it has stood there for that long", async () => {
  await messages("a", "b");
  const last = page.getBySeen(await seenOf("[data-is=b]", { by: "end" }), { still: 500 });
  let calls = 0;
  await last.click({ timeout: 8_000, before: async () => ++calls === 1 && page.evaluate(redrawForGood) });
  assert.equal(await page.title(), "b");
});

test("their number among the same counts only while they are as many", async () => {
  await page.setContent(`<main><h2>Sizes</h2><p><button data-is="one">Add</button> <button data-is="two">Add</button> <button data-is="three">Add</button></p></main>`);
  const two = await seenOf("[data-is=two]");
  assert.deepEqual(two.twin, { nth: 2, of: 3, near: 2, nearOf: 3, shows: "words", alike: 3, listed: true });
  assert.equal(await found(two), "found two");
  await change(() => (document.querySelector("[data-is=one]") as HTMLElement).remove());
  assert.equal(await found(two), '2 read "Add", 3 when recorded');
});

test("those alike are counted as a lookup counts them, by role and kind of control: a button and a link that stands in for one are each the only one of its kind, and a description finds its own element", async () => {
  // Both are buttons to a user and read "Add"; a lookup takes each among its own kind, and so does what is kept of it.
  await page.setContent(`<main><h2>Sizes</h2><p><button data-is="one">Add</button> or <a role="button" href="#" data-is="two">Add</a></p></main>`);
  const [one, two] = [await seenOf("[data-is=one]"), await seenOf("[data-is=two]")];
  assert.deepEqual([one.twin, two.twin, one.type, two.type], [undefined, undefined, undefined, "a"]);
  assert.deepEqual([await found(one), await found(two)], ["found one", "found two"]);
  // Two of a kind and one of another between them: each of the two is its number among the two.
  await page.setContent(`<main><h2>Sizes</h2><p><button data-is="one">Add</button> <a role="button" href="#" data-is="two">Add</a> <button data-is="three">Add</button></p></main>`);
  const three = await seenOf("[data-is=three]");
  assert.deepEqual([three.twin?.nth, three.twin?.of, three.twin?.nearOf, await found(three)], [2, 2, 2, "found three"]);
  assert.equal(await found(await seenOf("[data-is=two]")), "found two");
  // In a list whose rows hold one kind or the other: the item of each is an item of all three, and its words tell it from its kind.
  await page.setContent(`<main><ul>${["Lamp", "Chair", "Desk"].map((n, k) => `<li><span>${n}</span>${k === 1 ? `<a role="button" href="#" data-is="${n}">Add</a>` : `<button data-is="${n}">Add</button>`}</li>`).join("")}</ul></main>`);
  const [lamp, chair, desk] = [await seenOf("[data-is=Lamp]"), await seenOf("[data-is=Chair]"), await seenOf("[data-is=Desk]")];
  assert.deepEqual([lamp.twin?.of, lamp.twin?.beside, chair.twin, desk.item?.nth, desk.item?.of], [2, [{ words: "Lamp", apart: 0 }], undefined, 3, 3]);
  assert.deepEqual([await found(lamp), await found(chair), await found(desk)], ["found Lamp", "found Chair", "found Desk"]);
  // Without words: a picture that one of each kind shows is its kind's only one, and finds it where the control before it is gone.
  const dot = '<svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>';
  await page.setContent(`<main><p><a href="#before" data-is="before">Before</a><button data-is="one">${dot}</button><a role="button" href="#" data-is="two">${dot}</a><a href="#after">After</a></p></main>`);
  const drawn = await seenOf("[data-is=one]");
  assert.deepEqual([drawn.bare?.nth, drawn.bare?.of, drawn.bare?.alike], [1, 1, 1]);
  await change(() => (document.querySelector("[data-is=before]") as HTMLElement).remove());
  assert.equal(await found(drawn), "found one");
});

test("an account's value in the words is a gap in what is kept, and the lookup reads around it", async () => {
  await page.setContent(`<header><a href="/account" data-is="account">Signed in as ada@example.com</a><a href="/out">Sign out</a></header>`);
  const account = await seenOf("[data-is=account]");
  const kept = { ...account, name: "Signed in as [redacted]" };
  await change(() => ((document.querySelector("[data-is=account]") as HTMLElement).textContent = "Signed in as grace@example.com"));
  assert.deepEqual([await found(kept), await found(account)], ["found account", 'no link reads "Signed in as ada@example.com"']);
});

test("a plain element the page shows the hand cursor on is a control by its words, and so is one inside an open shadow root", async () => {
  await page.setContent(`<main><div style="cursor:pointer" data-is="card"><h3>Starter plan</h3><p>Free</p></div><div id="host"></div></main>`);
  await change(() => {
    const root = (document.querySelector("#host") as HTMLElement).attachShadow({ mode: "open" });
    root.innerHTML = '<button data-is="inner">Open the menu</button>';
  });
  const card = await seenOf("[data-is=card]");
  assert.deepEqual([card.role, card.type, card.name], ["clickable", "div", "Starter plan Free"]);
  const inner = (await page.locator("#host [data-is=inner]").seen()) as Seen;
  assert.deepEqual([inner.role, inner.name], ["button", "Open the menu"]);
  await change(() => document.body.insertAdjacentHTML("afterbegin", "<p>New here?</p>"));
  assert.deepEqual([await found(card), await found(inner)], ["found card", "found inner"]);
});

test("what is hidden, and what is no control, has no description", async () => {
  await page.setContent(`<main><button style="display:none" id="hidden">Hidden</button><p id="text">Plain words</p><div aria-hidden="true"><button id="inert">Behind</button></div><input type="password" id="secret"></main>`);
  for (const id of ["hidden", "text", "inert", "secret"]) assert.equal(await page.locator(`#${id}`).seen(), null, id);
});

test("a locator by what a user sees acts on its element, and one held on an element stays on it", async () => {
  await page.setContent(`${TEAM}<script>for (const b of document.querySelectorAll("button")) b.addEventListener("click", () => { document.title = b.dataset.is; });</script>`);
  const remove = await seenOf("[data-is=remove-alan]");
  await page.getBySeen(remove).click();
  assert.equal(await page.title(), "remove-alan");
  assert.equal(page.getBySeen(remove).toString(), "getBySeen(button 'Remove')");
  const held = await page.mainFrame().held(() => document.querySelector("[data-is=edit-ada]"));
  assert.ok(held !== null);
  // The row moves and its words change: the element is the same one.
  await change(() => {
    const row = (document.querySelector("[data-is=edit-ada]") as HTMLElement).closest("tr") as HTMLElement;
    (row.parentElement as HTMLElement).append(row);
    (document.querySelector("[data-is=edit-ada]") as HTMLElement).textContent = "Change";
  });
  await held.click();
  assert.equal(await page.title(), "edit-ada");
  assert.equal(await page.mainFrame().held(() => document.querySelector("#nothing")), null);
  await change(() => (document.querySelector("[data-is=edit-ada]") as HTMLElement).remove());
  assert.equal(await held.count(), 0);
});

const inner = (words: string): string => `<button data-is='${words}'>Pay</button>`;

test("a frame is kept by its name, or by its number among the frames while they are as many", async () => {
  await page.setContent(`<main><iframe title="Card payment" srcdoc="${inner("card")}"></iframe><iframe srcdoc="${inner("second")}"></iframe></main>`);
  const [named, bare] = [await page.locator("iframe").first().seenFrame(), await page.locator("iframe").last().seenFrame()];
  assert.deepEqual([named, bare], [{ name: "Card payment", nth: 1, of: 2 }, { name: "", nth: 2, of: 2 }]);
  const pay: Seen = { role: "button", name: "Pay", after: "", before: "" };
  assert.equal(await page.frameLocator(named as NonNullable<typeof named>).getBySeen(pay).getAttribute("data-is"), "card");
  assert.equal(await page.frameLocator(bare as NonNullable<typeof bare>).getBySeen(pay).getAttribute("data-is"), "second");
  assert.equal(await page.frameLocator(bare as NonNullable<typeof bare>).getBySeen({ ...pay, name: "Refund" }).missing(), 'no button reads "Refund"');
  // A frame more: the named one is found by its name, the other has no number to go by.
  await change(() => document.body.insertAdjacentHTML("afterbegin", "<iframe srcdoc='<p>An offer</p>'></iframe>"));
  assert.equal(await page.frameLocator(named as NonNullable<typeof named>).getBySeen(pay).getAttribute("data-is"), "card");
  assert.equal(await page.frameLocator(bare as NonNullable<typeof bare>).getBySeen(pay).missing(), "its frame: 3 frames, 2 when recorded");
});
