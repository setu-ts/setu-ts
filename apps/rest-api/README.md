# REST API example

An in-memory todo API built with the REST starter. It enables the starter's auth and OpenAPI arms
and adds `POST /todos`, `GET /todos/export` and `GET /todos/:id`.

`POST /todos` names the read route (`name: 'todos.show'`) and sets its `Location` header with
`router.urlFor`. `GET /todos/export` negotiates over `Accept` with `respondByAccept`:
`application/json` and `text/csv` are served in their own shape, and any other `Accept` is refused
with 406 Problem Details and `Vary: Accept`. The JSON arm's declared response schema strips the
store's internal `revision` field from every exported item; a CSV reply is not JSON, so the shaper
never touches it — the CSV arm maps the declared fields itself.

```bash
pnpm --dir apps/rest-api run smoke
pnpm --dir apps/rest-api run start   # port 3000; pass another as `run start 4000`
```

The smoke check writes a todo, reads it back through the same API, checks the `Location` header
against `urlFor('todos.show', { id })`, sees the undeclared `revision` field stripped from the body,
exports the todos as CSV and watches an `image/png` `Accept` refuse with 406, and then verifies the
OpenAPI document is actually usable: it declares the `bearerAuth` scheme (so Swagger UI renders an
**Authorize** button and the protected routes can be tried), it carries a document-level security
requirement, it does **not** list `/openapi.json` and `/docs` as API operations, and its `id` path
parameter is typed as a string rather than rendering as `any`.

Open http://localhost:3000/docs after `pnpm --dir apps/rest-api run start` to exercise the API from
the browser. In another terminal, run `pnpm --dir apps/rest-api run token` to print a five-minute
token signed with the example's demo secret. Click **Authorize**, paste the token, call
`POST /todos` with `{ "title": "Try Swagger" }`, then call `GET /todos/{id}` with the returned id.

Read the [example deep dive](../../docs/examples.md#rest-api) for the concept and source
walkthrough.

## Response schemas

The REST starter registers `ValidationPlugin`. The successful Todo JSON is checked against its
declared status schema. The `ProblemDetails` declarations describe 401 and 404 responses in OpenAPI.
The starter's framework error writer produces those bodies and bypasses response shaping.
