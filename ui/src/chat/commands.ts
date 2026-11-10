/** What the rest of the app can ask of the chat, which owns the conversation and the talk button. */
import { useEffect, useRef } from "react";

export interface ChatCommands {
	/** Send a message as if it had been typed. */
	ask(text: string): void;
	/** What the talk button does: start listening, or stop whatever is running. */
	talkOrStop(): void;
}

let current: ChatCommands | undefined;

export const askChat = (text: string) => current?.ask(text);
export const talkOrStop = () => current?.talkOrStop();

/** Called by the chat on every render; the commands always run with its latest state. */
export function useChatCommands(commands: ChatCommands): void {
	const latest = useRef(commands);
	useEffect(() => {
		latest.current = commands;
	});
	useEffect(() => {
		const own: ChatCommands = { ask: (t) => latest.current.ask(t), talkOrStop: () => latest.current.talkOrStop() };
		current = own;
		return () => {
			if (current === own) current = undefined;
		};
	}, []);
}
