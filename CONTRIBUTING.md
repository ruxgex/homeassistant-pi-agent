# Contributing to Casa

Thanks for helping. Bug reports, fixes, new STT/TTS providers, widgets, themes and docs are all welcome.

## Before you start

- **Bugs:** open an issue with the bug template. Include your `config.yaml` with secrets removed, which agent provider and model you use, and the log (`CASA_LOG_LEVEL=debug`).
- **Features:** open an issue first for anything bigger than a small fix, so we can agree on the approach before you write it.
- **Security problems:** don't open a public issue. See [SECURITY.md](SECURITY.md).

## Setup

Requirements: Node.js ≥ 22. You don't need Claude Code, a Claude account or a Home Assistant install to develop or run the tests.

```bash
npm install
npm run typecheck            # server and web app
npm test                     # vitest
npm run dev -- chat          # run from source with tsx
npm run dev:ui               # web app with hot reload, API proxied to a running `casa web`
npx tsx test/helpers/demo-server.ts   # the web app on a mock Home Assistant and a scripted agent
```

The tests replace `claude` with `test/helpers/fake-claude.mjs` and Home Assistant with an in-process mock, so they run offline. The openWakeWord test only runs when the models are present: `casa download-models` with `alexa` listed, or `OWW_MODEL_DIR=/path`.

## Project layout

| Path | What it is |
|---|---|
| `src/agent/` | The agent: Claude Code and OpenAI-compatible backends, system prompt, confirmations |
| `src/mcp/` | MCP connections and the allow / deny / confirm policy |
| `src/homeassistant/` | Live context, the fast path, the WebSocket client |
| `src/voice/` | Wake word, VAD, STT, TTS, audio, the voice pipeline |
| `src/dashboard/` | The `casa_ui` tools and the dashboard store |
| `src/web/` | HTTP server, AG-UI endpoints, the diagnostics panel |
| `ui/` | The web app (React + Vite), themes and the WebGL component library |
| `claude-workspace/CLAUDE.md` | The house handbook the agent reads |
| `test/` | Vitest suites, fakes and fixtures |

## Pull requests

- Keep each PR to one change, and run `npm run typecheck && npm test` before opening it. CI runs both, plus the build.
- Add or update tests for behaviour changes. A bug fix should come with a test that fails without it.
- Update the README when you change configuration, commands or what the agent can do, and add a line under *Unreleased* in [CHANGELOG.md](CHANGELOG.md).
- Commit messages: a short sentence in the imperative saying what changes for the user ("Keep garage doors off the dashboard's cover widget"), and a body explaining why if it isn't obvious.
- Code style: TypeScript, tabs, ES modules. Match the code around you.

## Be careful with these

Casa controls real devices, so some code needs extra care. Explain the reasoning in the PR when you touch any of it:

- **Tool policy** (`src/mcp/policy.ts`) and **confirmations** (`src/agent/confirm.ts`, `src/agent/approval-server.ts`). Tools that match no rule must stay refused, and a declined confirmation must never run.
- **The fast path** (`src/homeassistant/fast-path.ts`). It must not run intents the policy would deny or ask about.
- **Dashboard taps** (`src/web/`, `src/dashboard/`, `src/homeassistant/types.ts`). Only entities on the dashboard and only allow-listed services. Locks, alarms, scripts, garage doors, gates and doors stay display-only.
- **The handbook's safety section** (`claude-workspace/CLAUDE.md`).
- **Secrets:** never log tokens, and keep generated files that hold them at mode 600.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
