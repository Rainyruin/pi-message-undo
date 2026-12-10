import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
	InteractiveMode, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { contentText, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

const root = mkdtempSync(join(tmpdir(), "pi-message-undo-"));
const extensionPath = fileURLToPath(new URL("../message-undo.ts", import.meta.url));
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_OFFLINE = "1";
writeFileSync(join(root, "keybindings.json"), JSON.stringify({ "app.message.dequeue": "alt+q" }));
after(() => rmSync(root, { recursive: true, force: true }));

const ESC = "\x1b";
const ALT_Q = "\x1bq";
const noop = () => {};

async function openPi(t, holdSettle = false) {
	const cwd = mkdtempSync(join(root, "workspace-"));
	const settling = Promise.withResolvers();
	const resumeSettle = Promise.withResolvers();
	const faux = fauxProvider({ tokensPerSecond: 500 });
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ quietStartup: true, cacheWarming: { mode: "off" } });
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const runtime = await createAgentSessionRuntime(async ({ sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd, agentDir: root, settingsManager, modelRuntime,
			resourceLoaderOptions: {
				additionalExtensionPaths: [extensionPath],
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				extensionFactories: [pi => pi.on("agent_settled", (event) => {
					if (!holdSettle || !event.aborted) return;
					settling.resolve();
					return resumeSettle.promise;
				})],
			},
		});
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel(), noTools: "all" });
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
	const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular" });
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
	pi.mode.editor.setText(text);
	pi.press("\r");
	return Promise.all([settled, running]).then(([event]) => event);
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
