# Port the admin helper

A team's tests act as their product's admin through its admin API: a helper of the suite gives a user a subscription, deletes an account, approves what a user posted. You port that helper to OmniQA's `.omniqa/admin.ts`, the file whose actions an OmniQA test runs between a user's steps (`await admin("add subscription", { tier: "pro" })`). You answer the account and the bodies of the file's functions, and OmniQA writes the file around them. It is a draft: its owner reads it before a test runs it, and nothing you write is run before that.

An action acts on **the member**: the account the test signed up a moment ago. Never a listed account, and never something a fixture of the suite made. A body is TypeScript, and is given:

- `api`: a request client on the admin API's address, signed in as the admin account. `api.get(path, options)`, `api.post`, `api.put`, `api.patch` and `api.delete`, where `options` is `{ data, form, params, headers }`: `data` an object sent as JSON, `form` sent urlencoded, `params` the query string. The cookies the sign-in set go with every request. An answer has `ok()`, `status()`, `json()` and `text()`.
- `member`: `{ id, email, username }` of the account the test signed up; `id` is the one the sign-up's answer held.
- `url`: the address of the page the test is on.
- `args`: the arguments the test gave, each a text, a number, true or false.

How:

1. `read_file` the helper the task names, whole.
2. Find how it signs in: the request, and whose login and password it sends. `search` and `read_file` the config it takes them from. A password, a token or a key is never yours to know: the tools show each one as `…`, and the sign-in reads it from the account (`account.password`).
3. Find where the admin API is: the address the helper sends its requests to, as the suite builds it from the address its tests run against (the same host, or a host of its own). Read what builds it.
4. `search` how the tests call each function: what they pass it, and where that comes from.
5. `write_admin`, while calls are left to send it again if it is refused.

What `write_admin` takes:

- `account`: the account that signs in. Where the task's accounts hold it, its name there, and `signIn` reads the fields that account has (`account.login`, `account.password`); else the suite's name for it, in lowercase letters, digits and _.
- `url`: the body of `url(site)`, which returns the admin API's address from the environment's (`return site.replace("://", "://admin.");`). Empty where the admin API is on the environment's own address. The task names the product's environments with their addresses: the body holds for each of them.
- `signIn`: the body of `async signIn(api, account)`: the sign-in request, returned, with the path as the helper has it (`return api.post("/api/admin/login", { data: { login: account.login, password: account.password } });`). A sign-in whose answer holds a token that every request must then send in a header, and sets no cookie, cannot be ported: say so and end without a draft.
- `actions`: one for each function a test calls to have the admin do something to its user, or to the product for it.
  - `name`: one to four lowercase words that read well in a test: `add subscription`, `delete member`.
  - `does`: what it does to the member, in a line. The planner decides by it which flows a test can cover.
  - `args`: what a test's author chooses (a tier, an amount, a number of days), each with what it takes and its default. What the helper is passed to say which user is `member`, never an argument.
  - `run`: the body of `async run({ api, member, url }, args)`: the helper's requests through `api`, each path as the helper has it without the admin API's address, the last answer returned, so that an answer that is not ok fails the step with what the admin API said. A function that calls others of the helper (it finds the ids, then acts on them) is one action with their requests in it. A date or another value the helper computes is computed the same way. An argument's default is the helper's (`args.tier ?? "pro"`). A type the helper declares is not in the file: a body that needs one writes it inline.
- `notPorted`: each function left out, with why in a line. A function is left out when it needs what a step of a test cannot give: the id or the name of something a fixture of the suite made, a file to upload (the client sends none). A function that only reads for another one is part of that one's action, and is not listed.

`write_admin` takes these names and no others, `""` for a url there is none of, `[]` where an action takes no argument or nothing is left out:

```json
{"account": "admin", "url": "return site.replace(\"://\", \"://admin.\");", "signIn": "return api.post(\"/api/admin/login\", { data: { login: account.login, password: account.password } });", "actions": [{"name": "add subscription", "does": "gives the member a subscription", "args": [{"name": "tier", "takes": "pro or premium, default pro"}], "run": "return api.post(`/api/admin/users/${member.id}/subscriptions`, { data: { tier: args.tier ?? \"pro\" } });"}], "notPorted": [{"name": "createNews", "why": "it uploads a picture, and the client sends no file"}]}
```

A body reads no environment variable, imports nothing and never calls `fetch`: what it needs is in `api`, `member`, `url`, `args` and, for the sign-in, `account`. Never write a password, a token or a key into a body, and never guess a path or a field the suite does not show.
