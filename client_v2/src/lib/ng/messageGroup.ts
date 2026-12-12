import * as catalogue from '$lib/paraglide-ng/messages';

type Message = (inputs?: Record<string, unknown>) => string;
export type MessageModule = Record<string, Message>;

/** Resolve generated messages while keeping each production route's dictionary small. */
export function messageGroup(modules: Record<string, MessageModule>) {
	// Paraglide's dev server emits one file per locale; production emits one file per message.
	// Vite removes this development-only reference to the full catalogue from production builds.
	const messages: MessageModule =
		import.meta.env.DEV && Object.keys(modules).length === 0
			? (catalogue as unknown as MessageModule)
			: Object.assign(Object.create(null), ...Object.values(modules));
	return (id: string, inputs?: Record<string, unknown>): string | undefined => {
		const value = Object.hasOwn(messages, id) ? messages[id](inputs) : undefined;
		// Paraglide returns the message ID when both the selected and base locale lack a value.
		return value === id ? undefined : value;
	};
}
