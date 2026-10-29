# Casa: a Home Assistant voice agent on the pi agent harness

Say **"hey casa, turn off the lights"** and an LLM agent does it through Home Assistant.

Casa is a small, self-hosted voice assistant/agent harness:

- **Agent loop by [pi](https://github.com/badlogic/pi-mono)** (`@mariozechner/pi-agent-core` + `@mariozechner/pi-ai`). Use any model from Anthropic, OpenAI, Google, Groq, Mistral, xAI, OpenRouter, Bedrock and others, or local models through Ollama, LM Studio, vLLM or llama.cpp. Fallback models take over automatically when the primary errors.
- **Home Assistant over MCP.** It connects to HA's built-in *Model Context Protocol Server* (`/api/mcp`), so the agent sees exactly the entities you expose to Assist and controls them with HA's own intent tools (`HassTurnOn`, `HassTurnOff`, `HassLightSet`, `GetLiveContext`, …).
- **More MCP servers** (stdio, Streamable HTTP, SSE) add abilities such as music, calendars or weather. Each server gets an **allow / deny / confirm** policy, so you decide what the agent may do and what needs a spoken "yes" first.
- **openWakeWord built in.** A native TypeScript port of the openWakeWord pipeline runs on ONNX Runtime. It is verified frame-by-frame against the Python reference and works with stock and custom-trained models (e.g. "hey casa"). Alternatively, stream to a Wyoming openWakeWord service.
- **Microphone pipeline:** wake word → capture until silence → STT → agent → TTS. It has follow-up turns (no wake word needed when the agent asks a question), barge-in, chimes and spoken confirmations.
- **Pluggable speech:** STT and TTS can be Wyoming (faster-whisper, piper), Home Assistant's own STT/TTS entities, any OpenAI-compatible API, or a local command.

```
 mic ─► openWakeWord ─► VAD ─► STT ─►┌──────────── pi agent ────────────┐─► TTS ─► speaker
      (ONNX, in-process)   (Wyoming/ │ any model · fallbacks · history  │  (Wyoming/HA/
                            HA/OpenAI)│ tool budget · confirm policy     │   OpenAI/cmd)
                                      └───────┬──────────────┬───────────┘
                                              │ MCP          │ MCP
                                     Home Assistant      other servers
                                       /api/mcp        (stdio / http / sse)
```

## Quick start

Requirements: Node.js ≥ 20, and on Linux `alsa-utils` (`arecord`/`aplay`). On macOS, `sox`.

```bash
git clone https://github.com/RuggeroCapo/homeassistant-pi-agent && cd homeassistant-pi-agent
npm install && npm run build
cp config.example.yaml config.yaml
cp .env.example .env              # set HA_TOKEN and your model API key
```

### 1. Prepare Home Assistant

1. **Settings → Devices & services → Add integration → Model Context Protocol Server**, and select the *Assist* API.
2. **Settings → Voice assistants → Expose** the entities the agent may see and control.
3. In your HA user profile, open **Security → Long-lived access tokens**, create one, and put it in `.env` as `HA_TOKEN`.
4. Set `homeassistant.url` in `config.yaml`.

Check the connection and what the agent will be allowed to do:

```bash
node dist/cli.js tools
#  homeassistant
#    [allowed] HassTurnOn       Turns on/opens a device or entity
#    [confirm] HassTurnOff      Turns off/closes a device or entity
#    [denied ] HassBroadcast    ...
```

### 2. Talk to it

```bash
node dist/cli.js chat                                   # text chat (/model, /tools, /reset)
node dist/cli.js ask "turn off the kitchen lights"      # one-shot
node dist/cli.js voice                                  # wake word + microphone
```

`npm link` installs the `casa` command globally.

## Models

The model is any pi-ai provider plus a model id; `casa models` and `casa models <provider>` list what is available.

```yaml
agent:
  model: { provider: anthropic, id: claude-haiku-4-5 }   # fast, cheap, great at tool use
  fallbackModels:
    - { provider: openai, id: gpt-5.4-mini }
    - { provider: ollama, id: qwen3:8b }                 # local, OpenAI-compatible
```

- API keys come from the standard environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, …) or `apiKey:` on the model.
- Model ids not yet in pi-ai's catalog still work for known providers.
- Local and custom endpoints: the providers `ollama`, `lmstudio`, `vllm`, `llamacpp` and `litellm` have default URLs. For anything else, set `api: openai-completions` (or `anthropic-messages`, …) and `baseUrl`. You can also set `contextWindow`, `maxTokens`, `reasoning`, `vision`, `headers` and `compat`.
- Override per run with `-m provider/id`, or switch inside chat with `/model openai/gpt-5.4-mini`.

For voice, pick a fast model. Small local models work, but tool calling quality varies a lot, so a model with strong function calling makes a real difference.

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

- **`deny` beats `allow`.** Denied tools are never shown to the model.
- **`confirm` tools** run only after the user approves: spoken in voice mode (yes/no in en/it/de/fr/es), `[y/N]` in chat. `--yes` approves them automatically.
- **Home Assistant's own permissions still apply.** The agent only sees entities you exposed to Assist, and acts with the token's user rights. A non-admin HA user is a good idea.
- **Budgets:** `agent.maxToolCalls` caps tool calls per request, and `requestTimeoutSec` caps time.
- **Tool names:** with several servers, names are prefixed `<server>_` (override with `prefix:`).
- **Server context:** server instructions are added to the system prompt, and so are the prompts of servers with `includePrompts: true` (on for HA, which supplies its Assist prompt).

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
| `stt.provider` | `wyoming` (faster-whisper), `homeassistant` (`entity: stt.faster_whisper`, `stt.home_assistant_cloud`, …), `openai` (OpenAI, Groq, speaches, LocalAI: any `/audio/transcriptions` API) |
| `tts.provider` | `wyoming` (piper), `homeassistant` (`entity: tts.piper`, Cloud, …), `openai` (any `/audio/speech` API), `command` (`["espeak-ng", "-v", "{language}", "{text}"]`, `$CASA_TEXT`), `none` |

If HA already runs Whisper and Piper (e.g. as add-ons), `provider: homeassistant` reuses them. You can also point `wyoming` at the add-on ports (10300 / 10200).

Set `language: it` (or `de`, `fr`, `es`, …) to make the agent reply in that language and to pass it to STT/TTS.

### Audio devices

- **Input:** `arecord` (Linux) or `sox` (macOS) at 16 kHz mono. Pick a device with `voice.audio.device` (see `arecord -L`), or set any recorder with `voice.audio.inputCommand`. It must write raw S16LE 16 kHz mono to stdout.
- **Output:** `aplay` / `afplay` / `ffplay` / `mpv` / `mpg123`, or `voice.audio.outputCommand` (`{file}` = audio file).
- **End of speech:** detected by an adaptive energy VAD. Tune it under `voice.listen` (`silenceSec`, `energyRatio`, `minEnergy`).

## Running it

### Docker

```bash
mkdir -p config && cp config.example.yaml config/config.yaml && cp .env.example config/.env
docker compose up -d --build     # casa + wyoming-whisper + wyoming-piper
```

The container reads `/config/config.yaml`, uses the host sound card (`/dev/snd`) and host networking. Keep wake word models in `config/models/` and set `voice.wakeWord.modelDir: /config/models`.

### Raspberry Pi / systemd

On Raspberry Pi OS (64-bit), install Node 22 and `alsa-utils`, then build as in Quick start. Copy `deploy/casa.service` to `/etc/systemd/system/` and run `sudo systemctl enable --now casa`. openWakeWord is designed to run in real time on a Raspberry Pi 3 or newer. Run STT/TTS on the Pi via Wyoming, or offload them to HA or a cloud API.

## Library use

```ts
import { loadConfig, McpManager, HomeAgent } from "homeassistant-pi-agent";

const { config } = loadConfig("config.yaml");
const mcp = new McpManager(config.mcpServers);
await mcp.connectAll();
const agent = new HomeAgent({ config, mcp, mode: "text", confirm: async () => true });
const { text } = await agent.ask("Is the garage door open?");
```

`VoicePipeline` accepts custom `stt`, `tts`, `microphone`, `speaker` and wake word implementations. `pipeline.enqueue(samples)` feeds audio from any source, e.g. an ESP32 satellite.

## Development

```bash
npm run dev -- chat          # run from source with tsx
npm run typecheck
npm test                     # vitest
```

The test suite uses pi-ai's faux provider (scripted LLM) against an in-process mock Home Assistant MCP server and a stdio MCP server. It covers tool calls, policy and confirmation, fallbacks, budgets, history, Wyoming STT/TTS, VAD and the voice state machine. The openWakeWord port is checked against scores from the Python reference on `test/fixtures/alexa_test.wav`. That test runs when the models are present (`casa download-models` with `alexa` listed, or `OWW_MODEL_DIR=/path`).

## License

MIT
