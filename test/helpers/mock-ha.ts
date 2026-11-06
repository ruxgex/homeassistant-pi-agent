import { createHash } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	GetPromptRequestSchema,
	ListPromptsRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export const HA_TOKEN = "test-token";

const targetSchema = {
	type: "object",
	properties: {
		name: { type: "string", description: "Device name" },
		area: { type: "string", description: "Area name" },
		domain: { type: "array", items: { type: "string" } },
	},
};

/**
 * A tiny stand-in for Home Assistant's MCP server (`/api/mcp`): Assist-style tools with plain
 * JSON Schema, an "Assist" prompt, and bearer-token auth.
 */
export async function startMockHomeAssistant() {
	const devices: Record<string, "on" | "off"> = { "kitchen lights": "on", "living room lamp": "off", "front door": "off" };
	const calls: { name: string; args: Record<string, unknown> }[] = [];
	/** Sentences run through the built-in conversation agent (/api/conversation/process). */
	const conversations: string[] = [];
	/** Entity states served over the WebSocket API (get_states, state_changed events). */
	const states: Record<string, { state: string; attributes: Record<string, unknown> }> = {
		"light.kitchen": { state: "on", attributes: { friendly_name: "Kitchen lights", brightness: 200, rgb_color: [255, 200, 120] } },
		"light.living_room_lamp": { state: "off", attributes: { friendly_name: "Living room lamp" } },
		"sensor.living_temperature": { state: "21.5", attributes: { friendly_name: "Living room temperature", unit_of_measurement: "°C", device_class: "temperature" } },
		"lock.front_door": { state: "locked", attributes: { friendly_name: "Front door" } },
		"cover.garage": { state: "closed", attributes: { friendly_name: "Garage door", device_class: "garage" } },
		"sensor.secret": { state: "42", attributes: { friendly_name: "Not exposed" } },
		"calendar.family": { state: "off", attributes: { friendly_name: "Family" } },
		"todo.shopping": { state: "1", attributes: { friendly_name: "Shopping" } },
		"timer.pasta": { state: "active", attributes: { friendly_name: "Pasta", duration: "0:10:00", remaining: "0:10:00", finishes_at: "2030-01-01T10:10:00+00:00", editable: true } },
		// Not exposed either: the web app still reads them for its ambient weather.
		"weather.forecast_home": {
			state: "rainy",
			attributes: { friendly_name: "Forecast Home", temperature: 11.4, temperature_unit: "°C", humidity: 82, wind_speed: 14, wind_speed_unit: "km/h", wind_bearing: 250, cloud_coverage: 75 },
		},
		"sun.sun": { state: "above_horizon", attributes: { friendly_name: "Sun", elevation: 31.4, azimuth: 201.2 } },
	};
	/** Service calls received over the WebSocket API. */
	const serviceCalls: { domain: string; service: string; data: unknown; target: unknown }[] = [];
	const subscribers = new Set<(event: unknown) => void>();
	const stateObj = (id: string) => ({ entity_id: id, ...states[id], last_changed: new Date().toISOString(), last_updated: new Date().toISOString() });
	/** Change a state and notify state_changed subscribers, like HA does. */
	const setState = (id: string, state: string, attributes?: Record<string, unknown>) => {
		const old = states[id] ? stateObj(id) : null;
		states[id] = { state, attributes: attributes ?? states[id]?.attributes ?? {} };
		for (const s of subscribers) s({ event_type: "state_changed", data: { entity_id: id, old_state: old, new_state: stateObj(id) } });
	};

	/** The Assist device names above, as entities: an intent also changes the entity, so the dashboard sees it. */
	const deviceEntities: Record<string, string> = { "kitchen lights": "light.kitchen", "living room lamp": "light.living_room_lamp", "front door": "lock.front_door" };
	const entityFor = (name: string) =>
		deviceEntities[name] ?? Object.keys(states).find((id) => String(states[id].attributes.friendly_name ?? "").toLowerCase() === name);
	/** HassTurnOn/HassTurnOff on a device or entity name; false when nothing matches. */
	const turn = (name: string, on: boolean): boolean => {
		const id = entityFor(name);
		if (!(name in devices) && !id) return false;
		if (name in devices) devices[name] = on ? "on" : "off";
		if (id) {
			const domain = id.split(".")[0];
			const attributes = { ...states[id].attributes };
			if (domain === "light" && !on) delete attributes.brightness;
			if (domain === "cover") attributes.current_position = on ? 100 : 0;
			setState(id, domain === "lock" ? (on ? "locked" : "unlocked") : domain === "cover" ? (on ? "open" : "closed") : on ? "on" : "off", attributes);
		}
		return true;
	};

	// A toy version of HA's built-in intent matcher: "turn on/off the <device>".
	const recognize = (text: string): { intent: string; device: string } | undefined => {
		const m = /^turn (on|off) (?:the )?(.+?)[.!]?$/i.exec(text.trim());
		if (!m || !(m[2].toLowerCase() in devices || entityFor(m[2].toLowerCase()))) return undefined;
		return { intent: m[1].toLowerCase() === "on" ? "HassTurnOn" : "HassTurnOff", device: m[2].toLowerCase() };
	};

	const makeServer = () => {
		const server = new Server({ name: "home-assistant", version: "2026.10.0" }, { capabilities: { tools: {}, prompts: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{ name: "HassTurnOn", description: "Turns on/opens a device or entity", inputSchema: targetSchema },
				{ name: "HassTurnOff", description: "Turns off/closes a device or entity", inputSchema: targetSchema },
				{ name: "GetLiveContext", description: "Provides real-time information about the CURRENT state of devices", inputSchema: { type: "object", properties: {} } },
				{ name: "HassBroadcast", description: "Broadcast a message through the home", inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } },
			],
		}));
		server.setRequestHandler(CallToolRequestSchema, async (req) => {
			const args = (req.params.arguments ?? {}) as Record<string, unknown>;
			calls.push({ name: req.params.name, args });
			const name = String(args.name ?? "").toLowerCase();
			switch (req.params.name) {
				case "GetLiveContext":
					return { content: [{ type: "text", text: Object.entries(devices).map(([n, s]) => `- ${n}: ${s}`).join("\n") }] };
				case "HassTurnOn":
				case "HassTurnOff": {
					if (!turn(name, req.params.name === "HassTurnOn")) return { isError: true, content: [{ type: "text", text: `MatchFailedError: no device named ${name}` }] };
					return { content: [{ type: "text", text: JSON.stringify({ success: true, targets: [name] }) }] };
				}
				default:
					return { content: [{ type: "text", text: "ok" }] };
			}
		});
		server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "Assist", description: "Default prompt" }] }));
		server.setRequestHandler(GetPromptRequestSchema, async () => ({
			messages: [{ role: "assistant", content: { type: "text", text: "You are a voice assistant for Home Assistant. Answer in plain text." } }],
		}));
		return server;
	};

	const http: HttpServer = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${HA_TOKEN}`) {
			res.writeHead(401).end("Unauthorized");
			return;
		}
		if (req.url === "/api/conversation/process" && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const { text } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			conversations.push(text);
			const hit = recognize(text);
			res.writeHead(200, { "Content-Type": "application/json" });
			if (!hit) {
				res.end(JSON.stringify({ response: { response_type: "error", data: { code: "no_intent_match" }, speech: { plain: { speech: "Sorry, I couldn't understand that" } } } }));
				return;
			}
			const on = hit.intent === "HassTurnOn";
			turn(hit.device, on);
			res.end(JSON.stringify({ response: { response_type: "action_done", speech: { plain: { speech: `Turned ${on ? "on" : "off"} the ${hit.device}` } } } }));
			return;
		}
		if (!req.url?.startsWith("/api/mcp")) {
			res.writeHead(404).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		// Stateless mode, like HA: a fresh server + transport per request.
		const server = makeServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
	});
	// Just enough of the WebSocket protocol for HA's API: auth, then the intent debug command.
	http.on("upgrade", (req, socket: Duplex) => {
		if (req.url !== "/api/websocket") return socket.destroy();
		const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const send = (obj: unknown) => {
			const payload = Buffer.from(JSON.stringify(obj));
			const header =
				payload.length < 126
					? Buffer.from([0x81, payload.length])
					: payload.length < 65536
						? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255])
						: Buffer.from([0x81, 127, 0, 0, 0, 0, (payload.length >>> 24) & 255, (payload.length >> 16) & 255, (payload.length >> 8) & 255, payload.length & 255]);
			if (!socket.destroyed) socket.write(Buffer.concat([header, payload]));
		};
		let buf = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 2) {
				const opcode = buf[0] & 0x0f;
				let len = buf[1] & 0x7f;
				let off = 2;
				if (len === 126) {
					len = buf.readUInt16BE(2);
					off = 4;
				}
				if (buf.length < off + 4 + len) return;
				const mask = buf.subarray(off, off + 4);
				const data = Buffer.from(buf.subarray(off + 4, off + 4 + len).map((b, i) => b ^ mask[i % 4]));
				buf = buf.subarray(off + 4 + len);
				if (opcode === 8) return socket.end();
				const msg = JSON.parse(data.toString("utf8"));
				if (msg.type === "auth") send(msg.access_token === HA_TOKEN ? { type: "auth_ok" } : { type: "auth_invalid", message: "Invalid access token" });
				else if (msg.type === "get_config") send({ id: msg.id, type: "result", success: true, result: { latitude: 52.3731, longitude: 4.8922, time_zone: "Europe/Amsterdam" } });
				else if (msg.type === "get_states") send({ id: msg.id, type: "result", success: true, result: Object.keys(states).map(stateObj) });
				else if (msg.type === "config/entity_registry/list")
					send({ id: msg.id, type: "result", success: true, result: Object.keys(states).map((id) => ({ entity_id: id, area_id: id.includes("living") ? "living_room" : id.includes("kitchen") ? "kitchen" : null })) });
				else if (msg.type === "config/device_registry/list") send({ id: msg.id, type: "result", success: true, result: [] });
				else if (msg.type === "config/area_registry/list")
					send({ id: msg.id, type: "result", success: true, result: [{ area_id: "living_room", name: "Living room" }, { area_id: "kitchen", name: "Kitchen" }] });
				else if (msg.type === "homeassistant/expose_entity/list")
					send({ id: msg.id, type: "result", success: true, result: { exposed_entities: Object.fromEntries(Object.keys(states).filter((id) => id !== "sensor.secret" && !id.startsWith("weather.") && id !== "sun.sun").map((id) => [id, { conversation: true }])) } });
				else if (msg.type === "subscribe_events") {
					const sub = (event: unknown) => send({ id: msg.id, type: "event", event });
					subscribers.add(sub);
					socket.on("close", () => subscribers.delete(sub));
					send({ id: msg.id, type: "result", success: true, result: null });
				} else if (msg.type === "call_service") {
					serviceCalls.push({ domain: msg.domain, service: msg.service, data: msg.service_data, target: msg.target });
					if (msg.domain === "calendar" && msg.service === "get_events") {
						// Like Home Assistant, this service refuses to run unless the caller asks for its response.
						if (!msg.return_response) send({ id: msg.id, type: "result", success: false, error: { code: "service_validation_error", message: "needs return_response" } });
						else
							send({
								id: msg.id,
								type: "result",
								success: true,
								result: {
									context: {},
									response: {
										"calendar.family": {
											events: [
												{ summary: "Dentist", start: "2030-01-02T09:00:00+00:00", end: "2030-01-02T09:30:00+00:00", description: "private", location: "Main St" },
												{ summary: "Holiday", start: "2030-01-01", end: "2030-01-02", description: "private" },
											],
										},
									},
								},
							});
						continue;
					}
					const id = msg.target?.entity_id;
					if (["light", "switch", "fan", "input_boolean"].includes(msg.domain) && states[id] && ["toggle", "turn_on", "turn_off"].includes(msg.service))
						setState(id, msg.service === "toggle" ? (states[id].state === "on" ? "off" : "on") : msg.service === "turn_on" ? "on" : "off");
					send({ id: msg.id, type: "result", success: true, result: { context: {} } });
				} else if (msg.type === "history/history_during_period") {
					const now = Date.now() / 1000;
					const result = Object.fromEntries(
						(msg.entity_ids as string[]).map((id) => [id, [20, 20.5, 21, 21.5].map((v, i) => ({ s: String(v), lu: now - (4 - i) * 3600 }))]),
					);
					send({ id: msg.id, type: "result", success: true, result });
				} else if (msg.type === "todo/item/list") {
					const items = [
						{ uid: "1", summary: "Milk", status: "needs_action", due: "2030-01-02", description: "private" },
						{ uid: "2", summary: "Eggs", status: "completed" },
					];
					send({ id: msg.id, type: "result", success: true, result: { items } });
				} else if (msg.type === "conversation/agent/homeassistant/debug") {
					const hit = recognize(msg.sentences[0]);
					send({ id: msg.id, type: "result", success: true, result: { results: [hit ? { intent: { name: hit.intent }, match: true } : null] } });
				}
			}
		});
		socket.on("error", () => {});
		send({ type: "auth_required" });
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const { port } = http.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${port}`,
		devices,
		calls,
		conversations,
		states,
		serviceCalls,
		setState,
		close: () =>
			new Promise<void>((resolve) => {
				http.closeAllConnections();
				http.close(() => resolve());
			}),
	};
}
