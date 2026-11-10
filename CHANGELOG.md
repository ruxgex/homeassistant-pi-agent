# Changelog

Notable changes to Casa. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-11-10

First public release.

### Agent

- Agent loop on Claude Code in headless mode (`claude -p`), on the account Claude Code is logged in with. A pre-started process is kept per conversation, so a simple command takes about 2 seconds.
- Any OpenAI-compatible endpoint as an alternative (`agent.provider: openai`): Groq, OpenAI, Ollama, LM Studio and other local servers.
- A house handbook (`claude-workspace/CLAUDE.md`) with safety rules for locks, alarms and garage doors, and a section to describe your household.
- Home Assistant over its built-in MCP server, plus any other MCP servers (stdio, Streamable HTTP, SSE). Each has an allow / deny / confirm policy, with spoken confirmations.
- Home Assistant fast path: simple commands go to HA's intent matcher without the LLM, within the policy.
- Live context sent with each request, so the agent can act in one step.

### Voice

- openWakeWord ported to TypeScript on ONNX Runtime, checked against the Python reference, or a Wyoming openWakeWord service.
- Wake word → VAD → STT → agent → TTS, with follow-up turns, barge-in and chimes.
- STT and TTS through Wyoming, Home Assistant, any OpenAI-compatible API or a local command, in several languages.

### Web

- A generative WebGL dashboard app on TanStack AI and AG-UI: the agent builds live dashboards from a sentence, with device widgets, plots, bar charts, calendars, to-do lists and timers.
- A live skybox of the real sky and weather outside, and themes (Casa, Mono, Colorful).
- A diagnostics panel for testing each component, running tools, reading logs and approving confirmations.

### Running it

- Docker Compose with Wyoming Whisper and Piper, and a systemd unit for Raspberry Pi.

[Unreleased]: https://github.com/RuggeroCapo/homeassistant-pi-agent/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/RuggeroCapo/homeassistant-pi-agent/releases/tag/v0.1.0
