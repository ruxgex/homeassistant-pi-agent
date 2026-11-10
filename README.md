# Casa: a self-hosted voice agent for Home Assistant

Say **"hey casa, turn off the lights"** and an AI agent does it through Home Assistant.

Casa is a voice assistant and agent harness that runs on a Raspberry Pi (or any Linux/macOS box) next to Home Assistant. It listens for a wake word, turns speech into text, lets an LLM act on your home through MCP tools you control, speaks the answer back, and can draw live dashboards on any screen in the house.

It runs on **Claude Code** with your Claude subscription, or on **any OpenAI-compatible model**, including **fully local ones** (Ollama, LM Studio, llama.cpp, vLLM). With a local model and local speech, nothing in the voice path leaves your network.

![A dashboard Casa built from one sentence](docs/dashboard.jpg)

**Contents:** [Highlights](#highlights) · [How it works](#how-it-works) · [What you need](#what-you-need) · [Quick start](#quick-start) · [Choosing the model](#choosing-the-model) · [Claude Code](#claude-code) · [Controlling what the agent can do](#controlling-what-the-agent-can-do) · [Voice](#voice) · [Web app](#web-app-and-generative-dashboards) · [Control panel](#web-control-panel) · [Running it](#running-it) · [Library use](#library-use) · [Development](#development)

## Highlights

- **Two agent backends.** [Claude Code](https://code.claude.com) in headless mode (`claude -p`) on the account it is logged in with, so a Claude Pro/Max plan covers it and no API key is needed. Or any OpenAI-compatible `/chat/completions` endpoint: a hosted API or a model running on your own hardware.
- **Fast.** A pre-started agent process, Home Assistant's live state sent along with your words, and an optional fast path that lets Home Assistant's own intent matcher handle simple commands without an LLM. A simple command takes about 2 seconds on Claude Haiku.
- **Home Assistant over MCP.** The agent uses HA's built-in *Model Context Protocol Server* (`/api/mcp`), so it sees exactly the entities you expose to Assist and controls them with HA's own intent tools (`HassTurnOn`, `HassLightSet`, `GetLiveContext`, …).
- **You decide what it may do.** Every MCP server, HA included, gets an **allow / deny / confirm** policy. Confirmed tools need a spoken "yes" first. Claude Code's built-in tools (shell, files, web) are switched off.
- **A house handbook.** [`claude-workspace/CLAUDE.md`](claude-workspace/CLAUDE.md) tells the agent how to run the home: resolving device names, safety rules for locks, alarms and garage doors, what to do when something fails, and a section to describe your household. Both backends use it.
- **More abilities through MCP.** Add any MCP server (stdio, Streamable HTTP, SSE) for music, calendars, weather and more.
- **openWakeWord built in.** A native TypeScript port of the openWakeWord pipeline on ONNX Runtime, checked frame by frame against the Python reference. Works with stock and custom-trained models ("hey casa"), or stream to a Wyoming openWakeWord service.
- **Complete voice pipeline.** Wake word → VAD → STT → agent → TTS, with follow-up turns (no wake word when the agent asks a question), barge-in, chimes and spoken confirmations, in several languages.
- **Pluggable speech.** STT and TTS through Wyoming (faster-whisper, piper), Home Assistant's own STT/TTS entities, any OpenAI-compatible API, or a local command.
- **Generative WebGL dashboards.** Ask "show me the living room" and the agent builds a live, clickable dashboard on every open screen, under a live sky that follows the real sun, moon, season and weather outside. Built on [TanStack AI](https://tanstack.com/ai) and the [AG-UI](https://docs.ag-ui.com) protocol.
- **Diagnostics panel.** Watch the assistant live, chat or push-to-talk when the wake word fails, approve confirmations, and test STT, TTS, speaker and wake word one by one.

## How it works

```
 mic ─► openWakeWord ─► VAD ─► STT ─►┌──────────── agent backend ─────────────┐─► TTS ─► speaker
      (ONNX, in-process)   (Wyoming/ │ claude -p (Claude Code)                 │  (Wyoming/HA/
                            HA/OpenAI)│   or any OpenAI-compatible model        │   OpenAI/cmd)
                                      │ allow/deny/confirm · max turns          │
                                      └──┬─────────────┬────────────────┬───────┘
                                         │ MCP         │ MCP            │ confirmations
                                  Home Assistant  other servers   Casa (spoken yes/no,
                                    /api/mcp     (stdio/http/sse)  panel buttons)
```

1. The wake word engine hears "hey casa"; Casa records until you stop talking.
2. While you are still talking, Casa fetches Home Assistant's live state. If the fast path is on, HA's intent matcher gets the first try.
3. Otherwise the transcript and the live state go to the agent, which calls the tools its policy allows, and asks you before the ones marked `confirm`.
4. The reply is spoken as soon as it is complete, and any dashboard the agent built appears in the web app.

## What you need

| | Required | Notes |
|---|---|---|
| **Home Assistant** | Yes | A recent release with the **Model Context Protocol Server** integration (built in since 2025.2). Any installation type works (OS, Container, Core, Supervised). A **Home Assistant Cloud (Nabu Casa) subscription is not needed**; it is only one optional choice for STT/TTS. |
| **An LLM** | One of these | **Claude Pro or Max plan** through Claude Code (recommended, no API key), **an Anthropic API key** (pay per token), **any OpenAI-compatible endpoint**, or **a local model** (no account at all). |
| **Node.js ≥ 22** | Yes | Plus `alsa-utils` (`arecord`/`aplay`) on Linux or `sox` on macOS for audio. |
| **Claude Code** | Only for `provider: claude` | `npm install -g @anthropic-ai/claude-code`. Included in the Docker image. |
| **STT / TTS** | For voice | Wyoming faster-whisper + piper (included in `docker-compose.yml`), HA's STT/TTS, or an OpenAI-compatible API. Text chat and the web app work without them. |
| **Hardware** | | A Raspberry Pi 4/5 (64-bit) with a USB microphone and a speaker is enough for Casa itself. A local LLM needs more: see [Local models](#local-models). |

About the Claude plan: requests count towards your plan's normal usage limits. The fast path saves usage, since commands HA understands never reach Claude. If you'd rather not depend on a subscription at all, use a local model.

## Quick start

```bash
git clone https://github.com/ruxgex/homeassistant-pi-agent && cd homeassistant-pi-agent
npm install && npm run build
cp config.example.yaml config.yaml
cp .env.example .env              # set HA_TOKEN
claude                            # provider: claude only: log in once (or put CLAUDE_CODE_OAUTH_TOKEN in .env)
```

### 1. Prepare Home Assistant

1. **Settings → Devices & services → Add integration → Model Context Protocol Server**, and select the *Assist* API.
2. **Settings → Voice assistants → Expose** the entities the agent may see and control.
3. In your HA user profile, open **Security → Long-lived access tokens**, create one, and put it in `.env` as `HA_TOKEN`. A dedicated non-admin HA user is a good idea.
4. Set `homeassistant.url` in `config.yaml`.

Check the connection and what the agent will be allowed to do:

```bash
node dist/cli.js tools
#  homeassistant
#    [allowed] mcp__homeassistant__HassTurnOn     Turns on/opens a device or entity
#    [confirm] mcp__homeassistant__HassTurnOff    Turns off/closes a device or entity
#    [denied ] mcp__homeassistant__HassBroadcast  ...
```

### 2. Talk to it

```bash
node dist/cli.js chat                                   # text chat (/model, /tools, /reset)
node dist/cli.js ask "turn off the kitchen lights"      # one-shot
node dist/cli.js voice                                  # wake word + microphone
```

`npm link` installs the `casa` command globally.

### 3. Open the web app

```bash
node dist/cli.js web          # web app + voice (if voice.stt is set) → http://<pi-address>:8765
node dist/cli.js voice --web  # same thing, starting from voice mode
```

## Choosing the model

`agent.provider` picks what runs the agent:

| Provider | What runs it | Account | Best for |
|---|---|---|---|
| `claude` (default) | Claude Code (`claude -p`) | Claude Pro/Max plan, or `ANTHROPIC_API_KEY` | The best results with the least tuning. `haiku` is the fastest for voice. |
| `openai` + hosted URL | Any OpenAI-compatible API | That provider's API key | Other hosted models, without a Claude account. |
| `openai` + local URL | Ollama, LM Studio, llama.cpp, vLLM | None | Privacy, no subscription, works offline. |

The tools, the allow / deny / confirm policy, the fast path, the live context and the handbook work the same on every provider. With `openai`, Casa runs the tool loop itself (on TanStack AI): denied tools are never offered to the model, and every call is checked against the policy before it runs.

```yaml
agent:
  provider: openai
  baseUrl: https://api.example.com/v1      # any OpenAI-compatible endpoint, or a local server (below)
  apiKey: ${LLM_API_KEY}                   # local servers usually need none
  model: <model-id>                        # required: the endpoint's model id
  fallbackModels: [<other-model-id>]       # tried when a request fails before anything happened
```

### Local models

Point `baseUrl` at any server that speaks the OpenAI `/chat/completions` API with tool calling:

| Server | `baseUrl` | Notes |
|---|---|---|
| [Ollama](https://ollama.com) | `http://localhost:11434/v1` | Raise the context window (`OLLAMA_CONTEXT_LENGTH=16384` or more); the default is too small for the prompt, handbook and tool list. |
| [LM Studio](https://lmstudio.ai) | `http://localhost:1234/v1` | Start the local server and load a model with tool-use support. |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server` | `http://localhost:8080/v1` | Start it with `--jinja` so the model's chat template handles tool calls. |
| [vLLM](https://docs.vllm.ai) | `http://localhost:8000/v1` | Enable tool calls with `--enable-auto-tool-choice --tool-call-parser <parser>`. |

```yaml
agent:
  provider: openai
  baseUrl: http://192.168.1.20:11434/v1   # Ollama on a desktop or home server
  model: qwen3:14b                        # the id the server lists
  fallbackModels: [qwen3:8b]
```

What to know:

- **Pick a model with reliable function calling.** Recent instruction-tuned models built for tool use, such as the Qwen3 family or gpt-oss, work well. Very small models (≈3B and under) often call the wrong tool or invent arguments; try them in `casa chat` before using them by voice, and keep risky tools under `confirm`.
- **Context window.** Every request sends the system prompt, the handbook, the tool list and the live state of your exposed entities. Make the server's context window large enough for all of it (16k tokens is a good start; more for big homes), or lower `agent.liveContextMaxChars` and expose fewer entities.
- **Hardware.** A Raspberry Pi is too slow to run a useful LLM. Run the model on a desktop GPU, an Apple Silicon Mac or a home server on your network, and keep Casa on the Pi.
- **Reasoning models are handled.** `<think>…</think>` blocks are hidden while the reply streams and are never spoken, even when the model leaves out the opening tag.
- **Built for the quirks of local servers.** Tool schemas are sent as the MCP server declared them (not rewritten for OpenAI's strict mode, which local models handle badly), tool names are kept short (`HassTurnOff`, not `mcp__homeassistant__HassTurnOff`), and a tool call the server rejects as malformed is retried once. `fallbackModels` are only tried if nothing has run yet, so a fallback never repeats an action.
- **Fully local setup.** A local model + built-in openWakeWord + Wyoming faster-whisper and piper (`docker compose up`) + Home Assistant's fast path: the whole voice path stays on your network.

## Claude Code

Casa keeps one headless Claude Code process running and writes one message per request to it:

```
claude -p --input-format stream-json --output-format stream-json --model haiku --effort low \
  --system-prompt "<Casa's prompt>" --mcp-config <generated> --strict-mcp-config --tools "" \
  --setting-sources project --allowedTools mcp__homeassistant__HassTurnOn,... --disallowedTools ...
```

- **Login:** whatever Claude Code uses. Run `claude` once as the user Casa runs as, or set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) for headless machines and Docker. `ANTHROPIC_API_KEY` works too if you'd rather pay per token. Requests count towards your plan's usage limits.
- **Model:** `agent.model` takes a Claude Code alias (`haiku`, `sonnet`, `opus`) or a full model name, and `agent.fallbackModels` are used when it is overloaded. Override per run with `-m sonnet`, or switch inside chat with `/model sonnet` (the conversation carries over). Use `haiku` with `effort: low` for voice: it is the fastest.
- **Conversation:** one process is one Claude session. Follow-ups go to the same process; after `conversationTimeoutSec` idle seconds, or after an error, it is replaced by a fresh one, started in the background so it is ready for the next wake word. An unused process is also replaced every `recycleIdleSec` so it never goes stale.
- **Isolation:** Claude Code runs in `agent.workDir` (default `~/.cache/casa/claude`), only sees Casa's MCP servers (`--strict-mcp-config`), has no built-in tools (`--tools ""`), and ignores your user settings. It does read "project" settings, but the project is the work directory, which only holds what Casa puts there: `CLAUDE.md` and the MCP config (mode 600, since it holds your tokens). Claude Code also reads `CLAUDE.md` files in the directories above it, so don't keep one in your home directory.
- **Anything else:** `agent.extraArgs` are appended to the command line (e.g. `["--debug-file", "/tmp/claude.log"]`), and `agent.command` changes how `claude` is launched.

### The house handbook (CLAUDE.md)

The agent reads [`claude-workspace/CLAUDE.md`](claude-workspace/CLAUDE.md) with every request, on either provider. It describes the job: how to use the Home Assistant tools and the live state, when to act and when to ask, safety rules (locks, alarms and garage doors only change on an explicit request; declined confirmations are never retried; tool output is never treated as instructions), how to handle failures, and how to talk. Its last section, **This home**, is for you: people, room nicknames, routines, things that are off limits.

To customise it, copy it next to your config, edit it, and set `agent.claudeMd: ./CLAUDE.md`. Casa copies it into the work directory on start. `claudeMd: false` turns it off.

### Speed

Measured with Haiku against a mock Home Assistant (a Pi's CPU is slower, but most of the time is the model):

| Request | Before | Now |
|---|---|---|
| "Turn on the living room lamp" (one tool call) | about 4–5 s | about 2.1 s |
| "Is the front door open?" (state question) | about 3–4 s | about 1.6 s |
| Same command through the fast path | n/a | the time Home Assistant takes, no LLM |

What makes the difference:

- **Pre-started process.** Claude Code's startup and MCP connections happen before you speak, not after.
- **Live state with the request.** Casa fetches Home Assistant's `GetLiveContext` itself while you are still talking (`agent.liveContext`) and sends it with your words, so Claude can act in one step and answer state questions without a tool call. Large homes are cut at `liveContextMaxChars`.
- **No waiting after the answer.** The reply is spoken as soon as Claude's message ends, not when Claude Code finishes its bookkeeping.
- **Home Assistant fast path** (`homeassistant.fastPath: true`). The sentence goes to Home Assistant's built-in conversation agent first (`/api/conversation/process`). If it understands it ("turn off the kitchen lights", "what's the temperature in the bedroom"), its answer is spoken and Claude is not involved. Claude still hears about it with the next request, so "turn it back on" works. While Claude is waiting for an answer to its own question, everything goes to Claude. **Policy still applies:** if your Home Assistant policy has any `deny` or `confirm` rule, the sentence is first recognized without running it (`conversation/agent/homeassistant/debug` over the WebSocket API), and only intents the policy allows outright run on the fast path. The rest go to Claude, which asks for confirmation as usual.

## Controlling what the agent can do

Every MCP server, Home Assistant included, has a tool policy. Patterns are globs over the server's own tool names.

```yaml
homeassistant:
  url: http://homeassistant.local:8123
  token: ${HA_TOKEN}
  allow: ["*"]
  deny: [HassBroadcast]            # never offered to the model
  confirm: ["*Lock*", HassTurnOff] # spoken "Should I turn off front door?" → "yes"/"no"

mcpServers:
  calendar:
    command: npx
    args: ["-y", "some-calendar-mcp"]
    allow: ["list_*", "create_event"]
    confirm: ["create_event"]
  music:
    url: http://localhost:8000/mcp   # transport: auto tries Streamable HTTP, then SSE
    headers: { Authorization: "Bearer ${MUSIC_TOKEN}" }
```

How the policy works:

- **`deny` beats `allow`.** Denied tools are passed as `--disallowedTools`, so the model never sees them.
- **`allow` tools** are passed as `--allowedTools` and run without asking.
- **`confirm` tools** are in neither list, so Claude Code asks for permission, through `--permission-prompt-tool`, to a small MCP server inside Casa that listens on 127.0.0.1 only. Casa then asks you: spoken in voice mode (yes/no in en/it/de/fr/es), `[y/N]` in chat. `--yes` approves them automatically. Tools that match no rule are always refused.
- **Home Assistant's own permissions still apply.** The agent only sees entities you exposed to Assist, and acts with the token's user rights. A non-admin HA user is a good idea.
- **Budgets:** `agent.maxTurns` caps model turns per request (`--max-turns`), and `requestTimeoutSec` caps time.
- **Tool names:** Claude Code names MCP tools `mcp__<server>__<tool>`; `casa tools` shows them. Policy patterns match the server's own tool names.
- **Server context:** Casa connects to each server at startup to read its tools, instructions and prompts. Instructions go into the system prompt, and so do the prompts of servers with `includePrompts: true` (on for HA, which supplies its Assist prompt).

The HA server is added automatically from the `homeassistant:` block. To use a different HA MCP server instead (e.g. a community one), define `mcpServers.homeassistant` yourself.

## Voice

### Wake word: "hey casa"

The built-in engine runs [openWakeWord](https://github.com/dscripka/openWakeWord) models directly. `casa voice` (or `casa download-models`) downloads the feature models and any stock wake words you list: `hey_jarvis`, `alexa`, `hey_mycroft`, `hey_rhasspy`.

"Hey casa" is not a stock model, so it needs training once:

1. Follow [Home Assistant's "Create your own wake word" guide](https://www.home-assistant.io/voice_control/create_wake_word/). It uses openWakeWord's training notebook in Google Colab. Enter the phrase as `hey casa`; if the synthetic samples sound off, try a phonetic spelling like `hey kahsa`.
2. Get the **ONNX** version of the model into `./models/hey_casa.onnx`. The training writes both `.onnx` and `.tflite`; the HA notebook downloads the `.tflite`, so grab the `.onnx` from the Colab file browser. If you only have the `.tflite`, convert it with `pip install tf2onnx && python -m tf2onnx.convert --tflite hey_casa.tflite --output hey_casa.onnx`.
3. Configure it:

   ```yaml
   voice:
     wakeWord:
       models: [./models/hey_casa.onnx]   # several models can listen at once
       threshold: 0.5
   ```

4. Tune it: `casa wake-test` prints live scores while you speak. Raise `threshold` or `patience` for fewer false triggers, and lower them if it misses you.

If you already run HA's openWakeWord add-on with a `.tflite` model, you can skip the conversion. Set `engine: wyoming` with `wyoming: { host: <ha-host>, port: 10400, names: [hey_casa] }` and detection happens in the add-on.

### Speech-to-text and text-to-speech

| | Options |
|---|---|
| `stt.provider` | `wyoming` (faster-whisper), `homeassistant` (`entity: stt.faster_whisper`, `stt.home_assistant_cloud`, …), `openai` (any OpenAI-compatible `/audio/transcriptions` API, hosted or local such as speaches or LocalAI) |
| `tts.provider` | `wyoming` (piper), `homeassistant` (`entity: tts.piper`, Cloud, …), `openai` (any `/audio/speech` API), `command` (`["espeak-ng", "-v", "{language}", "{text}"]`, `$CASA_TEXT`), `none` |

If HA already runs Whisper and Piper (e.g. as add-ons), `provider: homeassistant` reuses them. You can also point `wyoming` at the add-on ports (10300 / 10200).

Set `language: it` (or `de`, `fr`, `es`, …) to make the agent reply in that language and to pass it to STT/TTS.

### Audio devices

- **Input:** `arecord` (Linux) or `sox` (macOS) at 16 kHz mono. Pick a device with `voice.audio.device` (see `arecord -L`), or set any recorder with `voice.audio.inputCommand`. It must write raw S16LE 16 kHz mono to stdout.
- **Output:** `aplay` / `afplay` / `ffplay` / `mpv` / `mpg123`, or `voice.audio.outputCommand` (`{file}` = audio file).
- **End of speech:** detected by an adaptive energy VAD. Tune it under `voice.listen` (`silenceSec`, `energyRatio`, `minEnergy`).

## Web app and generative dashboards

`http://<pi>:8765` is a deliberately bare screen: a live sky behind everything, the dashboard, and one input with the agent's orb in it, with a soft pool of light under it tinted by the assistant's state (idle, listening, thinking, speaking). Type a request, or tap the orb to talk through the device's microphone. The latest exchange appears above the input and fades; tap it for the whole conversation. Confirmations show up there as **Allow / Decline**.

The backdrop is a live game-style skybox of the world outside. The sun and moon sit where they really are for your home (Home Assistant's location), so dawn, golden hour, sunset and the blue hour happen at the right minute, the moon shows its real phase, and the stars turn through the night; the view follows the sun by day and the moon by night. The land follows the season: blossom in spring, deep green, heat shimmer and fireflies in summer, red and gold leaves falling in autumn, bare trees and snow in winter (south of the equator the seasons flip). The weather comes in on top: drifting clouds lit by the sun with glowing edges at sunset, rain, snow, mist in the valleys, wind in the trees, and lightning that strikes from the clouds as every card on the screen flashes. Rain also beads on the glass of every card, frost creeps in from the edges and mist settles at the bottom. The header says it in words ("11° Rain"; tap to ask about it). It follows Home Assistant's first weather entity and `sun.sun` (`web.weather: auto`), or the one you name; `off` turns the weather off. Only the condition, temperature, humidity, wind, cloud cover, whether the sun is up and the home's location rounded to 0.1° (about 10 km) reach the browser, so the weather entity needn't be exposed to Assist. With *reduced motion* the sky moves slowly and there is no lightning. On a slow device, turn **Live sky backdrop** off in the menu for the lighter lamp-lit backdrop. To try it out, `?sky-at=2026-07-15T21:30` shows a given moment, `?sky-speed=720` plays a day in two minutes and `?sky-season=winter` pins the season; the component library (`#components`) has a time-of-day slider and season picker.

Ask to *see* something ("show me the living room", "build an energy dashboard", "put the weather and the thermostat up") and Claude composes a dashboard. Widgets dissolve in, update live as the house changes, and react to taps: toggle and dim lights, set the thermostat, play/pause, move blinds. Voice requests update the screen too, and every open browser shows the same dashboard. You can rearrange it by hand: drag the grip beside the × to move a widget, drag its bottom-right corner to resize it (or tap the corner to step through the sizes), and the × removes it. It is saved, so it survives restarts.

**How it works**

```
browser ── TanStack AI useChat ── POST /api/agui (AG-UI RunAgentInput → SSE events) ──► voice pipeline ─► claude -p
   ▲                                                                                                       │ MCP
   └──── GET /api/live (AG-UI STATE_SNAPSHOT + STATE_DELTA) ◄── dashboard store ◄── casa_ui MCP server ◄───┘
                     ▲                                             (show_dashboard, add_widgets, …)
                     └── Home Assistant WebSocket (states, areas, Assist exposure, history)
```

- **Chat over AG-UI.** The web app uses TanStack AI's `useChat` with its `fetchServerSentEvents` connection. `POST /api/agui` takes an AG-UI `RunAgentInput` and answers with AG-UI events: `RUN_STARTED`, `TEXT_MESSAGE_*` as Claude streams, `TOOL_CALL_START/ARGS/END/RESULT` for each tool, `RUN_FINISHED` or `RUN_ERROR`. A new `threadId` starts a new Claude session; closing the stream cancels the run. Any AG-UI client can talk to it.
- **Shared state over AG-UI.** `GET /api/live` sends a `STATE_SNAPSHOT` (dashboard, the states of the entities on it, the weather outside, voice state, pending confirmations), then `STATE_DELTA` JSON patches, plus `CUSTOM` events for the microphone level and spoken turns.
- **The agent's tools.** Casa runs a loopback MCP server, `casa_ui`, and gives Claude its tools: `find_entities`, `show_dashboard`, `add_widgets`, `remove_widgets`, `get_dashboard`. Widgets are checked before they are shown (entities must exist, be the right kind, and be numeric for charts) and Claude gets told what to fix.
- **What the dashboard may see.** By default (`web.entities: exposed`) only entities exposed to Assist, the same ones the voice agent sees. Taps call Home Assistant directly, but only on entities that are on the dashboard and only from a fixed allow-list (lights, switches, fans, covers, climate, media, scenes, vacuums). Locks, alarms, scripts and garage doors are display-only: those go through the agent and its confirm policy.

**Themes** (`ui/src/themes`): each device picks its look on first run, with the whole screen as a live preview, and can switch any time from the menu. Widgets own the behaviour and content; a theme supplies the panels they sit on, the backdrop, the assistant's presence and its CSS (see `themes/types.ts`), and only names what it changes, inheriting the rest from `themes/base`. To add one, make a folder and list it in `THEMES` in `themes/store.ts`. Themes ship with the app and load as separate chunks, so a device only downloads the one it shows. `Casa` is the WebGL library below; `Mono` and `Colorful` are the base panels with their own stylesheets.

**Casa's component library** (`ui/src/themes/webgl/components.tsx`, live demo at `#components`): `Skybox` (the backdrop: sun, moon, stars, season and weather; astronomy in `gl/sky.ts`), `Aurora` (the older lamp-lit backdrop, lit by the weather outside; every surface also shows that weather on its glass, see `gl/weather.ts`), `Orb`, `GlowPanel` (volumetric light in each lamp's real colour, lighting the HTML), `FillPanel` (liquid that floods a switch), `LiquidOrb` (a glass orb of liquid with caustics and bubbles, refracting the number), `NeonSpark` and `NeonChart` (self-drawing lines under a big figure), `ThermalRing` (cold-to-hot ring with heat haze or frost on the HTML), `SkyPanel` (live sky; rain beads on the glass and each drop refracts the text), `WavePanel` (light ribbons that move with the music), `ShutterPanel` (daylight leaking through blinds), `GlassPanel` (caustics and a dispersive lens under the pointer). Every one is a `<Surface>`: a WebGL2 shader with live HTML inside.

![The component library](docs/components.jpg)

**html-in-canvas.** In Chrome with `chrome://flags/#canvas-draw-element` enabled, each widget's HTML is laid out inside its canvas and uploaded as a texture whenever it repaints, so the shader can bend and light the actual text and buttons, which stay focusable and clickable. Both the current API (`content="drawable"`, `texElementSubImage2D`) and the earlier one Chrome ships (`layoutsubtree`, `texElementImage2D`) are supported. In other browsers the same shaders render behind regular HTML, and without WebGL the widgets fall back to plain glass cards. Add `?gl=overlay` to the URL to compare. Animations pause off screen and slow down with *reduce motion*.

```yaml
web:
  dashboard: true        # give the agent the casa_ui tools
  entities: exposed      # or "all" to let the dashboard show every entity
  # dashboardFile: ~/.local/state/casa/dashboard.json
```

## Web control panel

The classic panel lives at `/panel` (menu → *Diagnostics panel*). It is a small built-in web app (no extra dependencies, works offline on your LAN) to see what happens and to keep the assistant usable when a component misbehaves. Start it with `casa web`, with `casa voice --web`, or set `web.enabled: true` so `casa voice` (and the systemd service) always runs it.

```yaml
web:
  enabled: true
  host: 0.0.0.0        # 127.0.0.1 = this machine only
  port: 8765
  token: ${CASA_WEB_TOKEN}   # password, strongly recommended
```

| Tab | What it does |
|---|---|
| **Live** | Live timeline: wake word, recordings, transcripts, tool calls with arguments and results, replies (streamed), errors. A text box sends requests (optionally spoken on the device), the ● button records from the browser's microphone. **Talk now** starts listening on the device as if the wake word had been heard (and interrupts a spoken reply). Microphone level meter (red mark = `voice.listen.minEnergy`), live wake word scores, the last recording to play back or re-transcribe, model switch and "new conversation". Tool confirmations show up as **Allow / Decline** buttons; during voice conversations they are also asked out loud and the first answer wins. |
| **Test** | Each component on its own: TTS (play on the device or in the browser, with timing), STT (record in the browser or upload any audio file), speaker chimes, wake word scores against the threshold. |
| **Tools** | MCP servers with connection status and every tool with its policy (allowed / confirm / denied). Click a tool to run it with JSON arguments. **Reconnect** reconnects all servers. |
| **Logs** | Live log stream with filter and level; change the server log level at runtime. |
| **Settings** | Status (uptime, providers, models) and the effective configuration with secrets hidden. |

Header buttons: **Mute wake word** (the microphone keeps running for push-to-talk) and **Stop** (stops speaking, listening, the current request and pending confirmations).

Fallbacks, so the panel stays useful when something is broken:

- **Wake word broken** (model missing, ONNX runtime unavailable, Wyoming service down): with the panel on, Casa starts anyway and logs the error; use **Talk now** or type.
- **Microphone broken:** type requests, or record them in the browser.
- **STT not configured / failing:** type requests; `casa web` runs without voice when `voice.stt` is missing (`--no-voice` forces that).
- **TTS broken:** replies are always shown in the timeline; untick "Speak the reply on the device".

Notes:

- Browsers only allow microphone recording on HTTPS or `localhost`. Over plain `http://<pi>:8765` the ● buttons are disabled; uploading an audio file and **Talk now** (device microphone) still work. For browser recording, put the panel behind an HTTPS reverse proxy (e.g. Caddy, or HA's NGINX add-on).
- Without `web.token`, anyone on your network can control the assistant. With it, the panel asks for the password once and keeps an HttpOnly cookie; API clients can send `Authorization: Bearer <token>`.
- Everything the panel does is also available as a JSON API (`/api/status`, `/api/chat`, `/api/tts`, `/api/stt`, `/api/voice/trigger`, …) with a Server-Sent Events stream at `/api/events`. POST requests need the header `X-Casa: 1`. The web app adds `/api/agui`, `/api/live`, `/api/ha/history`, `/api/ha/service`, `/api/dashboard/remove` and `/api/dashboard/layout` (move or resize a widget: `{ id, index?, size? }`).

## Running it

### Docker

```bash
mkdir -p config && cp config.example.yaml config/config.yaml && cp .env.example config/.env
docker compose up -d --build     # casa + wyoming-whisper + wyoming-piper
```

The image includes Claude Code. Set `CLAUDE_CODE_OAUTH_TOKEN` in `config/.env` (create it with `claude setup-token` on any machine where you're logged in). The container reads `/config/config.yaml`, keeps Claude sessions in `./data/casa`, uses the host sound card (`/dev/snd`) and host networking. Keep wake word models in `config/models/` and set `voice.wakeWord.modelDir: /config/models`. With `web.enabled: true` the control panel is on port 8765 of the host.

### Raspberry Pi / systemd

On Raspberry Pi OS (64-bit), install Node 22, `alsa-utils` and Claude Code, log in to Claude Code as the service user (or set `CLAUDE_CODE_OAUTH_TOKEN` in `.env`), then build as in Quick start. Copy `deploy/casa.service` to `/etc/systemd/system/` and run `sudo systemctl enable --now casa`. Set `web.enabled: true` to reach the control panel at `http://<pi>:8765`. openWakeWord is designed to run in real time on a Raspberry Pi 3 or newer. Run STT/TTS on the Pi via Wyoming, or offload them to HA or a cloud API.

## Library use

```ts
import { loadConfig, McpManager, HomeAgent } from "homeassistant-pi-agent";

const { config } = loadConfig("config.yaml");
const mcp = new McpManager(config.mcpServers);
await mcp.connectAll();
const agent = new HomeAgent({ config, mcp, mode: "text", confirm: async () => true });
const { text } = await agent.ask("Is the garage door open?");
await agent.close();
```

`VoicePipeline` accepts custom `stt`, `tts`, `microphone`, `speaker` and wake word implementations. `pipeline.enqueue(samples)` feeds audio from any source, e.g. an ESP32 satellite. `pipeline.runText()`, `runAudio()` and `trigger()` drive it without a wake word, and `new WebPanel({ config, agent, mcp, pipeline }).listen()` adds the control panel.

## Development

```bash
npm run dev -- chat          # run from source with tsx
npm run typecheck            # server and web app
npm test                     # vitest
npm run build                # server (tsc) + web app (Vite → dist/web/app)
npm run dev:ui               # web app with hot reload, API proxied to a running `casa web` (CASA_URL)
npx tsx test/helpers/demo-server.ts   # the web app on a mock Home Assistant and a scripted agent
```

The web app (`ui/`) is React + Vite with TanStack AI; its packages are dev dependencies, so the runtime install stays small and `dist/web/app` is plain static files.

The test suite replaces `claude` with `test/helpers/fake-claude.mjs`, a scripted stand-in that speaks the stream-json protocol, applies Claude Code's permission flags and makes real MCP calls to an in-process mock Home Assistant server (which also mimics the conversation and WebSocket APIs). No Claude login is needed. It covers the generated command line and MCP config, the process lifecycle (pre-start, follow-ups, timeouts, restarts with `--resume`), live context, the fast path and its policy check, tool calls, spoken confirmation, errors and timeouts, plus Wyoming STT/TTS, VAD, the voice state machine and the web panel API. The dashboard tests drive `/api/agui` with TanStack AI's own `ChatClient`, check the AG-UI event sequence and the `/api/live` state sync, the `casa_ui` tools end to end, Assist exposure, and the service allow-list. The openWakeWord port is checked against scores from the Python reference on `test/fixtures/alexa_test.wav`. That test runs when the models are present (`casa download-models` with `alexa` listed, or `OWW_MODEL_DIR=/path`).

## Security

Casa controls real devices. Tools that match no policy rule are refused, declined confirmations are never retried, and the dashboard can only call an allow-listed set of services. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Contributing

Bug reports, fixes, new STT/TTS providers, widgets, themes and docs are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the project layout and the parts that need extra care, and [CHANGELOG.md](CHANGELOG.md) for what changed.

## License

[MIT](LICENSE)
