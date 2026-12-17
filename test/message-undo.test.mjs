import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
	InteractiveMode, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { contentText, fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";

const root = mkdtempSync(join(tmpdir(), "pi-message-undo-"));
const extensionPath = fileURLToPath(new URL("../message-undo.ts", import.meta.url));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_OFFLINE = "1";
writeFileSync(join(root, "keybindings.json"), JSON.stringify({ "app.message.dequeue": "alt+q" }));
after(() => rmSync(root, { recursive: true, force: true }));

const ESC = "\x1b";
const ALT_Q = "\x1bq";
const noop = () => {};

async function openPi(t, holdSettle = false, { settings, models, extraPaths = [], extensions = [] } = {}) {
	const cwd = mkdtempSync(join(root, "workspace-"));
	const settling = Promise.withResolvers();
	const resumeSettle = Promise.withResolvers();
	const faux = fauxProvider({ tokensPerSecond: 500, models });
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({
		quietStartup: true, cacheWarming: { mode: "off" }, retry: { maxRetries: 1, baseDelayMs: 1 }, ...settings,
	});
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const runtime = await createAgentSessionRuntime(async ({ sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd, agentDir: root, settingsManager, modelRuntime,
			resourceLoaderOptions: {
				additionalExtensionPaths: [extensionPath, ...extraPaths],
				systemPrompt: "Offline integration test.",
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				extensionFactories: [pi => pi.on("agent_settled", (event) => {
					if (!holdSettle || !event.aborted) return;
					settling.resolve();
					return resumeSettle.promise;
				}), ...extensions],
			},
		});
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel(), noTools: "builtin" });
		assert.deepEqual(created.extensionsResult.errors, []);
		return { ...created, services, diagnostics: services.diagnostics };
	}, { cwd, agentDir: root, sessionManager: manager });

	// The real Pi TUI gets decoded key events, but has no physical terminal or network model.
	let press;
	const terminal = {
		start(input) { press = input; }, stop: noop, write: noop, drainInput: async () => {},
		columns: 100, rows: 30, kittyProtocolActive: false, moveBy: noop, hideCursor: noop, showCursor: noop,
		clearLine: noop, clearFromCursor: noop, clearScreen: noop, setTitle: noop, setProgress: noop, setProgramStatus: noop,
	};
	const mode = new InteractiveMode(runtime, { terminal, tuiMode: settings?.tuiMode ?? "regular" });
	t.after(async () => {
		resumeSettle.resolve();
		await runtime.dispose();
		mode.stop();
	});
	await mode.init();
	return {
		mode, faux, manager, session: runtime.session, press,
		settling: settling.promise, resume: resumeSettle.resolve,
	};
}

function nextEvent(session, predicate) {
	return new Promise(resolve => {
		const unsubscribe = session.subscribe(event => {
			if (!predicate(event)) return;
			// Do not splice the native listener array while the session is iterating it.
			queueMicrotask(unsubscribe);
			resolve(event);
		});
	});
}

function submit(pi, text, replacement = false) {
	const settled = nextEvent(pi.session, event => event.type === "agent_settled");
	// One iteration of the native input loop (replacements run directly from the editor hook).
	const running = replacement ? undefined : pi.mode.getUserInput().then(input => pi.session.prompt(input));
	if (text !== undefined) pi.mode.editor.setText(text);
	pi.press("\r");
	return Promise.all([settled, running]).then(async ([event]) => {
		// The replacement hook cleans up after Pi returns from its settled notification.
		if (replacement) await setImmediate();
		return event;
	});
}

function nextError(mode) {
	const notify = mode.showExtensionNotify;
	return new Promise(resolve => {
		mode.showExtensionNotify = function (message, type) {
			if (type === "error") {
				mode.showExtensionNotify = notify;
				resolve(message);
			}
			return notify.call(this, message, type);
		};
	});
}

function userMessages(manager) {
	return manager.getEntries().filter(entry => entry.type === "message" && entry.message.role === "user")
		.map(entry => contentText(entry.message.content, ""));
}

for (const timing of ["immediately", "after the abort notice", "after settling"]) {
	test(`Esc during a normal reply, then Alt+Q ${timing}`, { timeout: 15_000 }, async t => {
		const pi = await openPi(t, timing === "after the abort notice");
		pi.faux.setResponses([
			fauxAssistantMessage("First answer"),
			fauxAssistantMessage("An interrupted reply. ".repeat(150)),
			fauxAssistantMessage("Answer to the corrected message"),
		]);
		assert.equal((await submit(pi, "earlier message")).aborted, false);
		const streaming = nextEvent(pi.session, event => event.type === "message_update");
		const aborted = submit(pi, "the message to edit");
		await streaming;
		pi.press(ESC);
		if (timing === "after the abort notice") {
			await pi.settling;
			assert.match(pi.mode.chatContainer.render(100).join("\n"), /Operation aborted/);
		} else if (timing === "after settling") {
			assert.equal((await aborted).aborted, true);
		}
		const file = pi.session.sessionFile;
		const originalFile = readFileSync(file, "utf8");
		pi.press(ALT_Q);
		if (timing !== "after settling") {
			assert.equal(pi.mode.editor.getText(), "");
			pi.resume();
			assert.equal((await aborted).aborted, true);
		}
		assert.equal(pi.mode.editor.getText(), "the message to edit");
		assert.deepEqual(userMessages(pi.manager), ["earlier message", "the message to edit"]);
		if (timing !== "immediately") assert.equal(readFileSync(file, "utf8"), originalFile);
		assert.equal((await submit(pi, "corrected message", true)).aborted, false);
		assert.equal(pi.session.sessionFile, file);
		assert.equal(pi.mode.editor.getText(), "");
		const reopened = SessionManager.open(file);
		assert.equal(reopened.getSessionId(), pi.manager.getSessionId());
		assert.deepEqual(userMessages(reopened), ["earlier message", "corrected message"]);
		assert.ok(!reopened.getEntries().some(entry => entry.type === "message" && entry.message.stopReason === "aborted"));
	});
}

test("Esc preserves natively restored queued drafts", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	pi.faux.setResponses([fauxAssistantMessage("An interrupted reply. ".repeat(150))]);
	const streaming = nextEvent(pi.session, event => event.type === "message_update");
	const aborted = submit(pi, "working message");
	await streaming;
	await pi.session.followUp("queued draft");
	pi.press(ESC);
	pi.press(ALT_Q);
	assert.equal((await aborted).aborted, true);
	assert.equal(pi.mode.editor.getText(), "queued draft");
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), "queued draft");
	assert.deepEqual(userMessages(pi.manager), ["working message"]);
});

const disconnect = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "fetch failed: ECONNRESET" });
const failedEntries = manager => manager.getEntries().filter(entry =>
	entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error");
const workTool = executed => api => api.registerTool({
	name: "record_work", label: "Record work", description: "Offline test tool",
	parameters: { type: "object", properties: {} },
	execute: async () => {
		executed();
		return { content: [{ type: "text", text: "work completed" }] };
	},
});
const callWork = (id = "work-1") => fauxAssistantMessage(fauxToolCall("record_work", {}, { id }), { stopReason: "toolUse" });
const contextUsers = messages => messages.filter(m => m.role === "user").map(m => contentText(m.content, ""));

test("startup failure before the replacement is recorded preserves the original", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	pi.faux.setResponses([fauxAssistantMessage("First answer")]);
	await submit(pi, "original message");
	const file = pi.session.sessionFile;
	const before = readFileSync(file, "utf8");
	const failure = nextError(pi.mode);
	pi.session._prepareRun = async () => { throw new Error("startup failure"); };
	pi.press(ALT_Q);
	pi.mode.editor.setText("replacement draft");
	pi.press("\r");
	assert.match(await failure, /startup failure/);
	assert.equal(readFileSync(file, "utf8"), before);
	assert.deepEqual(userMessages(pi.manager), ["original message"]);
	assert.equal(pi.mode.editor.getText(), "replacement draft");
});

test("a failed user entry write leaves the original as the active branch on disk", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	pi.faux.setResponses([fauxAssistantMessage("First answer")]);
	await submit(pi, "original message");
	const file = pi.session.sessionFile;
	const leaf = pi.manager.getLeafId();
	const append = pi.manager.appendMessage.bind(pi.manager);
	pi.manager.appendMessage = message => {
		if (message.role === "user") throw new Error("injected user entry write failure");
		return append(message);
	};
	pi.press(ALT_Q);
	await submit(pi, "replacement draft", true);
	assert.equal(pi.mode.editor.getText(), "replacement draft");
	assert.equal(pi.manager.getLeafId(), leaf);
	assert.equal(SessionManager.open(file).getLeafId(), leaf);
});

test("a normally completed turn is still replaced in the same session", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	pi.faux.setResponses([fauxAssistantMessage("Old answer"), fauxAssistantMessage("New answer")]);
	await submit(pi, "old question");
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), "old question");
	await submit(pi, "new question", true);
	assert.deepEqual(userMessages(SessionManager.open(pi.session.sessionFile)), ["new question"]);
});

test("a disconnect on the first request still replaces the failed turn", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	pi.faux.setResponses([disconnect(), disconnect(), fauxAssistantMessage("Recovered")]);
	const retried = nextEvent(pi.session, event => event.type === "auto_retry_end" && !event.success);
	await submit(pi, "first request");
	await retried;
	assert.equal(failedEntries(pi.manager).length, 2);
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), "first request");
	await submit(pi, "revised request", true);
	const reopened = SessionManager.open(pi.session.sessionFile);
	assert.deepEqual(userMessages(reopened), ["revised request"]);
	assert.equal(failedEntries(reopened).length, 0);
});

test("a disconnect after a completed tool resumes with the original user and tool result", { timeout: 15_000 }, async t => {
	let executions = 0;
	const pi = await openPi(t, false, { extensions: [workTool(() => executions++)] });
	let resumedContext;
	pi.faux.setResponses([
		callWork(), disconnect(), disconnect(), context => {
			resumedContext = context.messages;
			return fauxAssistantMessage("Continued after the tool");
		},
	]);
	const retried = nextEvent(pi.session, event => event.type === "auto_retry_end" && !event.success);
	const finished = submit(pi, "the original task");
	await retried;
	pi.press(ALT_Q);
	await finished;
	const result = SessionManager.open(pi.session.sessionFile).getEntries()
		.find(entry => entry.type === "message" && entry.message.role === "toolResult");
	assert.ok(result);
	assert.equal(executions, 1);
	assert.equal(failedEntries(pi.manager).length, 2);
	assert.equal(pi.mode.editor.getText(), "the original task");
	await submit(pi, "the original task", true);
	assert.equal(executions, 1);
	assert.deepEqual(contextUsers(resumedContext), ["the original task"]);
	assert.ok(resumedContext.some(message => message.role === "toolResult" && message.toolCallId === "work-1"));
	const reopened = SessionManager.open(pi.session.sessionFile);
	assert.deepEqual(userMessages(reopened), ["the original task"]);
	assert.deepEqual(reopened.getEntry(result.id), result);
	assert.equal(failedEntries(reopened).length, 0);
});

for (const [timing, blank] of [["during finalization", "\n"], ["after settling", " "]]) {
	test(`thinking disconnect and three failed retries: one Alt+Q ${timing} ignores whitespace`, { timeout: 15_000 }, async t => {
		let executions = 0, resumed;
		const pi = await openPi(t, false, {
			settings: { tuiMode: "fullscreen", retry: { maxRetries: 3, baseDelayMs: 1 } },
			extensions: [workTool(() => executions++)],
		});
		pi.faux.setResponses([
			callWork(),
			fauxAssistantMessage(fauxThinking("In progress"), {
				stopReason: "error", errorMessage: "terminated: other side closed (UND_ERR_SOCKET)",
			}),
			disconnect(), disconnect(), disconnect(),
			({ messages }) => { resumed = messages; return fauxAssistantMessage("Done"); },
		]);
		const thinking = nextEvent(pi.session, e => e.type === "message_update" && e.assistantMessageEvent.type === "thinking_start");
		const failed = nextEvent(pi.session, e => e.type === "auto_retry_end" && !e.success);
		const task = "开发任务\n  保留已完成的工作";
		const run = submit(pi, task);
		await thinking;
		pi.press(blank);
		assert.equal(pi.mode.editor.getText(), blank);
		assert.equal((await failed).attempt, 3);
		if (timing === "after settling") await run;
		pi.press(ALT_Q);
		await run;
		assert.doesNotMatch(pi.mode.chatContainer.render(160).join("\n"), /No queued messages to restore/);
		assert.equal(pi.mode.editor.getText(), task);
		await submit(pi, undefined, true);
		assert.deepEqual(contextUsers(resumed), [task]);
		assert.ok(resumed.some(m => m.role === "toolResult" && m.toolCallId === "work-1"));
		assert.equal(executions, 1);
		assert.equal(failedEntries(SessionManager.open(pi.session.sessionFile)).length, 0);
	});
}

test("a second disconnect recalls the edited instruction and can resume with the original text again", { timeout: 15_000 }, async t => {
	let executions = 0;
	const pi = await openPi(t, false, { extensions: [workTool(() => executions++)] });
	const requests = [];
	const capture = response => ({ messages }) => {
		requests.push(messages);
		return response;
	};
	pi.faux.setResponses([callWork(), disconnect(), disconnect(), capture(disconnect()), disconnect(),
		capture(disconnect()), disconnect(), capture(fauxAssistantMessage("Done"))]);
	const original = "task A", revised = "task B\n  keep indentation";
	await submit(pi, original);
	const user = pi.manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
	pi.press(ALT_Q);
	await submit(pi, revised, true);
	const file = pi.session.sessionFile;
	const before = readFileSync(file);
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), revised);
	pi.press(ESC);
	assert.deepEqual(readFileSync(file), before);
	pi.press(ALT_Q);
	await submit(pi, undefined, true);
	assert.equal(pi.manager.getBranch().filter(e => e.type === "context_edit" && e.targetId === user.id).length, 1);
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), revised);
	await submit(pi, original, true);
	assert.deepEqual(requests.map(contextUsers), [[revised], [revised], [original]]);
	assert.ok(requests.every(messages => messages.some(m => m.role === "toolResult" && m.toolCallId === "work-1")));
	assert.equal(executions, 1);
	const reopened = SessionManager.open(file);
	assert.deepEqual(reopened.getEntry(user.id), user);
	assert.deepEqual(userMessages(reopened), [original]);
	assert.equal(failedEntries(reopened).length, 0);
});

for (const failureAt of ["context edit write", "continue", "continue after selection"]) {
	test(`resume startup failure at ${failureAt} rolls back only preparation and Enter retries the draft`, { timeout: 15_000 }, async t => {
		let executions = 0, resumedContext;
		const pi = await openPi(t, false, { extensions: [workTool(() => executions++)] });
		pi.faux.setResponses([callWork(), disconnect(), disconnect(), ({ messages }) => {
			resumedContext = messages;
			return fauxAssistantMessage("Done");
		}]);
		await submit(pi, "task A");
		const file = pi.session.sessionFile, before = readFileSync(file, "utf8"), leaf = pi.manager.getLeafId();
		const append = pi.manager.appendContextEdit;
		let selection;
		const hook = failureAt === "context edit write"
			? t.mock.method(pi.manager, "appendContextEdit", function (id, replacement) {
				if (replacement !== null) throw new Error("injected context edit write failure");
				return append.call(this, id, replacement);
			})
			: t.mock.method(pi.session.agent, "continue", async () => {
				if (failureAt === "continue after selection") selection = pi.manager.appendThinkingLevelChange("low");
				throw new Error("injected continue failure");
			});
		const failure = nextError(pi.mode);
		pi.press(ALT_Q);
		pi.mode.editor.setText("task B");
		pi.press("\r");
		assert.match(await failure, /Not sent; original message kept: injected/);
		hook.mock.restore();
		assert.equal(pi.mode.editor.getText(), "task B");
		const reopened = SessionManager.open(file);
		assert.equal(pi.manager.getLeafId(), selection ?? leaf);
		assert.equal(reopened.getLeafId(), selection ?? leaf);
		if (selection) assert.equal(reopened.getEntry(selection).parentId, leaf);
		assert.equal(readFileSync(file, "utf8"), before + (selection ? `${JSON.stringify(reopened.getEntry(selection))}\n` : ""));
		await submit(pi, undefined, true);
		assert.deepEqual(contextUsers(resumedContext), ["task B"]);
		assert.ok(resumedContext.some(m => m.role === "toolResult" && m.toolCallId === "work-1"));
		assert.deepEqual(userMessages(SessionManager.open(file)), ["task A"]);
		assert.equal(executions, 1);
	});
}

test("an error after resumed tool work cannot roll back that work or its instruction", { timeout: 15_000 }, async t => {
	let executions = 0;
	const pi = await openPi(t, false, { extensions: [workTool(() => executions++)] });
	pi.faux.setResponses([callWork(), disconnect(), disconnect(), callWork("work-2"), fauxAssistantMessage("Both tools finished")]);
	await submit(pi, "task A");
	const run = pi.session.agent.continue;
	t.mock.method(pi.session.agent, "continue", async function () {
		await run.call(this);
		throw new Error("injected error after output");
	});
	const failure = nextError(pi.mode);
	pi.press(ALT_Q);
	await submit(pi, "task B", true);
	assert.match(await failure, /history kept.*error after output/);
	const reopened = SessionManager.open(pi.session.sessionFile);
	const { messages } = reopened.buildSessionContext();
	assert.deepEqual(contextUsers(messages), ["task B"]);
	assert.deepEqual(userMessages(reopened), ["task A"]);
	assert.deepEqual(messages.filter(m => m.role === "toolResult").map(m => m.toolCallId), ["work-1", "work-2"]);
	assert.equal(executions, 2);
});

test("failed resume rollback never overwrites an externally changed file or resends the draft", { timeout: 15_000 }, async t => {
	const pi = await openPi(t, false, { extensions: [workTool(noop)] });
	pi.faux.setResponses([callWork(), disconnect(), disconnect()]);
	await submit(pi, "task A");
	const file = pi.session.sessionFile;
	let changed;
	t.mock.method(pi.session.agent, "continue", async () => {
		changed = readFileSync(file, "utf8") + '{"external":true}\n';
		writeFileSync(file, changed);
		throw new Error("startup failed");
	});
	const failure = nextError(pi.mode);
	pi.press(ALT_Q);
	pi.mode.editor.setText("task B");
	pi.press("\r");
	assert.match(await failure, /Could not roll back resume:.*Session file differs/);
	assert.equal(pi.mode.editor.getText(), "task B");
	const retry = nextError(pi.mode);
	pi.press("\r");
	assert.match(await retry, /Session changed/);
	assert.equal(readFileSync(file, "utf8"), changed);
	assert.deepEqual(userMessages(pi.manager), ["task A"]);
});

test("recall follows branch-local edits, omissions and revised attachments", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	let sent;
	pi.faux.setResponses([fauxAssistantMessage("Old"), ({ messages }) => {
		sent = messages.findLast(m => m.role === "user").content;
		return fauxAssistantMessage("New");
	}]);
	await submit(pi, "original");
	const user = pi.manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
	const leaf = pi.manager.getLeafId();
	const hidden = pi.manager.appendContextEdit(user.id, null);
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), "");
	pi.manager.branch(leaf);
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), "original");
	pi.press(ESC);
	pi.manager.branch(hidden);
	const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC" };
	pi.manager.appendContextEdit(user.id, { content: [{ type: "text", text: "revised" }, image] });
	pi.press(ALT_Q);
	assert.equal(pi.mode.editor.getText(), "revised");
	await submit(pi, "replacement", true);
	assert.equal(contentText(sent, ""), "replacement");
	assert.deepEqual(sent.filter(part => part.type === "image"), [image]);
	assert.deepEqual(userMessages(SessionManager.open(pi.session.sessionFile)), ["replacement"]);
});

test("replacement refuses to delete another branch's ancestor", { timeout: 15_000 }, async t => {
	const pi = await openPi(t);
	pi.faux.setResponses([fauxAssistantMessage("Old")]);
	await submit(pi, "original");
	const leaf = pi.manager.getLeafId();
	const other = pi.manager.appendCustomEntry("other-branch", { keep: true });
	pi.manager.branch(leaf);
	const file = pi.session.sessionFile, before = readFileSync(file);
	const failure = nextError(pi.mode);
	pi.press(ALT_Q);
	pi.mode.editor.setText("replacement");
	pi.press("\r");
	assert.match(await failure, /Other history depends on this turn/);
	assert.deepEqual(readFileSync(file), before);
	assert.equal(pi.manager.getEntry(other).parentId, leaf);
	assert.equal(pi.mode.editor.getText(), "replacement");
});

for (const format of ["noncanonical", "changed", "malformed", "hard-linked"]) {
	test(`session cleanup with ${format} JSONL`, { timeout: 15_000 }, async t => {
		const pi = await openPi(t);
		pi.faux.setResponses([fauxAssistantMessage("Old"), fauxAssistantMessage("New")]);
		await submit(pi, "old question");
		const file = pi.session.sessionFile;
		const original = readFileSync(file, "utf8");
		const end = original.indexOf("\n"), header = original.slice(0, end);
		const firstLine = format === "noncanonical" ? `  ${header}\r` : format === "malformed" ? "{" :
			format === "changed" ? JSON.stringify({ ...JSON.parse(header), external: true }) : header;
		const before = firstLine + original.slice(end);
		if (format === "hard-linked") linkSync(file, `${file}.link`);
		else writeFileSync(file, before);
		const failure = format === "noncanonical" ? undefined : nextError(pi.mode);
		pi.press(ALT_Q);
		await submit(pi, "replacement", true);
		if (failure) {
			assert.match(await failure, /Could not clean up old records/);
			assert.ok(readFileSync(file, "utf8").startsWith(before));
			assert.deepEqual(userMessages(pi.manager), ["old question", "replacement"]);
		} else {
			assert.ok(readFileSync(file, "utf8").startsWith(`${firstLine}\n`));
			assert.deepEqual(userMessages(SessionManager.open(file)), ["replacement"]);
		}
	});
}

test("Alt+Q during compaction after retry failure preserves the compaction and tool results", { timeout: 15_000 }, async t => {
	let executions = 0;
	const compacting = Promise.withResolvers();
	const release = Promise.withResolvers();
	t.after(release.resolve);
	const autoCompactPath = process.env.PI_TEST_AUTO_COMPACT;
	const pi = await openPi(t, false, {
		settings: { compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 600 } },
		models: [{ id: "small", contextWindow: 2400, maxTokens: 300 }],
		extraPaths: autoCompactPath ? [autoCompactPath] : [],
		extensions: [workTool(() => executions++), api => {
			api.on("session_before_compact", async event => {
				compacting.resolve(event);
				await release.promise;
				return { compaction: { summary: "Saved context", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
			});
			if (!autoCompactPath) api.on("agent_settled", (event, ctx) => {
				if (!event.aborted && ctx.isIdle() && ctx.getContextUsage().percent >= 60) {
					return new Promise(resolve => ctx.compact({ onComplete: resolve, onError: resolve }));
				}
			});
		}],
	});
	let resumedContext;
	pi.faux.setResponses([fauxAssistantMessage("Earlier answer"), callWork(), disconnect(), disconnect(), context => {
		resumedContext = context.messages;
		return fauxAssistantMessage("Continued after compaction");
	}]);
	await submit(pi, "Earlier context. ".repeat(120));
	const task = "Current task. ".repeat(340).trim();
	const settled = submit(pi, task);
	assert.equal((await compacting.promise).reason, "manual");
	pi.press(ALT_Q);
	release.resolve();
	await settled;
	const compaction = pi.manager.getBranch().find(entry => entry.type === "compaction");
	assert.ok(compaction);
	assert.equal(pi.mode.editor.getText(), task);
	await submit(pi, task, true);
	assert.equal(executions, 1);
	assert.ok(resumedContext.some(message => message.role === "toolResult" && message.toolCallId === "work-1"));
	const reopened = SessionManager.open(pi.session.sessionFile);
	assert.equal(userMessages(reopened).filter(text => text === task).length, 1);
	assert.equal(reopened.getEntry(compaction.id)?.type, "compaction");
	assert.equal(failedEntries(reopened).length, 0);
});
