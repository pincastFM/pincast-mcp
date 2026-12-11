# Pincast MCP server

[![pincastFM/pincast-mcp MCP server](https://glama.ai/mcp/servers/pincastFM/pincast-mcp/badges/score.svg)](https://glama.ai/mcp/servers/pincastFM/pincast-mcp)

This is an MCP server for coding agents that build on Pincast. With no key at all, an agent can search the developer docs, look up the API's error codes and list the apps in Pincast's public directory. Give it a test app's key and it registers sets and cards and records collects for test people, and it can read all of that back. When the agent needs a test app, the server hands it the command that makes one and can tell it where that app's claim link went. Sign in with your Pincast account and it also lists your own apps. It runs remotely over HTTP and takes test keys only, so nothing it writes is live data.

It runs at `https://mcp.pincast.fm/mcp`, and the official MCP Registry lists it as `fm.pincast/mcp`.

Glama lists it at [glama.ai/mcp/servers/pincastFM/pincast-mcp](https://glama.ai/mcp/servers/pincastFM/pincast-mcp), where you can browse its tools and see its quality score. To try it in a browser, open [Glama's MCP inspector](https://glama.ai/mcp/inspector) and connect it to `https://mcp.pincast.fm/mcp`.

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

## Your own apps, once you sign in

With sign-in switched on, the server has a tenth tool:

10. **`list_my_apps`** lists the apps you own on Pincast, test and live, newest first (`GET /v1/developer/apps`). It needs you signed in with your Pincast account, and it shows nobody else's apps. It only reads.

The first call to it answers 401. That answer points to this server's sign-in document, and your MCP client reads it, opens id.pincast.fm in your browser, asks you to allow the `apps:read` permission and offline access, then sends the call again with a token. Offline access gives your client a refresh token, so it renews the hour-long token on its own and you sign in once, not every hour. In Claude Code, run `/mcp` and pick `pincast` the first time. Claude Code needs nothing set up beforehand: id.pincast.fm reads Claude Code's own description from its address. The nine tools above keep working without signing in.

What the server does with your token:

- It checks the token in full: the signature against a key id.pincast.fm lists, that it's an access token, that id.pincast.fm issued it for `https://mcp.pincast.fm/mcp`, that it hasn't expired, and that it holds the permission the tool needs. A token that fails gets 401 with the reason, and one without the permission gets 403.
- It never sends your token anywhere. To read your apps, it asks id.pincast.fm for a token of its own, made for Pincast's developer API, and names you in the `Pincast-On-Behalf-Of` header. Pincast takes that header with this server's token and with no other.
- It never logs a token.

Two settings switch sign-in on: `PINCAST_MCP_CLIENT_ID` and `PINCAST_MCP_CLIENT_SECRET`, the id and secret of the server's own machine app at id.pincast.fm. Without them the server answers exactly as before, with nine tools and no sign-in. `PINCAST_ISSUER` and `PINCAST_MCP_RESOURCE` point a local copy at another sign-in service and another address.

The sign-in document (OAuth protected resource metadata) is at `/.well-known/oauth-protected-resource/mcp`, and also at `/.well-known/oauth-protected-resource`. It names this server's address, id.pincast.fm as its one sign-in service, the `apps:read` permission and `offline_access`.

## Why `start_test_app` makes no app

Pincast limits test apps by the address that asks for them: 2 every 10 minutes from one source. If this server made the apps, every agent using it would share those 2. So the agent runs the command on its own machine, where its own address is the one that counts.

The command never prints the key. It saves the key in `.env` as `PINCAST_KEY` and prints that file's path, the claim link and the app's id. The agent then sends and reads data with the `pincast` command (`sets put`, `sets get`, `collect` and `collects`), which reads the key from `.env` itself, so the key never enters the conversation. A client without a shell sets the key once as the `X-Pincast-Key` header, and this server's keyed tools use it.

The whole claim link appears only in the answer that made the app, because Pincast keeps nothing but a hash of its code. `get_claim_link` can't fetch it again, so it tells the agent where it went: the command's `claimUrl`, and `PINCAST_CLAIM_URL` in `.env`.

## Test keys only

The server holds no Pincast key of its own. The five keyed tools take the key from the `X-Pincast-Key` header the client was set up with, or from the tool's `key` argument, which is there for an agent that made its test app during the run. When both arrive, the argument wins.

Every key sent has to be a test key, meaning its app id starts `test-`, as in `pck_test-k3f7x2m4qa_...`. The server refuses any other key before it calls Pincast, on reads as well as writes:

| Code | When |
| :- | :- |
| `key_missing` | A keyed tool got no key. |
| `key_invalid` | The key doesn't read as a Pincast key. |
| `live_key_refused` | The key is a live key, whether it came in the header or the argument. |
| `test_person_required` | `get_collects` or `record_collect` named a person whose id doesn't start `test_`. |

No refusal repeats the key or any part of it.

A live key belongs on your own server, with `@pincast/api` or the `pincast` command, and never in an agent's tools. To make a test app and its key, run `npx @pincast/cli init <folder> --json` on your own machine (`start_test_app` answers with that command), or `npm create pincast my-app`.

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

To try it with no network, point it at the typed package's mock, which replies with the API file's own examples:

```sh
node -e "import('@pincast/api/mock').then((m) => m.startMock({ port: 4010 }))" &
PINCAST_API=http://127.0.0.1:4010/v1 npm start
claude mcp add -t http -s local pincast-local http://127.0.0.1:3333/mcp
```

`PINCAST_API` is the API's base address. It defaults to `https://api.pincast.fm/v1` and has to use https, or http on this machine.

## Run it locally over stdio

For a client that runs local stdio servers, install the dependencies and start `stdio.js`:

```sh
npm ci
PINCAST_KEY=pck_test-... node stdio.js
```

`npm run -s stdio` runs the same command (`-s` keeps npm's own lines off stdout, where the client reads). Leave `PINCAST_KEY` out if you only need the tools that take no key (`search_docs`, `get_error`, `list_apps` and `start_test_app`). Like the hosted server, it takes test keys only and refuses live keys before calling Pincast. Sign-in tools (`list_my_apps`) need the hosted server.

A client configuration looks like this, with `/path/to/pincast-mcp` set to your checkout:

```json
{
  "mcpServers": {
    "pincast": {
      "command": "node",
      "args": ["/path/to/pincast-mcp/stdio.js"],
      "env": {
        "PINCAST_KEY": "pck_test-..."
      }
    }
  }
}
```

## How it works

- **Stateless.** Every POST to `/mcp` gets a new server and transport, so there are no session ids, and the answer comes back as JSON. GET and DELETE return 405, since there's no stream to open and no session to end.
- **Web pages can call it.** Every answer allows any origin, and the browser's OPTIONS preflight gets a 204, so an MCP client running in a web page can connect. The server sets no cookie and holds no key, so a page can only send a test key or a token it already has.
- **One way to the API.** Every call goes through `@pincast/api`, the typed package, at the exact version in `package.json`.
- **The docs index** is `docs/llms-full.txt`: every docs page as Markdown in one file, copied from `https://docs.pincast.fm/llms-full.txt`. `docs/source.json` notes when it was fetched and its sha256. `npm run docs` fetches it again in one request, and the tests check the copy against that note. Search scores each section's words against the query, gives extra weight to its heading and page title, and needs no search package.
- **Error codes** come from the typed package's list. Each code's meaning is read from the errors page in the docs copy, and its one-sentence fix lives in `src/errors.js`. If the package and the page ever disagree, a test fails.

## Files

| Path | What it is |
| :- | :- |
| `api/mcp.js` | The Vercel function. `vercel.json` sends `/mcp` to it. |
| `api/oauth-protected-resource.js` | The sign-in document, as a Vercel function. It answers 404 until sign-in is switched on. |
| `server.js` | Serves the same handler on a port, for local runs and the tests. |
| `stdio.js` | Runs the nine non-sign-in tools over stdio, reading `PINCAST_KEY` from the environment. |
| `src/handler.js` | The HTTP handler: methods, the Host check and a fresh server per request. |
| `src/tools.js` | The tools and the server's instructions: nine, and `list_my_apps` with sign-in on. |
| `src/auth.js` | Sign-in: the settings, the token check, the sign-in document and the server's own token for the developer API. |
| `src/keys.js` | Which key a tool uses, and the refusals. |
| `src/docs.js` | The docs copy cut into sections, and the search. |
| `src/errors.js` | Error codes, their fixes and the lookup. |
| `docs/` | The docs copy and its source note. |
| `scripts/fetch-docs.mjs` | `npm run docs`. |
| `server.json` | The listing for the MCP Registry: the name `fm.pincast/mcp`, the title, the description, the version, the docs address, the icon and the remote address. |

## License

MIT. Security reports: [SECURITY.md](SECURITY.md).
