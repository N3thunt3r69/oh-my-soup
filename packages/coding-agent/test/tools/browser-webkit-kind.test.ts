import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-soup/pi-coding-agent/config/settings";
import { resolveBrowserKind, resolveWebKitKind, type WebKitKind } from "@oh-my-soup/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-soup/pi-coding-agent/tools/index";

const HOST_NAME = process.platform === "win32" ? "ABHost.exe" : "ABHost";

let root: string;
/** An engine directory holding an executable host. */
let engineDir: string;
let executable: string;
/** An engine directory without one. */
let emptyDir: string;

beforeAll(async () => {
	// Real path: the kind names the host by its real path (macOS's tmpdir is a link).
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "webkit-kind-")));
	engineDir = path.join(root, "engine");
	emptyDir = path.join(root, "empty");
	executable = path.join(engineDir, HOST_NAME);
	await fs.mkdir(emptyDir);
	await Bun.write(executable, "#!/bin/sh\n");
	await fs.chmod(executable, 0o755);
});

afterAll(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

function session(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "browser.relay": false, ...settings }),
	};
}

describe("resolveBrowserKind with oms's WebKit host", () => {
	it("uses the configured host only when WebKit is selected, with the environment path taking precedence", () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		const webkit: WebKitKind = { kind: "webkit", path: executable };
		const enabled = session({ "browser.webkit": true, "browser.webkitPath": executable });
		expect(resolveBrowserKind({ action: "open" }, session(), env).kind).toBe("camoufox");
		expect(resolveBrowserKind({ action: "open" }, enabled, {})).toEqual(webkit);
		expect(resolveBrowserKind({ action: "open", app: "camoufox" }, enabled, env).kind).toBe("camoufox");
		// The environment path hides the configured host even when it holds no executable.
		expect(resolveBrowserKind({ action: "open" }, enabled, { PI_BROWSER_WEBKIT_PATH: emptyDir }).kind).toBe(
			"camoufox",
		);
	});

	it("opens Camoufox when an opted-in host executable cannot resolve", async () => {
		const enabled = session({ "browser.webkit": true });
		expect(resolveBrowserKind({ action: "open" }, enabled, { PI_BROWSER_WEBKIT_PATH: emptyDir }).kind).toBe(
			"camoufox",
		);
		// Windows does not distinguish executable permission bits.
		if (process.platform !== "win32") {
			const plainFile = path.join(root, "not-executable");
			await Bun.write(plainFile, "");
			await fs.chmod(plainFile, 0o644);
			expect(resolveBrowserKind({ action: "open" }, enabled, { PI_BROWSER_WEBKIT_PATH: plainFile }).kind).toBe(
				"camoufox",
			);
		}
	});

	it("follows the browser.webkit setting, with PI_BROWSER_WEBKIT overriding it either way", () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		expect(resolveBrowserKind({ action: "open" }, session({ "browser.webkit": false }), env).kind).toBe("camoufox");
		expect(
			resolveBrowserKind({ action: "open" }, session({ "browser.webkit": true }), { ...env, PI_BROWSER_WEBKIT: "0" })
				.kind,
		).toBe("camoufox");
		expect(
			resolveBrowserKind({ action: "open" }, session({ "browser.webkit": false }), {
				...env,
				PI_BROWSER_WEBKIT: "1",
			}).kind,
		).toBe("webkit");
	});

	it("runs the host a link leads to by its real path, with the viewer that ships beside it", async () => {
		const shown = path.join(root, "engine-with-viewer");
		const host = path.join(shown, HOST_NAME);
		const viewer = path.join(shown, "ABView");
		for (const file of [host, viewer]) {
			await Bun.write(file, "#!/bin/sh\n");
			await fs.chmod(file, 0o755);
		}
		// Tern links the engine directory to a version; run the resolved host and its own helpers.
		const link = path.join(root, "engine-link");
		await fs.symlink(shown, link, "junction");
		const env = { PI_BROWSER_WEBKIT: "1", PI_BROWSER_WEBKIT_PATH: link };
		const webkit: WebKitKind = { kind: "webkit", path: host, viewer };
		expect(resolveBrowserKind({ action: "open", headed: true }, session(), env)).toEqual(webkit);
		expect(resolveBrowserKind({ action: "open" }, session({ "browser.headless": false }), env)).toEqual(webkit);
		expect(resolveBrowserKind({ action: "open", headed: true, app: "webkit" }, session(), env)).toEqual(webkit);
	});

	it("leaves a visible window to Camoufox on an engine without a viewer", () => {
		const env = { PI_BROWSER_WEBKIT: "1", PI_BROWSER_WEBKIT_PATH: engineDir };
		expect(resolveBrowserKind({ action: "open", headed: true }, session(), env)).toMatchObject({
			kind: "camoufox",
			headless: false,
		});
		expect(resolveBrowserKind({ action: "open" }, session({ "browser.headless": false }), env)).toMatchObject({
			kind: "camoufox",
			headless: false,
		});
		// `headed: false` asks for a hidden browser whatever the setting says: WebKit can be that.
		expect(
			resolveBrowserKind({ action: "open", headed: false }, session({ "browser.headless": false }), env).kind,
		).toBe("webkit");
	});

	it('lets one open opt out with app: "chromium" and require the host with app: "webkit"', () => {
		const env = { PI_BROWSER_WEBKIT_PATH: engineDir };
		const pane = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
		expect(resolveBrowserKind({ action: "open", app: "chromium" }, session(), env).kind).toBe("headless");
		// Naming Chromium picks it outright, whatever Tern would have taken.
		expect(resolveBrowserKind({ action: "open", app: "chromium" }, session(), { ...env, ...pane }).kind).toBe(
			"headless",
		);

		// Required: it wins over the setting that turns the backend off, over Tern, cmux and a configured CDP URL.
		const required = { action: "open", app: "webkit" } as const;
		expect(resolveBrowserKind(required, session({ "browser.webkit": false }), env).kind).toBe("webkit");
		expect(resolveBrowserKind(required, session({ "browser.headless": false }), env).kind).toBe("webkit");
		expect(
			resolveBrowserKind(required, session({ "browser.cdpUrl": "http://127.0.0.1:9333" }), {
				...env,
				...pane,
				CMUX_SOCKET_PATH: "/tmp/cmux.sock",
			}).kind,
		).toBe("webkit");

		// A required, unavailable WebKit is an error, not a fallback.
		expect(() => resolveBrowserKind(required, session(), { PI_BROWSER_WEBKIT_PATH: emptyDir })).toThrow(
			/app: "webkit" requires oms's WebKit engine/,
		);
		expect(() => resolveBrowserKind(required, session(), { ...env, PI_BROWSER_WEBKIT: "0" })).toThrow(
			/app: "webkit" requires oms's WebKit engine/,
		);
		// Nothing an open asks for sends a required open elsewhere: a window it cannot show fails when it is shown.
		expect(resolveBrowserKind({ ...required, headed: true }, session(), env).kind).toBe("webkit");
	});

	it("looks for the platform's executable name in an engine directory and takes a file path as given", async () => {
		const windowsEngine = path.join(root, "windows-engine");
		const windowsHost = path.join(windowsEngine, "ABHost.exe");
		await Bun.write(windowsHost, "");
		await fs.chmod(windowsHost, 0o755);
		const inDirectory = { PI_BROWSER_WEBKIT_PATH: windowsEngine };
		expect(resolveWebKitKind(null, inDirectory, "win32")).toEqual({ kind: "webkit", path: windowsHost });
		// The same directory holds no host for another platform.
		expect(resolveWebKitKind(null, inDirectory, "linux")).toBeNull();
		// A file is the executable whatever it is called and whatever the platform.
		expect(resolveWebKitKind(null, { PI_BROWSER_WEBKIT_PATH: windowsHost }, "linux")).toEqual({
			kind: "webkit",
			path: windowsHost,
		});
		expect(resolveWebKitKind(null, { PI_BROWSER_WEBKIT_PATH: executable }, "win32")).toEqual({
			kind: "webkit",
			path: executable,
		});
	});

	it("stays behind explicit app options, the relay, a CDP URL, Tern and cmux", () => {
		const env = { PI_BROWSER_WEBKIT: "1", PI_BROWSER_WEBKIT_PATH: engineDir };
		const pane = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
		expect(resolveBrowserKind({ action: "open", app: "http://127.0.0.1:9222" }, session(), env).kind).toBe(
			"connected",
		);
		expect(resolveBrowserKind({ action: "open", app: "/usr/bin/chromium" }, session(), env).kind).toBe("spawned");
		expect(resolveBrowserKind({ action: "open" }, session({ "browser.relay": true }), env).kind).toBe("relay");
		expect(
			resolveBrowserKind({ action: "open" }, session({ "browser.cdpUrl": "http://127.0.0.1:9333" }), env).kind,
		).toBe("connected");
		expect(resolveBrowserKind({ action: "open" }, session(), { ...env, ...pane }).kind).toBe("tern");
		expect(
			resolveBrowserKind({ action: "open" }, session(), { ...env, CMUX_SOCKET_PATH: "/tmp/cmux.sock" }).kind,
		).toBe("cmux");
		// Opting out of Tern lands on the opted-in managed engine.
		expect(resolveBrowserKind({ action: "open", app: "own" }, session(), { ...env, ...pane }).kind).toBe("webkit");
	});
});
