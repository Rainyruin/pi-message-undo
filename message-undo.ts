import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import type {
	AgentSession, AgentSessionEventListener, ExtensionAPI, ExtensionContext, FileEntry,
	KeybindingsManager, SessionEntry, SessionHeader, SessionManager,
} from "@earendil-works/pi-coding-agent";
import { contentText, type ImageContent } from "@earendil-works/pi-ai";
import { type Component, type EditorComponent, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

const WIDGET = "message-undo";
const DEQUEUE = "app.message.dequeue";
const CONSUME = { consume: true };
type AgentMessage = AgentSession["messages"][number];

function replaceFile(file: string, before: FileEntry[], kept: SessionEntry[]) {
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1) throw new Error("Session is not a regular, singly linked file");
	accessSync(file, constants.W_OK);
	const original = readFileSync(file);
	const lines = new TextDecoder("utf-8", { fatal: true }).decode(original).split("\n").filter((line) => line.trim());
	let matches = false;
	try {
		matches = lines.length === before.length && lines.every((line, i) => {
			const expected = JSON.stringify(before[i]);
			return line === expected || JSON.stringify(JSON.parse(line)) === expected;
		});
	} catch { /* Malformed JSONL must not be rewritten. */ }
	if (!matches) throw new Error("Session file differs from the loaded session");
	const keep = new Map(kept.map((entry) => [entry.id, entry]));
	const nextLines = lines.flatMap((line, i) => {
		if (i === 0) return [line];
		const entry = keep.get(before[i]!.id);
		return entry ? [entry === before[i] ? line : JSON.stringify(entry)] : [];
	});
	const temp = join(dirname(file), `.message-undo-${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", stat.mode & 0o777);
	try {
		try {
			writeFileSync(fd, `${nextLines.join("\n")}\n`, { flush: true });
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

function setLeaf(manager: SessionManager, id: string | null) {
	if (id === null) manager.resetLeaf();
	else manager.branch(id);
}

function checkRemoval(entries: SessionEntry[], removed: Set<string>) {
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

	return kept;
}

function prune(adapter: PiAdapter, removed: Set<string>, repairBranch = false) {
	const manager = adapter.sessionManager;
	const header = adapter.requireSessionHeader();
	const entries = manager.getEntries();
	const branch = repairBranch ? manager.getBranch() : [];
	const active = new Set(branch.map((entry) => entry.id));
	const parent = (id: string | null) => {
		while (id !== null && removed.has(id)) id = manager.getEntry(id)!.parentId;
		return id;
	};
	// Only reconnect the active branch around omitted failures. Other branches stay untouched.
	const kept = checkRemoval(repairBranch ? entries.map((entry) => {
		if (!active.has(entry.id) || removed.has(entry.id)) return entry;
		const parentId = parent(entry.parentId);
		if (entry.type === "compaction" && removed.has(entry.firstKeptEntryId)) {
			const index = branch.findIndex((candidate) => candidate.id === entry.firstKeptEntryId);
			const firstKept = branch.slice(index + 1).find((candidate) => !removed.has(candidate.id));
			if (index >= 0 && firstKept) return { ...entry, parentId, firstKeptEntryId: firstKept.id };
		}
		return parentId === entry.parentId ? entry : { ...entry, parentId };
	}) : entries, removed);

	adapter.replaceSessionEntries(header, entries, kept, parent(manager.getLeafId()));
	return kept;
}

function lastReply(branch: SessionEntry[]) {
	return branch.findLast((entry) => entry.type === "message" &&
		(entry.message.role === "user" || entry.message.role === "assistant"));
}

function failed(entry: SessionEntry | undefined) {
	return entry?.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error";
}

function progress(entry: SessionEntry) {
	return entry.type === "message" && (entry.message.role === "toolResult" ||
		(entry.message.role === "assistant" && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted"));
}

type LiveSession = Pick<AgentSession, "agent" | "prompt" | "sessionManager" | "refreshContext" | "isBashRunning" | "isStreaming" | "isCompacting"> &
	Partial<Pick<AgentSession, "subscribe">> & {
		_promptPreflightCount: number;
		_isEmittingAgentSettled: boolean;
		_agentRunAbortRequested?: boolean;
		_queuePrompt: (...args: unknown[]) => Promise<void>;
		_prepareRun: (...args: unknown[]) => Promise<AgentSession["messages"]>;
		_startRun: (...args: unknown[]) => Promise<void>;
		_validateModelAndAuth: () => Promise<void>;
	};
type Host = {
	session: LiveSession;
	editor: EditorComponent;
	renderer: { getFocusedComponent(): Component | null };
	keybindings: KeybindingsManager;
	footer: { invalidate(): void };
	getAllQueuedMessages(): { steering: string[]; followUp: string[] };
	getAppKeyDisplay(action: typeof DEQUEUE): string;
	rebuildChatFromMessages(): void;
};

// Boundary for the native hooks not exposed by Pi's extension API.
class PiAdapter {
	readonly sessionManager: SessionManager;
	private readonly host: Host;
	private readonly session: LiveSession;
	private readonly ctx: ExtensionContext;

	private constructor(host: Host, session: LiveSession, ctx: ExtensionContext) {
		this.host = host;
		this.session = session;
		this.ctx = ctx;
		this.sessionManager = session.sessionManager;
	}

	static connect(ctx: ExtensionContext): PiAdapter | undefined {
		const host = PiAdapter.getHost(ctx);
		const session = host?.session;
		if (host && session && session.sessionManager === ctx.sessionManager &&
			typeof Pi.SessionManager?.inMemory === "function" && typeof Pi.CURRENT_SESSION_VERSION === "number" &&
			typeof ctx.isIdle === "function" && typeof ctx.ui.onTerminalInput === "function" &&
			typeof host.renderer?.getFocusedComponent === "function" && typeof host.keybindings?.matches === "function" &&
			typeof host.getAllQueuedMessages === "function" && typeof host.getAppKeyDisplay === "function" &&
			typeof host.rebuildChatFromMessages === "function" && typeof host.footer?.invalidate === "function" &&
			typeof session.prompt === "function" && typeof session.refreshContext === "function" &&
			typeof session._startRun === "function" && typeof session._queuePrompt === "function" &&
			typeof session._prepareRun === "function" && typeof session._validateModelAndAuth === "function" &&
			typeof session.agent?.continue === "function" &&
			typeof session._promptPreflightCount === "number" && typeof session._isEmittingAgentSettled === "boolean") {
			return new PiAdapter(host, session, ctx);
		}
	}

	private static getHost(ctx: ExtensionContext): Host | undefined {
		// Setting expansion to its current value locates the live TUI without a lasting prototype patch.
		const prototype = Pi.InteractiveMode?.prototype;
		if (!prototype || typeof ctx.ui.setToolsExpanded !== "function" || typeof ctx.ui.getToolsExpanded !== "function") return;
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
		} catch {
			return;
		} finally {
			Object.defineProperty(prototype, key, descriptor);
		}
		return host;
	}

	get editor(): EditorComponent { return this.host.editor; }
	get keybindings(): KeybindingsManager { return this.host.keybindings; }
	isCurrentSession() { return this.host.session === this.session; }
	hasFocus(editor: EditorComponent) { return this.host.renderer.getFocusedComponent() === editor; }
	recallKeyDisplay() { return this.host.getAppKeyDisplay(DEQUEUE); }

	hasQueuedMessages() {
		// Native dequeue includes the TUI's own compaction queue, not just the session queue.
		const { steering, followUp } = this.host.getAllQueuedMessages();
		return steering.length > 0 || followUp.length > 0;
	}

	isIdle() {
		return this.isCurrentSession() && this.ctx.isIdle() && !this.session.isBashRunning &&
			this.session._promptPreflightCount === 0 && !this.session._isEmittingAgentSettled && !this.hasQueuedMessages();
	}

	canDeferRecall(hasFailedReply: () => boolean) {
		const { session } = this;
		return !session.isBashRunning && (session.isCompacting ||
			((session.isStreaming || session._isEmittingAgentSettled) &&
				(session._agentRunAbortRequested === true || hasFailedReply())));
	}

	subscribe(listener: AgentSessionEventListener) {
		return typeof this.session.subscribe === "function" ? this.session.subscribe(listener) : undefined;
	}

	redraw() {
		this.session.refreshContext();
		this.host.rebuildChatFromMessages();
		this.host.footer.invalidate();
	}

	removeHistoryEntry(editor: EditorComponent, text: string, stillInSession: () => boolean) {
		const history = (editor as EditorComponent & { history?: string[] }).history;
		if (Array.isArray(history) && !Object.isFrozen(history) && !stillInSession()) {
			const index = history.indexOf(text);
			if (index >= 0) history.splice(index, 1);
		}
	}

	requireSessionHeader(): SessionHeader {
		const manager = this.sessionManager;
		const header = manager.getHeader();
		if (!header || header.version !== Pi.CURRENT_SESSION_VERSION || header.id !== manager.getSessionId()) {
			throw new Error("Unsupported Pi session format");
		}
		return header;
	}

	replaceSessionEntries(header: SessionHeader, entries: SessionEntry[], kept: SessionEntry[], leaf: string | null) {
		const manager = this.sessionManager;
		// Build the new indexes with Pi, then swap only the tree state (keep the live manager, file and ID).
		const next = Pi.SessionManager.inMemory(manager.getCwd(), undefined, [header, ...kept]);
		setLeaf(next, leaf);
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
		if (file) replaceFile(file, [header, ...entries], kept);
		Object.assign(manager, state);
	}

	async sendReplacement(
		text: string, images: ImageContent[] | undefined, resume: boolean,
		start: () => void, prepared: (user: AgentMessage | undefined) => void,
	) {
		const { session } = this;
		const nativeValue = (target: object, key: PropertyKey) => {
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		};
		// Scope overrides to this run. Keep Pi's run/abort/retry lifecycle on resume,
		// but continue from the existing transcript instead of preparing another user message.
		const agent = resume ? new Proxy(session.agent, {
			get: (target, key) => key === "prompt" ? () => target.continue() : nativeValue(target, key),
		}) : session.agent;
		const submission: LiveSession = new Proxy(session, {
			get(target, key) {
				if (key === "agent") return agent;
				if (key === "_queuePrompt") return () => { throw new Error("Pi is busy"); };
				if (key === "_startRun") return (...args: unknown[]) => {
					start();
					return target._startRun.apply(submission, args);
				};
				if (key === "_prepareRun") return async (...args: unknown[]) => {
					if (resume) return [];
					const messages = await target._prepareRun(...args);
					prepared(messages.find((message) => message.role === "user"));
					return messages;
				};
				return nativeValue(target, key);
			},
		});
		if (resume) {
			await session._validateModelAndAuth();
			return submission._startRun();
		}
		// The recalled text was already expanded. Don't re-expand it or execute commands.
		return session.prompt.call(submission, text, { images, expandPromptTemplates: false });
	}
}

function bind(adapter: PiAdapter, ctx: ExtensionContext) {
	const manager = adapter.sessionManager;
	const ui = ctx.ui;
	type Edit = { editor: EditorComponent; restore: () => void; sending: boolean };
	let edit: Edit | undefined;
	let pending: { editor: EditorComponent; id: string } | undefined;
	const latestUser = (branch = manager.getBranch()) => branch.findLast((entry) => entry.type === "message" && entry.message.role === "user");
	// Pi trims input on submit, so a stray space or newline isn't a draft.
	const editorReady = (editor: EditorComponent) => adapter.isCurrentSession() && adapter.editor === editor &&
		adapter.hasFocus(editor) && !ui.getEditorText().trim();
	function finish() {
		if (!edit) return;
		edit.restore();
		edit = undefined;
		ui.setWidget(WIDGET, undefined);
	}

	function recallPrevious(editor: EditorComponent, expectedId?: string) {
		const branch = manager.getBranch();
		const previous = latestUser(branch);
		let leafId = manager.getLeafId();
		if (!leafId || previous?.type !== "message" || previous.message.role !== "user" ||
			(expectedId !== undefined && previous.id !== expectedId) || !editor.onSubmit) return;
		const { id, parentId } = previous;
		const raw = previous.message.content;
		// Context edits keep the original user ID. Stop looking when we reach that user.
		const revision = branch.findLast(e => e.id === id || (e.type === "context_edit" && e.targetId === id));
		const content = revision?.type === "context_edit" ? revision.replacement?.content : raw;
		if (typeof content !== "string" && !Array.isArray(content)) return;
		const text = contentText(content, "");
		const images = typeof content === "string" ? undefined : content.filter((part): part is ImageContent => part.type === "image");
		if (!text && !images?.length) return;

		const originalSubmit = editor.onSubmit;
		const current: Edit = { editor, sending: false, restore: () => {
			if (editor.onSubmit === submit) editor.onSubmit = originalSubmit;
			if (adapter.editor.onSubmit === submit) adapter.editor.onSubmit = originalSubmit;
		} };
		async function submit(replacement: string) {
			if (edit !== current || adapter.editor !== editor) {
				if (edit === current) finish();
				return originalSubmit.call(adapter.editor, replacement);
			}
			if (current.sending) return;
			if (!replacement.trim() && !images?.length) return;
			// The native editor has cleared on submit; keep the draft until the commit succeeds.
			ui.setEditorText(replacement);
			const draft = ui.getEditorText();
			current.sending = true;
			let started = false, completed = false;
			let originalIds: Set<string> | undefined;
			let resumeEdits: Set<string> | undefined;
			let user: AgentMessage | undefined;
			const recorded = () => user !== undefined && manager.getEntries().some((entry) => entry.type === "message" && entry.message === user);
			try {
				if (!adapter.isIdle()) throw new Error("Pi is busy");
				const branch = manager.getBranch();
				const cut = branch.findIndex((entry) => entry.id === id);
				if (cut < 0 || manager.getLeafId() !== leafId) throw new Error("Session changed; cancel and recall the message again");
				const turn = branch.slice(cut);
				const resume = failed(lastReply(turn)) && turn.some(progress);
				const removed = new Set((resume ? turn.filter(failed) : turn).map((entry) => entry.id));
				await adapter.sendReplacement(replacement, images, resume, () => {
					if (edit !== current || adapter.editor !== editor || !adapter.isIdle() || ui.getEditorText() !== draft || manager.getLeafId() !== leafId) {
						throw new Error("The editor or session changed during submission");
					}
					if (resume) {
						// Track only edits written by this attempt, even if a later append fails.
						resumeEdits = new Set<string>();
						const attempts = [...removed];
						const edits = new Map<string, boolean>();
						for (const entry of turn) {
							if (entry.type !== "context_edit" || !removed.has(entry.targetId)) continue;
							edits.set(entry.targetId, entry.replacement === null);
							if (entry.replacement === null) removed.add(entry.id);
						}
						for (const attempt of attempts) {
							if (!edits.get(attempt)) resumeEdits.add(manager.appendContextEdit(attempt, null));
						}
						for (const omission of resumeEdits) removed.add(omission);
						if (replacement.trim() !== text.trim()) resumeEdits.add(manager.appendContextEdit(id, {
							content: [{ type: "text", text: replacement }, ...(images ?? [])],
						}));
					} else {
						const entries = manager.getEntries();
						checkRemoval(entries, removed);
						// Branch in memory first. Never erase the old turn before Pi has persisted its replacement.
						setLeaf(manager, parentId);
						originalIds = new Set(entries.map((entry) => entry.id));
					}
					started = true;
					adapter.redraw();
					finish();
					ui.setEditorText("");
				}, (message) => { user = message; });
				if (!started || !adapter.isCurrentSession()) return;
				if (!resume && !recorded()) throw new Error("Pi did not record the replacement");
				completed = true;
				const kept = prune(adapter, removed, resume);
				if (resume) adapter.redraw();
				else {
					const old = contentText(raw ?? "", "").trim();
					adapter.removeHistoryEntry(editor, old, () => kept.some((entry) => entry.type === "message" &&
						entry.message.role === "user" && contentText(entry.message.content ?? "", "").trim() === old));
					editor.addToHistory?.(replacement);
				}
			} catch (error) {
				if (!adapter.isCurrentSession()) return;
				const persisted = recorded();
				if (resumeEdits && !completed) {
					const staged = resumeEdits;
					// Only our edits and Pi's startup model/thinking selection may follow the old leaf.
					const boundary = manager.getBranch().findLast(e => e.id === leafId ||
						(!staged.has(e.id) && e.type !== "model_change" && e.type !== "thinking_level_change"));
					if (boundary?.id !== leafId) {
						ui.notify(`Resume changed the session; history kept: ${String(error)}`, "error");
						return;
					}
					try {
						if (staged.size) prune(adapter, staged, true);
						leafId = manager.getLeafId();
						adapter.redraw();
					} catch (rollbackError) {
						if (!edit && editorReady(editor)) showDraft(draft);
						ui.notify(`Could not roll back resume: ${String(rollbackError)}`, "error");
						return;
					}
				} else if (originalIds && !persisted) {
					const added = manager.getBranch().filter((entry) => !originalIds!.has(entry.id));
					if (!added.some((entry) => progress(entry) || (entry.type === "message" && entry.message.role === "user"))) {
						setLeaf(manager, leafId);
						// Loading JSONL selects the last entry, so remove only the failed startup's new tail.
						try { if (added.length) prune(adapter, new Set(added.map((entry) => entry.id))); }
						catch { /* The original branch is still intact if the file cannot be changed. */ }
						adapter.redraw();
					}
				}
				if (started && !persisted && !completed && !edit && editorReady(editor)) showDraft(draft);
				if (started || edit === current) {
					const prefix = completed ? "Could not clean up old records" : persisted ? "Replacement recorded" : "Not sent; original message kept";
					ui.notify(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
			} finally {
				current.sending = false;
			}
		}
		function showDraft(value: string) {
			edit = current;
			editor.onSubmit = submit;
			ui.setEditorText(value);
			ui.setWidget(WIDGET, [`${adapter.recallKeyDisplay()} · Editing previous message`]);
		}
		showDraft(text);
		return CONSUME;
	}

	const unsubscribe = adapter.subscribe((event) => {
		if (!pending || (event.type !== "agent_settled" && event.type !== "compaction_end")) return;
		const request = pending;
		// Settled handlers (including those starting compaction) finish before recall takes the leaf.
		queueMicrotask(() => {
			if (pending !== request || !adapter.isIdle()) return;
			pending = undefined;
			if (!edit && editorReady(request.editor)) {
				recallPrevious(request.editor, request.id);
			}
		});
	});

	const unlisten = ui.onTerminalInput((data) => {
		const { editor, keybindings } = adapter;
		if (isKeyRelease(data)) return;
		pending = undefined;
		if (!adapter.hasFocus(editor)) return;
		if (edit && edit.editor !== editor) finish();
		if (edit && matchesKey(data, "escape")) {
			finish();
			ui.setEditorText("");
			return CONSUME;
		}
		const recall = keybindings.matches(data, DEQUEUE);
		if (recall && adapter.hasQueuedMessages()) {
			finish();
			return; // Let the native editor handle dequeue.
		}
		if (edit && (recall || keybindings.matches(data, "app.message.followUp") ||
			(edit.sending && keybindings.matches(data, "tui.input.submit")))) return CONSUME;
		if (!recall || !editorReady(editor) || !editor.onSubmit) return;
		if (adapter.isIdle()) return recallPrevious(editor);
		// Remember the recall through retry/abort finalization or compaction, not ordinary streaming.
		if (unsubscribe && adapter.canDeferRecall(() => failed(lastReply(manager.getBranch())))) {
			const previous = latestUser();
			if (previous) {
				pending = { editor, id: previous.id };
				return CONSUME;
			}
		}
	});
	return () => { pending = undefined; unsubscribe?.(); unlisten(); finish(); };
}

export default function messageUndo(pi: ExtensionAPI) {
	let cleanup: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		cleanup?.();
		cleanup = undefined;
		if (ctx.mode !== "tui") return;
		const adapter = PiAdapter.connect(ctx);
		if (adapter) cleanup = bind(adapter, ctx);
		else ctx.ui.notify("Message Undo disabled: required Pi editor or session hooks are unavailable", "warning");
	});
	pi.on("session_shutdown", () => { cleanup?.(); cleanup = undefined; });
}
