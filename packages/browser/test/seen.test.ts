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

/** What is kept of the element `css` finds on the page as it is. */
const seenOf = async (css: string, by?: "place"): Promise<Seen> => {
  const seen = await page.locator(css).seen(by === undefined ? {} : { by });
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
  assert.deepEqual({ ...send, bare: { ...(send.bare as object), icon: "" } }, { role: "button", name: "", in: "form", after: "textbox Message", before: "link Help", bare: { gap: 2, run: 2, nth: 2, of: 2, icon: "", alike: 1 }, item: { nth: 2, of: 2, lists: 1, row: 1, after: "textbox Message", before: "link Help", in: "main" } });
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

const GALLERY = `<main><h2>Videos</h2><ul>
  <li data-is="first"><a href="/v/1" data-is="first-link"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button data-is="first-menu"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>
  <li><a href="/v/2" data-is="second-link"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button data-is="second-menu"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>
  <li><a href="/v/3"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>
</ul></main>`;

test("one of many without words that look the same is kept by its item of its list, since nothing it shows finds it; what stands there is that control only while it has no words", async () => {
  await page.setContent(GALLERY);
  const menu = await seenOf("[data-is=second-menu]");
  assert.equal(menu.by, "item");
  assert.deepEqual(menu.item, { nth: 2, of: 3, lists: 1, row: 1, after: "", before: "", under: "Videos", in: "main" });
  // A new first tile: the second tile is another now, and the step is done on the one that stands there.
  await change(() => (document.querySelector("ul") as HTMLElement).insertAdjacentHTML("afterbegin", '<li><a href="/v/0"><img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a><button data-is="new-menu"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button><a href="/models/one">Model one</a></li>'));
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
  const first = await seenOf("[data-is=first]", "place");
  assert.deepEqual([first.name, first.by, first.item], ["Apollo", "place", { nth: 1, of: 2, lists: 1, row: 1, after: "", before: "link Mercury", under: "Projects", in: "main" }]);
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
