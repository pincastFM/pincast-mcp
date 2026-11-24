# Pincast MCP server

This is an MCP server for coding agents that build on Pincast. With no key at all, an agent can search the developer docs, look up the API's error codes and list the apps in Pincast's public directory. Give it a test app's key and it registers sets and cards and records collects for test people, and it can read all of that back. When the agent needs a test app, the server hands it the command that makes one and can tell it where that app's claim link went. It runs remotely over HTTP and takes test keys only, so nothing it writes is live data.

Once it's deployed, it will run at `https://mcp.pincast.fm/mcp`. That address isn't live yet.

## Add it to Claude Code

```sh
claude mcp add -t http -s user pincast https://mcp.pincast.fm/mcp
```

`-t` and `-s` are the short forms of the transport and scope options. If you want every call to carry your test app's key, add the key as a header:

```sh
claude mcp add -t http -s user pincast https://mcp.pincast.fm/mcp -H "X-Pincast-Key: pck_test-..."
```

The same address works in any client that speaks MCP's Streamable HTTP transport.

## The nine tools

Five of them read:

1. **`search_docs`** searches the docs at docs.pincast.fm and returns the sections that match best, each with its title, its page address and a short excerpt. No key needed.
2. **`get_error`** takes an error code (the `data.code` of a refused call, such as `test_limit_reached`) and returns its status, what it means, how to fix it and the doc pages that mention it. A whole error message works too. Ask about a code it doesn't know and you get the list of every known code. No key needed.
3. **`list_apps`** lists the apps in Pincast's public directory (`GET /v1/apps`). No key needed.
4. **`get_set`** reads one of your test app's sets: its name and meta, its active cards counted by type, its collects and players, and whether it's listed (`GET /v1/sets/{set}`). Needs a test key.
5. **`get_collects`** reads the cards one test person, such as `test_demo`, holds in a set (`GET /v1/sets/{set}/collects`). Needs a test key.

Two write, and only to a test app:

6. **`put_set`** registers a set or updates it, with its name, its meta and any cards to add or change (`PUT /v1/sets/{set}`). A card you leave out stays as it is, and sending the same set again changes nothing. Needs a test key.
7. **`record_collect`** records that a test person collected a card, which you name by its key or send whole (`POST /v1/sets/{set}/collects`). The person's id has to start `test_`, and any other id is refused before anything is sent. Each call without a time counts one more collect. Needs a test key.

The last two answer from what the server already knows, and call nothing:

8. **`start_test_app`** returns the one command that makes a test app and its key on the agent's own machine: `npx @pincast/cli init`, with its JSON option. With it come the same call in curl, what the command prints, where it saves the key (`.env`, as `PINCAST_KEY`) and how to hand that key to the other tools. No key needed.
9. **`get_claim_link`** says where the link that claims a test app was printed, and what claiming does. Needs a test key, which it uses to name the app.

Both writes go through the typed package. It puts an `Idempotency-Key` on each call, so a retry the package makes on its own can't count twice.

## Why `start_test_app` makes no app

Pincast limits test apps by the address that asks for them: 2 every 10 minutes from one source. If this server made the apps, every agent using it would share those 2. So the agent runs the command on its own machine, where its own address is the one that counts.

The command never prints the key. It writes the key to `.env` and prints that file's path, the claim link and the app's id. The agent reads the key from `.env` and sends it as the `key` argument, or sets it once as the `X-Pincast-Key` header.

The whole claim link appears only in the answer that made the app, because Pincast keeps nothing but a hash of its code. `get_claim_link` can't fetch it again, so it tells the agent where it went: the command's `claimUrl`, and `PINCAST_CLAIM_URL` in `.env`.

## Test keys only

The server holds no key of its own. The five keyed tools take the key from the `X-Pincast-Key` header the client was set up with, or from the tool's `key` argument, which is there for an agent that made its test app during the run. When both arrive, the argument wins.

Every key sent has to be a test key, meaning its app id starts `test-`, as in `pck_test-k3f7x2m4qa_...`. The server refuses any other key before it calls Pincast, on reads as well as writes:

| Code | When |
| :- | :- |
| `key_missing` | A keyed tool got no key. |
| `key_invalid` | The key doesn't read as a Pincast key. |
| `live_key_refused` | The key is a live key, whether it came in the header or the argument. |
| `test_person_required` | `get_collects` or `record_collect` named a person whose id doesn't start `test_`. |

No refusal repeats the key or any part of it.

A live key belongs on your own server, with `@pincast/api` or the `pincast` command, and never in an agent's tools. To make a test app and its key, call `start_test_app`, or run `npm create pincast my-app` on your own machine.

When Pincast itself refuses a call, the agent gets the refusal's code, message and fix, and nothing else from the error.

## What it logs

One line per request, with the method, the path minus its query string, the status and the time taken. It never logs a header, a body, a tool argument, a key or an error's text.

## Run it on your machine

You need Node 22, the version the deploy runs.

```sh
npm install
npm test
npm start
```

`npm start` serves `http://127.0.0.1:3333/mcp`, and `PORT` and `HOST` change where it listens. On 127.0.0.1 it accepts only requests whose Host header names this machine.

One catch for now: `@pincast/api` 0.1.0 isn't on npm yet, and until it is, `npm install` can't finish. Install that version from its tarball first, with npm's no-save option, so `package.json` keeps the exact version.

To try it with no network, point it at the typed package's mock, which replies with the API file's own examples:

```sh
node -e "import('@pincast/api/mock').then((m) => m.startMock({ port: 4010 }))" &
PINCAST_API=http://127.0.0.1:4010/v1 npm start
claude mcp add -t http -s local pincast-local http://127.0.0.1:3333/mcp
```

`PINCAST_API` is the API's base address. It defaults to `https://api.pincast.fm/v1` and has to use https, or http on this machine.

## How it works

- **Stateless.** Every POST to `/mcp` gets a new server and transport, so there are no session ids, and the answer comes back as JSON. GET and DELETE return 405, since there's no stream to open and no session to end.
- **Web pages can call it.** Every answer allows any origin, and the browser's OPTIONS preflight gets a 204, so an MCP client running in a web page can connect. The server sets no cookie and holds no key, so a page can only send a test key it already has.
- **One way to the API.** Every call goes through `@pincast/api`, the typed package, at the exact version in `package.json`.
- **The docs index** is `docs/llms-full.txt`: every docs page as Markdown in one file, copied from `https://docs.pincast.fm/llms-full.txt`. `docs/source.json` notes when it was fetched and its sha256. `npm run docs` fetches it again in one request, and the tests check the copy against that note. Search scores each section's words against the query, gives extra weight to its heading and page title, and needs no search package.
- **Error codes** come from the typed package's list. Each code's meaning is read from the errors page in the docs copy, and its one-sentence fix lives in `src/errors.js`. If the package and the page ever disagree, a test fails.

## Files

| Path | What it is |
| :- | :- |
| `api/mcp.js` | The Vercel function. `vercel.json` sends `/mcp` to it. |
| `server.js` | Serves the same handler on a port, for local runs and the tests. |
| `src/handler.js` | The HTTP handler: methods, the Host check and a fresh server per request. |
| `src/tools.js` | The nine tools and the server's instructions. |
| `src/keys.js` | Which key a tool uses, and the refusals. |
| `src/docs.js` | The docs copy cut into sections, and the search. |
| `src/errors.js` | Error codes, their fixes and the lookup. |
| `docs/` | The docs copy and its source note. |
| `scripts/fetch-docs.mjs` | `npm run docs`. |
| `server.json` | The listing for the MCP Registry: the name `fm.pincast/mcp`, the title, the version and the remote address. |

## Not done yet

The Vercel project and the DNS record for `mcp.pincast.fm` come later. The lockfile waits for `@pincast/api`'s first publish to npm.
