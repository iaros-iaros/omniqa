# Sample shop

The product the quickstart in [docs/install.md](../../docs/install.md) tests, and the shop OmniQA's own test suite runs
against: one `node:http` server, no dependencies.

```bash
bun examples/shop/server.js               # Shop on http://127.0.0.1:3000; Ctrl-C stops it
PORT=3001 bun examples/shop/server.js     # another port; PORT=0 picks a free one
```

## Accounts

Email `demo@shop.test`, password `demo-password`: the pair the quickstart puts in `.env`.

The shop keeps no user database. It signs in any email with any password that does not start with `wrong`; a password
starting with `wrong` shows "Wrong email or password", so a wrong-password test has an error to find, and so does a user
that is no email (`admin` with `admin` is nobody's account). After five wrong passwords in a row for one email the shop
stops looking at that email's passwords and answers 429 `Too many attempts`, until a sign-in that works. Sign-up answers
409 for `demo@shop.test`, as for any registered email.

Who someone is follows from the email:

| Email | Is | Order |
|---|---|---|
| `demo@shop.test`, and any other email | a member | 1 |
| `pro@shop.test` | a second member | 2 |
| `admin@shop.test` | the admin | 3 |

## Pages

| Path | Shows |
|---|---|
| `/` | the shop: a greeting (`Welcome, guest`, or `Logged in as <email>` and `Signed in`), a Widget with an Add to cart button that counts in the page, the stock it fetches from `GET /api/items` (`1 item in stock`), a link to About (on a phone a Menu button reveals it) |
| `/about` | About us, with a link to Search |
| `/search?q=<text>` | a search form and `Results for "<text>"`, the text shown as text; the page fetches the results from `GET /api/search` (without a text, everything) |
| `/go?to=<path>` | sends the visitor on to that path of the shop (`/go?to=/login`); anything that is not one (another site's address, with its scheme or without) goes to `/`. No page links to it |
| `/download?file=<name>` | a file of the shop by its name (`/download?file=terms.txt`); 404 `{ error: "no such file" }` for any other name, a path included. No page links to it |
| `/login` | the login form: Email, Password, Log in; a refused login shows the form again with the alert |
| `/orders` | a member's orders, which the page fetches from `GET /api/me`, `GET /api/orders` and `GET /api/orders/{id}`; it marks them seen (`POST /api/orders/seen`) and fetches the receipts with a token (`GET /api/token`, then `GET /api/receipts`). A guest is sent to `/login`. A signed-in member's home page links to it |
| `/cart` | a member's cart: its total (from `GET /api/cart`) and a Coupon field with an Apply button (`POST /api/cart/coupon`); `/login` for a guest. No page links to it |
| `/admin` | the users, fetched from `GET /api/admin/users`: the admin's page, linked from the admin's home page; 403 `Admins only` for a member, `/login` for a guest |

The session is the cookie `user=<email>`. A signed-in member's home page has a `Log out` link (`GET /logout`, back to the
home page). Signing out ends the session on the server too: the cookie is refused until that member signs in again.

## JSON API

| Request | Answer |
|---|---|
| `GET /api/items` | 200 `{ items: [{ id, name }], total }` |
| `GET /api/search?q=<text>&page=<n>` | 200 `{ results: [{ id, name }], page }`, the items whose name holds the text (all of them without one); 400 `{ error }` for a `q` over 100 characters and for a `page` that is no number from 1 |
| `GET /api/me` | 401 `{ error: "login required" }` as a guest, 200 `{ email, plan }` signed in |
| `POST /api/cart` | 201 `{ ok, count }` |
| `GET /api/cart` | 200 `{ items, total, coupons }`, the member's cart: one Widget at 100; 401 as a guest |
| `POST /api/cart/coupon` with JSON `{ code }` | 200 `{ total }`, the coupon's amount off (`WELCOME10` takes 10); 409 `{ error: "coupon already applied" }` the second time, 404 `{ error: "no such coupon" }` for an unknown code, 401 as a guest |
| `POST /login` with JSON `{ email, password }` | 200 and the session cookie; 401 `{ error: "bad credentials" }` when refused |
| `GET /api/orders` | 200 `{ orders: [{ id, item }] }`, the member's own; 401 as a guest |
| `GET /api/orders/{id}` | 200 `{ id, item, email }` for the member whose order it is; 403 `{ error: "not your order" }` for another member, 401 as a guest, 404 for an unknown id |
| `GET /api/admin/users` | 200 `{ users: [{ email, role }] }` for the admin; 403 `{ error: "admins only" }` for a member, 401 as a guest |
| `POST /api/orders/seen` | 200 `{ ok }` for a member; 401 as a guest; 403 `{ error: "cross-site request" }` when the `Origin` header names another site |
| `GET /api/token` | 200 `{ token }`, a JSON Web Token (HS256) the shop signs for the member; 401 as a guest |
| `GET /api/receipts` with `Authorization: Bearer <token>` | 200 `{ receipts: [{ order, total }] }`; 401 without a token the shop signed |
| `POST /logout` | 200, the session cookie cleared and the session ended |
| `POST /api/signup` with JSON `{ email, password }` | 201 `{ ok, email, user: { id } }` and the session cookie; 409 `{ error: "<email> is already registered" }`; 400 when a field is missing |
| `DELETE /api/users/{id}` with JSON `{ password }` | 200 `{ isDeleted: true }` from the account's own session with its password; 403 another session, 400 a wrong password, 404 an unknown id |

The test suite starts this same code through `createShop()` from `shop.js` (`packages/omniqa/test/helpers.ts`), so the
shop the quickstart tests and the shop the suite tests cannot drift apart. A few more routes exist only for that suite;
`shop.js` lists them.
