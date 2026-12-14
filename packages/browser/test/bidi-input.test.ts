import { test } from "node:test";
import assert from "node:assert/strict";
import { ProtocolError } from "../src/connection.ts";
import { BrowserContext, Page, type Browser } from "../src/bidi/page.ts";

/** What Firefox answers a pointer command whose document left between the press and the release. */
const NO_DOCUMENT = 'unknown error: [Exception... "(null)"  nsresult: "0x80004005 (NS_ERROR_FAILURE)"  location: "JS frame :: chrome://remote/content/external/EventUtils.js :: synthesizeMouseAtPoint :: line 788"  data: no]';

/** A page on a session that fails every input command so, after `before` (the events Firefox sent ahead of that answer). */
function pageWhoseInputFails(before: (page: Page) => void): Page {
  const session = {
    closed: false,
    on: () => () => undefined,
    send: async (method: string): Promise<unknown> => {
      if (method !== "input.performActions") return {};
      before(page);
      throw new ProtocolError(method, NO_DOCUMENT);
    },
  };
  const page: Page = new Page(new BrowserContext({ session } as unknown as Browser, "user", {}), "tab", "about:blank");
  return page;
}

test("a click whose press sends the page on is a click made: Firefox, with no document left to release the button in, fails the command after it said the navigation began", async () => {
  // Seen once in some seventeen clicks on a button that navigates at mousedown; the real browser cannot be made to do it on demand.
  const leaving = pageWhoseInputFails((page) => page.onNavigationStarted({ context: "tab", navigation: "next", url: "http://localhost/next" }));
  await leaving.mouse.click(10, 10);
  // The same answer with no navigation under the input is a failure, and stays one.
  const staying = pageWhoseInputFails(() => undefined);
  await assert.rejects(staying.mouse.click(10, 10), /NS_ERROR_FAILURE/);
});
