# Security

## Reporting a vulnerability

Email support@pincast.fm. Please don't open a public issue or pull request for it: that shows the problem to everyone before there's a fix. It helps to include:

- what's involved: the address (mcp.pincast.fm), the tool or the sign-in
- the steps or a small example that shows it, and what it lets someone do

We'll confirm we have it and tell you when the fix ships.

## Scope

In scope: the code in this repo, and the server it runs at https://mcp.pincast.fm/mcp.

The same address takes reports about the Pincast API, id.pincast.fm and pincast.fm.

## What the server holds

No secret is in this repo. The server's settings live with its host. It takes test keys only (`pck_test-...`) and refuses live keys, and it never prints a key it was sent.
