# Security policy

Casa lets a language model control devices in your home: lights and heating, and possibly locks, alarms and garage doors. Security problems are taken seriously.

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through GitHub instead: go to the repository's **Security** tab and choose **Report a vulnerability**.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a week. Once the problem is fixed and released, you'll be credited in the advisory unless you'd rather not be.

## Supported versions

Only the latest release and `main` get security fixes.

## What counts

Please report anything that lets someone, or something, get around the controls Casa puts on the agent, for example:

- A tool the policy denies, or a `confirm` tool without a "yes", being run.
- The Home Assistant fast path running an intent the policy would deny or ask about.
- The web app or panel controlling entities or services outside its allow-list, or working without the `web.token` when one is set.
- Prompt injection through device names, media titles, calendar entries or other tool output that makes the agent take actions nobody asked for, despite the handbook's rules.
- Tokens or secrets leaking into logs, the browser, the panel's settings view or files with loose permissions.
- Claude Code getting shell, file or web access it shouldn't have.

These are known limitations rather than vulnerabilities:

- Without `web.token`, anyone on your network can use the web app and the panel. That's documented, and setting a token is recommended.
- The model can misunderstand a request and act on the wrong device within what the policy allows. Use `confirm` for anything you don't want acted on by mistake.
- Problems in Home Assistant, Claude Code, your model provider or other MCP servers should go to those projects.

## Running it safely

- Give Casa a **non-admin Home Assistant user** and expose only the entities it needs to Assist.
- Put locks, alarms, garage doors and anything else you care about under `confirm` (or `deny`).
- Set `web.token`, and keep the web app off the internet. If you need remote access, use a VPN or Home Assistant's own remote access, not a port forward.
- Keep `.env` and `config.yaml` private. Both are in `.gitignore`.
