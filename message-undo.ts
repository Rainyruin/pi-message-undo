import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AgentSession, CURRENT_SESSION_VERSION, type ExtensionAPI, type ExtensionContext, type FileEntry,
	InteractiveMode, type KeybindingsManager, type SessionEntry, SessionManager, VERSION,
} from "@earendil-works/pi-coding-agent";
import { contentText, type ImageContent } from "@earendil-works/pi-ai";
import { type EditorComponent, isKeyRelease, matchesKey, type TUI } from "@earendil-works/pi-tui";

const WIDGET = "message-undo";
const DEQUEUE = "app.message.dequeue";
const CONSUME = { consume: true };

// Pi 1.8.0 has no extension API for physical deletion or transcript redraw.
type LiveSession = Pick<AgentSession, "prompt" | "sessionManager" | "refreshContext" | "isBashRunning"> & {
	_promptPreflightCount: number;
	_isEmittingAgentSettled: boolean;
	_startRun: (...args: unknown[]) => Promise<void>;
};
type Host = {
	session: LiveSession;
	editor: EditorComponent;
	renderer: TUI & { getFocusedComponent(): unknown };
	keybindings: KeybindingsManager;
	footer: { invalidate(): void };
	getAllQueuedMessages(): { steering: string[]; followUp: string[] };
	getAppKeyDisplay(action: typeof DEQUEUE): string;
	rebuildChatFromMessages(): void;
};

function replaceFile(file: string, before: FileEntry[], removed: Set<string>) {
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1) throw new Error("Session is not a regular, singly linked file");
	accessSync(file, constants.W_OK);
	const original = readFileSync(file);
	const lines = new TextDecoder("utf-8", { fatal: true }).decode(original).split("\n").filter((line) => line.trim());
	let matches = false;
	try {
		matches = lines.length === before.length &&
			lines.every((line, i) => JSON.stringify(JSON.parse(line)) === JSON.stringify(before[i]));
	} catch { /* Malformed JSONL must not be rewritten. */ }
	if (!matches) throw new Error("Session file differs from the loaded session");
	const kept = lines.filter((_, i) => i === 0 || !removed.has(before[i]!.id));
	const temp = join(dirname(file), `.message-undo-${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", stat.mode & 0o777);
	try {
		try {
			writeFileSync(fd, `${kept.join("\n")}\n`, { flush: true });
		} finally {
			closeSync(fd);
		}
		// Pi has no shared session lock. Check for external changes again immediately before rename.
		const current = lstatSync(file);
		if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino || current.dev !== stat.dev ||
			current.mode !== stat.mode || !readFileSync(file).equals(original)) {
			throw new Error("Session file changed during replacement");
		}
		renameSync(temp, file);
	} catch (error) {
		try { rmSync(temp, { force: true }); } catch { /* Never touch the original here. */ }
		throw error;
	}
}

function prune(manager: SessionManager, id: string, leaf: string): SessionEntry[] {
	const header = manager.getHeader();
	const branch = manager.getBranch();
	const cut = branch.findIndex((entry) => entry.id === id);
	if (!header || header.version !== CURRENT_SESSION_VERSION || header.id !== manager.getSessionId() ||
		manager.getLeafId() !== leaf || cut < 0) {
		throw new Error("Session changed; cancel and recall the message again");
	}
	const removed = new Set(branch.slice(cut).map((entry) => entry.id));
	const entries = manager.getEntries();
	if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new Error("Duplicate session entry IDs");
	const kept = entries.filter((entry) => !removed.has(entry.id));
	for (const entry of kept) {
		if ((entry.parentId !== null && removed.has(entry.parentId)) ||
			((entry.type === "label" || entry.type === "context_edit") && removed.has(entry.targetId)) ||
			(entry.type === "branch_summary" && removed.has(entry.fromId)) ||
			(entry.type === "compaction" && removed.has(entry.firstKeptEntryId))) {
			throw new Error("Other history depends on this turn");
		}
	}
	if (entries.some((entry) => entry.type === "label" && removed.has(entry.id) && !removed.has(entry.targetId))) {
		throw new Error("This turn contains a label change for other history");
	}

	// Build the new indexes with Pi, then swap only the tree state (keep the live manager, file and ID).
	const next = SessionManager.inMemory(manager.getCwd(), undefined, [header, ...kept]);
	const parent = branch[cut]!.parentId;
	if (parent === null) next.resetLeaf();
	else next.branch(parent);
	next.buildSessionProjection();
	const state = {} as Record<string, unknown>;
	for (const key of ["fileEntries", "byId", "labelsById", "labelTimestampsById", "leafId"]) {
		const field = Object.getOwnPropertyDescriptor(next, key);
		if (!field || !Object.getOwnPropertyDescriptor(manager, key)?.writable) {
			throw new Error("Unsupported Pi session manager");
		}
		state[key] = field.value;
	}
	const file = manager.getSessionFile();
	if (file) replaceFile(file, [header, ...entries], removed);
	Object.assign(manager, state);
	return kept;
}

// Scope the hook to one prompt: native input handlers and auth run before commit, and the
// regular agent loop owns everything after it. An unrelated prompt never sees this proxy.
function sendReplacement(session: LiveSession, text: string, images: ImageContent[] | undefined, commit: () => void) {
	const submission = new Proxy(session, {
		get(target, key) {
			if (key === "_queuePrompt") return () => { throw new Error("Pi is busy"); };
			if (key === "_startRun") return (...args: unknown[]) => {
				commit();
				return target._startRun(...args);
			};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	// The recalled text was already expanded. Don't re-expand it or execute commands.
	return session.prompt.call(submission, text, { images, expandPromptTemplates: false });
}

function bind(host: Host, ctx: ExtensionContext) {
	const { session } = host;
	const manager = session.sessionManager;
	const ui = ctx.ui;
	type Edit = { editor: EditorComponent; restore: () => void; sending: boolean };
	let edit: Edit | undefined;
	const queued = () => {
		const { steering, followUp } = host.getAllQueuedMessages();
		return steering.length > 0 || followUp.length > 0;
	};
	const idle = () => host.session === session && ctx.isIdle() && !session.isBashRunning &&
		session._promptPreflightCount === 0 && !session._isEmittingAgentSettled && !queued();
	function finish() {
		if (!edit) return;
		edit.restore();
		edit = undefined;
		ui.setWidget(WIDGET, undefined);
	}

	const unlisten = ui.onTerminalInput((data) => {
		const { editor, keybindings } = host;
		if (host.renderer.getFocusedComponent() !== editor || isKeyRelease(data)) return;
		if (edit && edit.editor !== editor) finish();
		if (edit && matchesKey(data, "escape")) {
			finish();
			ui.setEditorText("");
			return CONSUME;
		}
		const recall = keybindings.matches(data, DEQUEUE);
		if (recall && queued()) {
			finish();
			return; // Let the native editor handle dequeue.
		}
		if (edit && (recall || keybindings.matches(data, "app.message.followUp") ||
			(edit.sending && keybindings.matches(data, "tui.input.submit")))) return CONSUME;
		if (!recall || !idle() || ui.getEditorText().length !== 0 || !editor.onSubmit) return;
		const previous = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user");
		const leaf = manager.getLeafId();
		if (!leaf || previous?.type !== "message" || previous.message.role !== "user") return;
		const id = previous.id;
		const leafId = leaf;
		const content = previous.message.content;
		if (typeof content !== "string" && !Array.isArray(content)) return;
		const text = contentText(content, "");
		const images = typeof content === "string" ? undefined : content.filter((part): part is ImageContent => part.type === "image");
		if (!text && !images?.length) return;

		const originalSubmit = editor.onSubmit;
		const current: Edit = { editor, sending: false, restore: () => {
			if (editor.onSubmit === submit) editor.onSubmit = originalSubmit;
			if (host.editor.onSubmit === submit) host.editor.onSubmit = originalSubmit;
		} };
		async function submit(replacement: string) {
			if (edit !== current || host.editor !== editor) {
				if (edit === current) finish();
				return originalSubmit.call(host.editor, replacement);
			}
			if (current.sending) return;
			if (!replacement.trim() && !images?.length) return;
			// The native editor has cleared on submit; keep the draft until the commit succeeds.
			ui.setEditorText(replacement);
			const draft = ui.getEditorText();
			current.sending = true;
			let committed = false;
			try {
				if (!idle()) throw new Error("Pi is busy");
				await sendReplacement(session, replacement, images, () => {
					if (edit !== current || host.editor !== editor || !idle() || ui.getEditorText() !== draft) {
						throw new Error("The editor or session changed during submission");
					}
					const kept = prune(manager, id, leafId);
					committed = true;
					session.refreshContext();
					host.rebuildChatFromMessages();
					host.footer.invalidate();
					finish();
					ui.setEditorText("");
					const history = (editor as EditorComponent & { history?: string[] }).history;
					const old = text.trim();
					if (Array.isArray(history) && !Object.isFrozen(history) && !kept.some((entry) => entry.type === "message" &&
						entry.message.role === "user" && contentText(entry.message.content ?? "", "").trim() === old)) {
						const index = history.indexOf(old);
						if (index >= 0) history.splice(index, 1);
					}
					editor.addToHistory?.(replacement);
				});
			} catch (error) {
				if (committed || edit === current) {
					const prefix = committed ? "Could not send replacement" : "Not sent; original message kept";
					ui.notify(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
			} finally {
				current.sending = false;
			}
		}
		edit = current;
		editor.onSubmit = submit;
		ui.setEditorText(text);
		ui.setWidget(WIDGET, [`${host.getAppKeyDisplay(DEQUEUE)} · Editing previous message`]);
		return CONSUME;
	});
	return () => { unlisten(); finish(); };
}

function getHost(ctx: ExtensionContext): Host | undefined {
	// Setting expansion to its current value is a synchronous native no-op. Use it only to
	// locate the live TUI instance, without leaving a process-wide patch in place.
	const prototype = InteractiveMode.prototype;
	const key = "setToolsExpanded";
	const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
	if (!descriptor?.configurable || typeof descriptor.value !== "function") return;
	let host: Host | undefined;
	Object.defineProperty(prototype, key, { ...descriptor, value(this: Host, expanded: boolean) {
		host = this;
		descriptor.value.call(this, expanded);
	} });
	try {
		ctx.ui.setToolsExpanded(ctx.ui.getToolsExpanded());
	} finally {
		Object.defineProperty(prototype, key, descriptor);
	}
	return host;
}

export default function messageUndo(pi: ExtensionAPI) {
	if (VERSION !== "1.8.0") return;
	let cleanup: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const host = getHost(ctx);
		if (host?.session.sessionManager === ctx.sessionManager && typeof host.rebuildChatFromMessages === "function" &&
			typeof host.getAppKeyDisplay === "function" && typeof host.session._startRun === "function") {
			cleanup = bind(host, ctx);
		}
	});
	pi.on("session_shutdown", () => { cleanup?.(); cleanup = undefined; });
}
