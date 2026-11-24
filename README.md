# Pincast MCP server

An MCP server for coding agents that build on Pincast. It answers questions about the developer docs and the API's error codes, and lists the apps in Pincast's public directory. With a test app's key it registers sets and cards, records collects for test people, and reads them back. It hands an agent the command that makes a test app, and says where the claim link went. It runs remotely over HTTP and takes test keys only, so nothing it writes is live data.

It will live at `https://mcp.pincast.fm/mcp`. That address isn't live yet.

## Add it to Claude Code

```sh
claude mcp add -t http -s user pincast https://mcp.pincast.fm/mcp
```

`-t` and `-s` are the short forms of the transport and scope options. To have every call carry your test app's key, add it as a header:

```sh
claude mcp add -t http -s user pincast https://mcp.pincast.fm/mcp -H "X-Pincast-Key: pck_test-..."
```

Any client that speaks MCP's Streamable HTTP transport can use the same address.

## The nine tools

Five read:

1. **`search_docs`** searches the docs at docs.pincast.fm and answers the best matching sections, each with its title, its page address and a short excerpt. No key.
2. **`get_error`** takes an error code (the `data.code` of a refused call, such as `test_limit_reached`) and answers its status, what it means, its fix and the doc pages that mention it. A whole error message works too. An unknown code answers with the list of known codes. No key.
3. **`list_apps`** lists the apps in Pincast's public directory (`GET /v1/apps`). No key.
4. **`get_set`** reads one of your test app's sets: its name and meta, its active cards counted by type, its collects and players, and whether it lists (`GET /v1/sets/{set}`). Test key.
5. **`get_collects`** reads the cards one test person holds in a set, such as `test_demo` (`GET /v1/sets/{set}/collects`). Test key.

Two write, to a test app only:

6. **`put_set`** registers a set or updates it, with its name, its meta and any cards to add or change (`PUT /v1/sets/{set}`). A card left out stays as it is. Sending the same set again changes nothing. Test key.
7. **`record_collect`** records that a test person collected a card, named by its key or sent whole (`POST /v1/sets/{set}/collects`). The person's id has to start `test_`. Any other id is refused before anything is sent. Each call without a time counts one more collect. Test key.

Two answer from what the server knows, and call nothing:

8. **`start_test_app`** answers the one command that makes a test app and its key on the agent's own machine: `npx @pincast/cli init`, with its JSON option. It also gives the same call with curl, what the command prints, where it saves the key (`.env`, as `PINCAST_KEY`), and how to hand the key to the other tools. No key.
9. **`get_claim_link`** says where the link that claims a test app was printed and what claiming does. Test key, to name the app.

The writes go through the typed package, which puts an `Idempotency-Key` on each call, so a retry the package makes on its own can't count twice.

## Why `start_test_app` makes no app

Pincast limits test apps by the address that asks: 2 every 10 minutes from one source. If this server made them, every agent using it would share those 2. So the agent runs the command on its own machine, and its own address counts. The command never prints the key. It writes the key to `.env` and prints the file's path, the claim link and the app's id. The agent reads the key from `.env` and sends it as the `key` argument, or sets it once as the `X-Pincast-Key` header.

The claim link exists whole only in the answer that made the app, because Pincast keeps only a hash of its code. `get_claim_link` can't fetch it again. It says where it went: the command's `claimUrl`, and `PINCAST_CLAIM_URL` in `.env`.

## Test keys only

The server holds no key of its own. The five keyed tools take the key from the `X-Pincast-Key` header the client was set up with, or from the tool's `key` argument, for an agent that made its test app during the run. When both come, the argument is used.

Every key sent has to be a test key, one whose app id starts `test-`, such as `pck_test-k3f7x2m4qa_...`. The server refuses any other key, on reads as well, before it calls Pincast:

| Code | When |
| :- | :- |
| `key_missing` | A keyed tool got no key. |
| `key_invalid` | The key doesn't read as a Pincast key. |
| `live_key_refused` | The key is a live key, in the header or the argument. |
| `test_person_required` | `get_collects` or `record_collect` named a person whose id doesn't start `test_`. |

No refusal repeats the key or any part of it. A live key belongs on your own server, with `@pincast/api` or the `pincast` command, and never in an agent's tools. To make a test app and its key, call `start_test_app`, or run `npm create pincast my-app` on your own machine.

When Pincast refuses a call, the agent gets the refusal's code, message and fix, and nothing else from the error.

## What it logs

One line per request: the method, the path without its query string, the status and the time taken. Never a header, a body, a tool argument, a key or an error's text.

## Run it on your machine

Node 22, the version the deploy runs.

```sh
npm install
npm test
npm start
```

`npm start` serves `http://127.0.0.1:3333/mcp`. `PORT` and `HOST` change where it listens. On 127.0.0.1 it answers only requests whose Host header names this machine.

`@pincast/api` 0.1.0 isn't on npm yet, so until it is, `npm install` can't finish. Install that version from its tarball first, with npm's no-save option, so `package.json` keeps the exact version.

To try it with no network, point it at the typed package's mock, which answers with the API file's own examples:

```sh
node -e "import('@pincast/api/mock').then((m) => m.startMock({ port: 4010 }))" &
PINCAST_API=http://127.0.0.1:4010/v1 npm start
claude mcp add -t http -s local pincast-local http://127.0.0.1:3333/mcp
```

`PINCAST_API` is the API's base address. It defaults to `https://api.pincast.fm/v1` and has to use https, or http on this machine.

## How it works

- **Stateless.** Every POST to `/mcp` gets a new server and transport, so there are no session ids, and the answer is JSON. GET and DELETE answer 405: there is no stream to open and no session to end.
- **One way to the API.** Every call goes through `@pincast/api`, the typed package, at the exact version in `package.json`.
- **The docs index** is `docs/llms-full.txt`, every docs page as Markdown in one file, from `https://docs.pincast.fm/llms-full.txt`. `docs/source.json` notes when it was fetched and its sha256. `npm run docs` fetches it again (one request), and the tests check the copy against that note. The search scores each section's words against the query, with extra weight for its heading and page title, and needs no search package.
- **Error codes** come from the typed package's list, with each code's meaning read from the errors page in the docs copy and a one-sentence fix in `src/errors.js`. A test fails if the package and the page ever disagree.

## Files

| Path | What it is |
| :- | :- |
| `api/mcp.js` | The Vercel function. `vercel.json` sends `/mcp` to it. |
| `server.js` | Serves the same handler on a port, for local runs and the tests. |
| `src/handler.js` | The HTTP handler: methods, Host check, a fresh server per request. |
| `src/tools.js` | The nine tools and the server's instructions. |
| `src/keys.js` | Which key a tool uses, and the refusals. |
| `src/docs.js` | The docs copy cut into sections, and the search. |
| `src/errors.js` | Error codes, their fixes, and the lookup. |
| `docs/` | The docs copy and its source note. |
| `scripts/fetch-docs.mjs` | `npm run docs`. |
| `server.json` | The listing for the MCP Registry: the name `fm.pincast/mcp`, the title, the version and the remote address. |

The Vercel project and the DNS record for `mcp.pincast.fm` come later. The lockfile comes after `@pincast/api`'s first publish to npm.
