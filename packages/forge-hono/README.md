# @gadgets/forge-hono

Turns an OpenAPI document into typed, validated [Hono](https://hono.dev) route definitions. You write the
handlers.

```ts
app.post(createBook.path, createBook.validate, (c) => {
  const book = c.req.valid("json"); // { title: string; pages?: number }, already checked
  return c.json({ ...book, id: 1 }, 201);
});
```

`createBook` is generated. The app, the route and the handler are ordinary Hono. Use it for anything that
serves an API somebody has already described: the service itself, a mock of it, or a proxy in front of it.

## How it fits together

```text
openapi.json            the API, as its owner describes it
    |
  Forge                 reads the document into a typed model
    |
  the Hono plugin       writes one definition for each operation you choose
    |
generated/operations.ts   paths, types and validators: commit it, never edit it
    |
app.ts                  your routes, middleware and handlers
```

[Forge](https://github.com/cloudflare/forge) is a code generator for OpenAPI. You don't need to know it, or run
it yourself: `generate()` does.

## Quick start

The package is private to this workspace. Add `"@gadgets/forge-hono": "workspace:*"` and `hono` to your
dependencies.

**1. Start with an OpenAPI document**, 3.0 or 3.1, as JSON.

<details>
<summary><code>openapi.json</code>, a small book API</summary>

```json
{
  "openapi": "3.1.0",
  "info": { "title": "Books", "version": "1.0.0" },
  "paths": {
    "/books/{book_id}": {
      "get": {
        "operationId": "books.get",
        "parameters": [
          { "name": "book_id", "in": "path", "required": true, "schema": { "type": "integer", "minimum": 1 } },
          { "name": "summary", "in": "query", "schema": { "type": "boolean" } }
        ],
        "responses": {
          "200": {
            "description": "The book",
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Book" } } }
          }
        }
      }
    },
    "/books": {
      "post": {
        "operationId": "books.create",
        "requestBody": {
          "required": true,
          "content": { "application/json": { "schema": { "$ref": "#/components/schemas/NewBook" } } }
        },
        "responses": {
          "201": {
            "description": "The new book",
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Book" } } }
          }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "NewBook": {
        "type": "object",
        "required": ["title"],
        "properties": {
          "title": { "type": "string", "minLength": 1 },
          "pages": { "type": "integer", "minimum": 1 }
        }
      },
      "Book": {
        "type": "object",
        "required": ["id", "title"],
        "properties": {
          "id": { "type": "integer" },
          "title": { "type": "string" },
          "pages": { "type": "integer" }
        }
      }
    }
  }
}
```

</details>

**2. Choose operations and generate them.** Each gets the name you give it, from its `operationId`.

```ts
// generate.ts
import { readFileSync } from "node:fs";
import { generate, stale, write } from "@gadgets/forge-hono/generate";

const document = JSON.parse(readFileSync("openapi.json", "utf8"));
const files = generate(document, {
  operations: { getBook: "books.get", createBook: "books.create" },
  strict: true,
});

if (process.argv.includes("--check")) {
  const outdated = stale(files, "generated");
  if (outdated.length > 0) throw new Error(`Run generate.ts again: ${outdated.join(", ")}`);
} else {
  write(files, "generated");
}
```

```sh
node generate.ts
```

This writes `generated/operations.ts`. Shortened, it holds:

```ts
/** POST /books */
export const createBook = operation<"POST", "/books" /* and its types */>({ /* what to check */ });
/** GET /books/{book_id} */
export const getBook = operation<"GET", "/books/:book_id" /* and its types */>({ /* what to check */ });

export type Book = { id: number; title: string; pages?: number };
export type NewBook = { title: string; pages?: number };
```

**3. Use them in a Hono app.**

```ts
// app.ts
import { Hono } from "hono";
import type { Answer } from "@gadgets/forge-hono";
import { createBook, getBook } from "./generated/operations.ts";

type Book = Answer<typeof getBook>; // { id: number; title: string; pages?: number }
const books = new Map<number, Book>();

const app = new Hono();

app.get(getBook.path, getBook.validate, (c) => {
  const { book_id } = c.req.valid("param"); // number
  const { summary = false } = c.req.valid("query"); // boolean
  const book = books.get(book_id);
  if (!book) return c.notFound();
  return c.json(summary ? { id: book.id, title: book.title } : book);
});

app.post(createBook.path, createBook.validate, (c) => {
  const book = { ...c.req.valid("json"), id: books.size + 1 };
  books.set(book.id, book);
  return c.json(book, 201);
});

export default app;
```

A request that doesn't fit never reaches the handler:

```text
POST /books {"title":""}              400  json/title: minLength 1
POST /books {"title":"Dune","isbn":1}  400  json/isbn: unknown field
GET  /books/first                     400  param/book_id: type "integer"
```

## What is generated, and what you write

|Generated, replaced on every run|Yours, in any other folder|
|---|---|
|Method and path|Which operations are served, and under what prefix|
|Types of parameters, bodies and answers|Authentication, permissions, logging|
|Validation of every request|What a request does, and what it answers|

Generating an operation doesn't serve it. Nothing is reachable until you register a route for it.

Each operation is a plain object:

|Member|Use|
|---|---|
|`path`, `method`|Where it lives. `/books/{book_id}` becomes `/books/:book_id`, as a literal type|
|`validate`|Hono middleware that checks the request and fills in `c.req.valid(...)`|
|`route`|`[method, path, validate]`, for `app.on(...createBook.route, handler)`|
|`checkJson`|The same body check [without a request](#checking-a-stored-body)|
|`operationId`|The document's own name for it|

`c.req.valid` takes `"param"`, `"query"`, `"header"`, `"json"` or `"form"`, whichever the operation has.

## Middleware and handlers

`validate` is one middleware among yours, so order decides what runs first. Put authentication before it and
anything that needs the checked values after it. Nothing generated says who is calling: `verifySession` below stands
for your app's own check, such as of a signed cookie or a token.

```ts
// middleware.ts
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { createBook } from "./generated/operations.ts";
import { verifySession } from "./session.ts"; // Yours: the name of a verified user, or undefined.

const signedIn = createMiddleware<{ Variables: { user: string } }>(async (c, next) => {
  const user = await verifySession(c.req.raw);
  if (!user) return c.json({ error: "Sign in first" }, 401);
  c.set("user", user);
  await next();
});

const app = new Hono();

app.post(createBook.path, signedIn, createBook.validate, (c) =>
  c.json({ ...c.req.valid("json"), addedBy: c.var.user }, 201),
);

// Optional: how refusals look. `cause` lists every problem found.
app.onError((error, c) =>
  error instanceof HTTPException
    ? c.json({ error: error.message, issues: error.cause }, error.status)
    : c.json({ error: "Internal error" }, 500),
);

export default app;
```

Sub-apps, `basePath` and Hono's typed client work as usual. Hono takes the first match, so register
`/books/latest` before `/books/:book_id`.

A mock or a proxy differs only in its handler:

```ts
// proxy.ts
import { Hono } from "hono";
import { createBook, getBook } from "./generated/operations.ts";

const app = new Hono();

// Mock: a fixed answer to any valid request.
app.get(getBook.path, getBook.validate, (c) =>
  c.json({ id: c.req.valid("param").book_id, title: "Dune" }),
);

// Proxy: forward what was checked, not the original text.
app.post(createBook.path, createBook.validate, (c) =>
  fetch("https://books.example.com/books", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(c.req.valid("json")),
  }),
);

export default app;
```

JSON may repeat a key, and only the last one is checked. Forwarding the original text would send the others too.

## Dependencies

|When|What is needed|Imported from|
|---|---|---|
|Generating|Node, Forge and the OpenAPI document|`@gadgets/forge-hono/generate`|
|Running the app|`hono` and a small JSON Schema validator|`@gadgets/forge-hono`, by the generated code|

Import `/generate` only in scripts. Then the server bundle holds neither Forge nor the document, and because the
generated files are committed, builds and tests need neither as well.

## When the API changes

Get the new document, generate again and review the diff. `node generate.ts --check` only reports whether the
committed files still match, so run it in CI.

|Upstream change|What you see|
|---|---|
|A chosen operation changed|`--check` fails, the diff shows it, and handlers that no longer fit stop compiling|
|A chosen operation was removed|Generation fails and names it|
|An operation was added|Nothing, until you choose it|

The check compares with the document you give it. To learn about changes upstream, give it a fresh copy. Output
depends only on the document and the options, so it doesn't change without a cause.

To record which document was used, pass `source: "<version or commit>"`. It is written to `generated/source.ts`.

## Strict mode

OpenAPI lets a request carry fields the document never mentions. With `strict: true` these are refused:

- unknown body fields, query parameters and form parts
- a body where the operation takes none
- fields marked `readOnly`

Where the document declares `additionalProperties`, those fields are still accepted. Strict mode suits proxies and
mocks, where an ignored typo is worse than an error. It is off by default.

A query parameter that `security` declares as an API key is let through, and that is all: your app has to check it. It
is not in `c.req.valid("query")`, so a handler that forwards those values doesn't pass the key on. One that forwards
`c.req.url` does.

## Checking a stored body

`checkJson` applies the request's body check to a value you already have, such as one from a queue or a database.
It returns a list of issues, empty when the value fits.

```ts
// stored.ts
import { describe } from "@gadgets/forge-hono";
import { createBook } from "./generated/operations.ts";

export const problems = (stored: unknown) => createBook.checkJson(stored).map(describe);
// problems({ title: "" }) is ["json/title: minLength 1"]
```

If an operation takes several JSON media types with different schemas, pass the one the body was sent with:
`checkJson(stored, contentType)`. Without it you get an issue, not a guess.

## What validation does

- Path, query, header and form text becomes the type the document gives. Nothing else is changed: no defaults are
  filled in, JSON values are not converted, and no fields are removed.
- A mismatch throws Hono's `HTTPException`, with status 415 for a wrong content type and 400 otherwise. Its `cause`
  is an `Issue[]`. Issues can name a field the caller sent, but never quote its value.
- A JSON body is refused when it nests more than 32 levels, or holds a whole number too large for JavaScript to keep
  exactly, or a fraction so near a whole number that JavaScript would make it one. Other fractions are rounded as
  `JSON.parse` rounds them. `checkJson` takes a parsed value, so it can't tell what was rounded before.
- In a list sent as one query value (`explode: false`), a plain comma parts items and `%2C` belongs to one, as OpenAPI
  says. Many clients encode every comma, though. A value with only encoded ones is read as a list if its items are
  numbers, booleans, or an `enum` or `const` without commas. Any other could mean either, and is refused, whatever the
  list's own limits or an item's `pattern` say.
- Binary bodies are not read, so a handler can stream them. Files in a form arrive as `File`s. In JSON, a
  `format: binary` field is a string.
- A refusal names at most 20 mismatches, and cuts a long path short. A request with more than 1,000 values is told one.
  One that has too many mismatches even to count is refused without naming any.
- `uniqueItems` compares every item of a list with every other, so a list of 20,000 takes a second or more. A `maxItems`
  doesn't prevent that: the list is refused, but still compared. Limit the size of a body before it is checked.

## Limits

Generation stops with an error, instead of skipping the check, when a chosen operation uses:

- cookie parameters, object parameters, lists of objects or of lists, lists in a path, parameters described by
  `content`, or a non-default `style` such as `deepObject`
- a parameter or form field with a limit that isn't for text, such as `maximum`, and no `type`. JSON Schema skips such a
  limit for text, so `{ maximum: 50 }` would let `9999` through. Add `type: integer` to the document
- a parameter or form field whose text could be read two ways, such as an integer or the word `auto`, or one value
  or a list with other rules. A number or *any* text is fine, and arrives as text
- a list in a parameter or form whose `prefixItems` and `items` differ in type, as items aren't read by position. One
  sent as JSON parts is fine, and so is text alone
- a path parameter that is only part of a segment, such as `/files/{name}.json`
- `HEAD`, `TRACE`, or a body on `GET`
- a multipart type other than `multipart/form-data`, or a form part with a non-default `style`, `explode` or
  `allowReserved`. A part that is an object or has a JSON `contentType` can't name a default one either, as that rules
  out JSON, except in multipart in OpenAPI 3.0, which ignores it
- a list in a URL-encoded form whose encoding names JSON. It could be sent whole or item by item
- a form part, other than a file, whose encoding names JSON beside another type. `FormData` doesn't keep the type of a
  part without a file name, so nothing tells which was sent. An object whose encoding names anything but JSON
- a file in a form that isn't `type: string` with `format: binary`, such as one with only a `contentMediaType`, one that
  may also be null by `anyOf`, or an empty schema whose encoding names anything but text, JSON or XML. Correct the
  document to generate it
- a list of files with `uniqueItems`, `contains`, `enum` or `const`, as files aren't compared
- a form field that isn't text by `patternProperties` or `unevaluatedProperties`, unless `additionalProperties` gives it
  the same type
- a body schema that is neither JSON nor a form and says more than "text" or "a file", such as a `maxLength`
- two body types that differ only in parameters, such as `application/json; profile=books`
- in strict mode, one object described in two places, such as two parts of an `allOf` that each give `contact`
  different fields. Each part would refuse the other's fields
- a field that one part of a schema marks `readOnly` and another requires without knowing that
- a schema `$ref` to anywhere but `components/schemas`, or to a name with `~`, `/`, `%` or `#` in it, or a schema
  keyword it doesn't know
- a `jsonSchemaDialect` other than OpenAPI's own or JSON Schema 2020-12
- a path whose `parameters` or chosen operation stand beside a `$ref`. Move them into what it refers to
- in strict mode, an object in a `const` or `enum` with fields the schema doesn't describe, as they would be refused
- a schema, field or parameter named `__proto__`

Not checked, and not reported:

- what an API answers. `Answer<typeof getBook>` is its type, and only as true as the document
- `format`, such as `email` or `date-time`
- the headers of a form part, other than its name, filename and type
- a form part that is `type: string` but whose encoding names an image. It arrives as text, as its schema says
- a form field that only an `if`, `then`, `else` or `dependentSchemas` describes. Text stays text, so a number there is
  refused. A file arrives as a `File`
- a required file that was not sent: a server can't tell it from an empty one, so your handler gets 0 bytes

Types don't show that an object with named fields accepts others too.

### Hono's client

Hono's `hc` sends JSON only as `application/json` and forms only as `multipart/form-data`, so its types leave out
bodies of any other type. Send those yourself:

```ts
await client.books.$post(undefined, {
  init: { headers: { "content-type": "application/vnd.books+json" }, body: JSON.stringify(book) },
});
```

It takes a comma-separated list (`explode: false`) as one string, such as `"1,2"`, and your handler still gets the
list. It encodes every comma, which is refused for a list of free text. To send those, keep the commas plain:

```ts
class PlainCommas extends URLSearchParams {
  override toString = () => super.toString().replaceAll("%2C", ",");
}
const client = hc<typeof app>("https://books.example.com", {
  buildSearchParams: (query) =>
    new PlainCommas(
      Object.entries(query).flatMap(([name, value]) => [value ?? []].flat().map((one) => [name, one])),
    ),
});
```

Every comma then parts items. An item with a comma in it takes a URL you write yourself.

## For contributors

`generate/plugin.ts` is a Forge `Plugin`, like the ones behind Forge's other targets. `generate()` runs it in
Node on what Forge's `parse()` returns, because Forge's own command runs a plugin only as WebAssembly. The plugin
reads nothing but the `forge` it is given and uses no Node API, so an adapter is one line:
`export const { generate } = definePlugin(plugin)`.

|File|Does|
|---|---|
|`generate/document.ts`|Before Forge: keeps the chosen operations, and copies them and the schemas they reach into an `x-hono` extension, as written. Forge's model has no lengths, ranges, patterns or form encodings|
|`generate/prepare.ts`|In the plugin: turns `x-hono` into the schemas and wire formats the runtime reads|
|`generate/print.ts`|In the plugin: prints the operations, with types from Forge's model|
|`src/runtime.ts`|In the server: validates requests|

Once Forge gives plugins whole schemas, `document.ts` no longer has to copy them.

After changing the generator, run `node __tests__/generated.ts` and review the diff.
