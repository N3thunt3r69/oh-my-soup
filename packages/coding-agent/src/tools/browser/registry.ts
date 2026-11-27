import * as path from "node:path";
import { getLogsDir, isCompiledBinary, logger, untilAborted, workerHostEntry } from "@oh-my-soup/pi-utils";
import type { Subprocess } from "bun";
import type { Browser, CDPSession } from "puppeteer-core";
import { ToolAbortError } from "../tool-errors";
import { ToolError } from "@oh-my-soup/pi-tui/tools/tool-errors";
import { findFreeCdpPort, findReusableCdp, gracefulKillTreeOnce, resolveSpawnArgs, waitForCdp } from "./attach";
import type { CmuxKind } from "./cmux/rpc";
import { CmuxSocketClient } from "./cmux/socket-client";
import {
	BROWSER_PROTOCOL_TIMEOUT_MS,
	closeLaunchedBrowser,
	connectPuppeteer,
	DEFAULT_VIEWPORT,
	launchCamoufoxBrowser,
	launchHeadlessBrowser,
	loadPuppeteer,
	removeUserDataDir,
	type UserAgentOverride,
} from "./launch";
import { reapOrphanSharedTargets, type SharedTargetScope } from "./orphan-registry";
import { ensureRelayDaemon, isLoopbackRelayUrl, restartRelayDaemon } from "./relay/daemon";
import type { RelayKind } from "./relay/kind";
import { UPDATE_RELAY_EXTENSION, waitForRelayExtension } from "./relay/probe";
import { ensureSharedBrowser } from "./shared-daemon";
import type { TernKind } from "./tern/kind";
import { TernSocketClient } from "./tern/wire";
import { WebKitHost } from "./webkit/host";
import type { WebKitKind } from "./webkit/kind";

type CamoufoxKind = { kind: "camoufox"; headless: boolean; insecure?: boolean };

export type PuppeteerBrowserKind =
	| CamoufoxKind
	| {
			kind: "headless";
			headless: boolean;
			/** Process-local launch flag; shared browsers use the tab-scoped CDP override instead. */
			insecure?: boolean;
	  }
	| { kind: "spawned"; path: string; args?: string[] }
	| { kind: "connected"; cdpUrl: string }
	| RelayKind;

export type BrowserKind = PuppeteerBrowserKind | CmuxKind | TernKind | WebKitKind;

export type BrowserKindTag = BrowserKind["kind"];

interface BrowserHandleCommon {
	key: string;
	kind: BrowserKind;
	refCount: number;
}

/** Unlike a CDP browser, a Camoufox launch cannot be shared: only a new named tab consumes this request. */
interface CamoufoxLaunchRequest extends BrowserHandleCommon {
	kind: CamoufoxKind;
	launchPerTab: true;
}

export interface PuppeteerBrowserHandle extends BrowserHandleCommon {
	kind: PuppeteerBrowserKind;
	/** Live CDP connection, or the disconnected BiDi launcher retaining the tab's owned child process. */
	browser: Browser;
	/** Browser-level WebSocket endpoint tab workers attach through. */
	wsEndpoint: string;
	cdpUrl?: string;
	pid?: number;
	/** OMS-owned temp Chromium profile directory removed on dispose (process-local headless launches). */
	userDataDir?: string;
	/** Broker daemon backing this handle; dispose disconnects instead of closing, kill routes to the broker. */
	sharedDaemon?: { name: string; projectDir: string };
	subprocess?: Subprocess;
	stealth: { browserSession: CDPSession | null; override: UserAgentOverride | null };
}

export interface CmuxBrowserHandle extends BrowserHandleCommon {
	kind: CmuxKind;
	client: CmuxSocketClient;
	surface?: string;
}

/** A connection to the Tern daemon whose browser PiPs host this handle's tabs. */
export interface TernBrowserHandle extends BrowserHandleCommon {
	kind: TernKind;
	/** The daemon connection every tab of this handle drives its PiP through. */
	tern: TernSocketClient;
}

/** oms's own WebKit host process, whose headless web views (one block each) are this handle's tabs. */
export interface WebKitBrowserHandle extends BrowserHandleCommon {
	kind: WebKitKind;
	/** The host process oms started and stops with the handle. */
	webkit: WebKitHost;
}

export type BrowserHandle =
	| CamoufoxLaunchRequest
	| PuppeteerBrowserHandle
	| CmuxBrowserHandle
	| TernBrowserHandle
	| WebKitBrowserHandle;

/**
 * Durable-ownership scope for a browser handle, or undefined when the handle is
 * not the project-shared broker-owned Chromium (the only browser whose targets
 * outlive their creating process and thus need cross-process orphan reaping).
 */
export function sharedTargetScopeOf(handle: BrowserHandle): SharedTargetScope | undefined {
	if (!("browser" in handle)) return undefined;
	if (handle.kind.kind !== "headless" || !handle.sharedDaemon) return undefined;
	return { projectDir: handle.sharedDaemon.projectDir, daemonName: handle.sharedDaemon.name };
}

/** Controls bounded browser-handle teardown and identifies the owning resource in timeout diagnostics. */
export interface ReleaseBrowserOptions {
	kill: boolean;
	timeoutMs?: number;
	resource?: string;
}

const browsers = new Map<string, BrowserHandle>();
/**
 * In-flight opens by browser key, so concurrent acquisitions share one launch instead of storming Chromium.
 * `settled` resolves once the open settles or its caller aborts, whichever comes first.
 */
const pendingOpens = new Map<string, { settled: Promise<void> }>();

export function browserKey(kind: BrowserKind): string {
	switch (kind.kind) {
		case "camoufox":
			return `camoufox:${kind.headless ? "1" : "0"}:${kind.insecure ? "tls" : ""}`;
		case "headless":
			return `headless:${kind.headless ? "1" : "0"}:${kind.insecure ? "tls" : ""}`;
		case "spawned":
			return `spawned:${JSON.stringify([kind.path, kind.args ?? []])}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "relay":
			return `relay:${kind.cdpUrl}`;
		case "cmux":
			return `cmux:${kind.socketPath}`;
		case "tern":
			return `tern:${kind.socketPath}:${kind.pane}`;
		case "webkit":
			return `webkit:${kind.path}`;
	}
}

export interface AcquireBrowserOptions {
	cwd: string;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	signal?: AbortSignal;
	/** Start, or replace an outdated, loopback relay daemon when a relay is not serving. Default true. */
	startRelay?: boolean;
}

export async function acquireBrowser(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	if (kind.kind === "spawned") kind = { ...kind, args: resolveSpawnArgs(kind.path, kind.args, opts.cwd) };
	const key = browserKey(kind);
	for (;;) {
		const existing = browsers.get(key);
		if (existing) {
			if ("client" in existing || "launchPerTab" in existing) return existing;
			if (
				"tern" in existing
					? existing.tern.connected
					: "webkit" in existing
						? existing.webkit.client.connected
						: existing.browser.connected
			) {
				return existing;
			}
			browsers.delete(key);
			await disposeBrowserHandle(existing, { kill: false });
			continue;
		}
		// Short-circuit before launching: the tool wrapper's `untilAborted` only
		// rejects its outer promise on abort; without this check `openBrowserHandle`
		// would still fire and its result would land in `browsers` below.
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");

		// Single-flight per key: a concurrent caller already opening this browser
		// wins; everyone else waits and re-reads the registry. Without this, N
		// simultaneous opens each launch a Chromium and the last write wins,
		// leaking the rest as unreferenced process trees.
		const pending = pendingOpens.get(key);
		if (pending) {
			await untilAborted(opts.signal, () => pending.settled);
			continue;
		}
		const open = openBrowserHandle(kind, opts);
		const settled = Promise.withResolvers<void>();
		const entry = { settled: settled.promise };
		// An open whose caller aborted is disposed below, never published, so it
		// stops being this key's single flight the moment its caller gives up:
		// waiters start a fresh attempt instead of waiting out a launch or connect
		// that may never return. Only the registered entry is removed, so a late
		// settlement cannot drop a replacement already in flight. A spawned app
		// keeps its key until its abandoned open has been disposed: that kills
		// the app, which a fresh attempt could otherwise adopt as a reusable endpoint.
		const clearEntry = () => {
			opts.signal?.removeEventListener("abort", clearEntry);
			if (pendingOpens.get(key) === entry) pendingOpens.delete(key);
			settled.resolve();
		};
		if (kind.kind !== "spawned") opts.signal?.addEventListener("abort", clearEntry, { once: true });
		pendingOpens.set(key, entry);
		let handle: BrowserHandle;
		try {
			handle = await open;
		} catch (error) {
			clearEntry();
			throw error;
		}
		// The launch may resolve AFTER the caller has already aborted (the outer
		// `untilAborted` rejects immediately on abort but does not cancel the
		// inner promise, and `launchHeadlessBrowser` does not accept a signal).
		// Without this branch the completed handle sits in `browsers` at
		// refCount:0 forever — no tab ever takes a hold, `releaseBrowser` never
		// fires, and `releaseAllTabs` walks `tabs`, not `browsers`, so the
		// orphaned Chromium/app process / puppeteer handle survives to process
		// exit. (Issue #3963.)
		if (opts.signal?.aborted) {
			await disposeBrowserHandle(handle, { kill: kind.kind === "spawned" }).catch(err => {
				logger.debug("Failed to dispose orphan browser after abort", {
					error: err instanceof Error ? err.message : String(err),
				});
			});
			clearEntry();
			throw new ToolAbortError("Browser open aborted");
		}
		browsers.set(key, handle);
		clearEntry();
		return handle;
	}
}

export function normalizeConnectedCdpUrl(rawCdpUrl: string): string {
	const cdpUrl = rawCdpUrl.replace(/\/+$/, "");
	if (/^wss?:\/\//i.test(cdpUrl)) {
		throw new ToolError(
			"browser app CDP URL must be the HTTP CDP discovery endpoint (for example http://127.0.0.1:9222), not a ws:// browser websocket URL.",
		);
	}
	return cdpUrl;
}

/** Keep the OS process in the supervisor even if the worker dies before it reports ready. */
export async function launchCamoufoxTab(kind: CamoufoxKind, signal?: AbortSignal): Promise<PuppeteerBrowserHandle> {
	// Puppeteer observes its launch signal for the browser's entire lifetime. Only forward the
	// open's deadline until this handoff completes, never after the tab has been published.
	const startup = new AbortController();
	const onAbort = () => startup.abort(signal?.reason);
	signal?.addEventListener("abort", onAbort, { once: true });
	let browser: Browser | undefined;
	try {
		signal?.throwIfAborted();
		const puppeteer = await loadPuppeteer();
		browser = await launchCamoufoxBrowser(puppeteer, {
			headless: kind.headless,
			insecure: kind.insecure,
			signal: startup.signal,
		});
		const pid = browser.process()?.pid;
		if (pid === undefined) throw new ToolError("Camoufox launched without an owned child process");
		const wsEndpoint = browser.wsEndpoint();
		// Firefox allows one BiDi session. End the launcher's session (not the process) so
		// the tab worker can take its own session on /session and adopt the initial page.
		await browser.disconnect();
		signal?.throwIfAborted();
		return {
			key: `${browserKey(kind)}:${pid}`,
			kind,
			browser,
			wsEndpoint,
			pid,
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
	} catch (error) {
		startup.abort();
		if (browser) await stopCamoufoxProcess(browser);
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

async function stopCamoufoxProcess(browser: Browser): Promise<void> {
	const child = browser.process();
	if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null)
		await gracefulKillTreeOnce(child.pid);
}

async function openBrowserHandle(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	if (kind.kind === "camoufox") {
		return { key: browserKey(kind), kind, refCount: 0, launchPerTab: true };
	}
	if (kind.kind === "cmux") {
		const client = new CmuxSocketClient({ socketPath: kind.socketPath, password: kind.password });
		await client.connect();
		return {
			key: browserKey(kind),
			kind,
			client,
			surface: kind.surface,
			refCount: 0,
		};
	}
	if (kind.kind === "tern") {
		const tern = new TernSocketClient({ socketPath: kind.socketPath });
		await tern.connect();
		return { key: browserKey(kind), kind, tern, refCount: 0 };
	}
	if (kind.kind === "webkit") {
		return { key: browserKey(kind), kind, webkit: await WebKitHost.launch(kind.path, kind.viewer), refCount: 0 };
	}
	if (kind.kind === "headless") {
		// Every real oms process (session, subagent, worker — anything with a CLI
		// worker host) MUST go through the project-shared broker-owned Chromium:
		// per-process launches are what produced launch storms and orphaned
		// process trees. The process-local launch survives only for hosts that
		// cannot spawn the broker (bun test, SDK embedding without a CLI entry).
		if (isCompiledBinary() || workerHostEntry() !== null) {
			return await openSharedHeadlessHandle(kind, opts);
		}
		const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({
			headless: kind.headless,
			viewport: opts.viewport,
			insecure: kind.insecure,
		});
		return {
			key: browserKey(kind),
			kind,
			browser,
			wsEndpoint,
			userDataDir,
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
	}
	if (kind.kind === "connected") {
		const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
		await waitForCdp(cdpUrl, 5_000, opts.signal);
		const puppeteer = await loadPuppeteer();
		const browser = await connectPuppeteer(puppeteer, {
			browserURL: cdpUrl,
			defaultViewport: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		return {
			key: browserKey(kind),
			kind,
			browser,
			wsEndpoint: browser.wsEndpoint(),
			cdpUrl,
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
	}
	if (kind.kind === "relay") {
		const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
		// Loopback relays are owned by a machine-global broker and auto-started
		// on demand (the extension dials in on its own). Hosts without a CLI
		// worker entry (bun test, SDK embedding) never spawn brokers. Remote
		// relay URLs must already be serving.
		const autoStart =
			opts.startRelay !== false && isLoopbackRelayUrl(cdpUrl) && (isCompiledBinary() || workerHostEntry() !== null);
		if (autoStart) {
			await ensureRelayDaemon({ cdpUrl, signal: opts.signal });
		}
		// The relay answers /json/version with 503 until its extension dials in;
		// the wait fails fast when nothing serves the port or the server has
		// already outlived the window an installed extension needs to connect.
		let outcome = await waitForRelayExtension(cdpUrl, opts.signal);
		// A broker-owned relay outlives oms upgrades; replace an incompatible one
		// with this version's once, and a compatible older one only while no CDP
		// client uses it. A manually started relay is left to its owner.
		if (outcome === "outdated-relay" && autoStart && (await restartRelayDaemon({ cdpUrl, signal: opts.signal }))) {
			outcome = await waitForRelayExtension(cdpUrl, opts.signal);
		} else if (outcome === "idle-older-relay" && autoStart) {
			// Probe again even when it was kept: another oms may have replaced it since.
			await restartRelayDaemon({ cdpUrl, signal: opts.signal, idleOnly: true });
			outcome = await waitForRelayExtension(cdpUrl, opts.signal);
		}
		if (outcome === "unreachable") {
			throw new ToolError(
				`oms browser relay is not reachable at ${cdpUrl}. Start it with \`oms browser-relay\` (or check the endpoint), and make sure the OMS Browser Relay extension is loaded in Chrome.`,
			);
		}
		if (outcome === "no-extension") {
			throw new ToolError(
				`oms browser relay is serving at ${cdpUrl} but its extension never connected. Install it with \`oms browser-relay install\` and check the toolbar badge shows "on".`,
			);
		}
		if (outcome === "extension-gone") {
			throw new ToolError(
				`oms browser relay is serving at ${cdpUrl} but its extension disconnected and has not come back. Open Chrome with the OMS Browser Relay extension and check the toolbar badge shows "on".`,
			);
		}
		if (outcome === "outdated-relay") {
			throw new ToolError(
				`The browser relay at ${cdpUrl} is out of date. Restart the relay under this OMS version, then retry.`,
			);
		}
		if (outcome === "outdated-extension") {
			throw new ToolError(`The OMS Browser Relay extension is out of date. ${UPDATE_RELAY_EXTENSION}`);
		}
		const puppeteer = await loadPuppeteer();
		const browser = await connectPuppeteer(puppeteer, {
			browserURL: cdpUrl,
			defaultViewport: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		return {
			key: browserKey(kind),
			kind,
			browser,
			wsEndpoint: browser.wsEndpoint(),
			cdpUrl,
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
	}

	const exe = kind.path;
	if (!path.isAbsolute(exe)) {
		throw new ToolError(
			`app must be an absolute executable path (got ${JSON.stringify(exe)}). Pass the binary inside Foo.app/Contents/MacOS/, not the .app bundle.`,
		);
	}
	const appArgs = kind.args ?? [];
	const reused = await findReusableCdp(exe, { signal: opts.signal, appArgs });
	let cdpUrl: string;
	let pid: number;
	let subprocess: Subprocess | undefined;
	if (reused) {
		logger.debug("Reusing existing CDP endpoint for attach", { exe, pid: reused.pid, cdpUrl: reused.cdpUrl });
		cdpUrl = reused.cdpUrl;
		pid = reused.pid;
	} else {
		const port = await findFreeCdpPort();
		const launchArgs = [...appArgs, `--remote-debugging-port=${port}`];
		const child = Bun.spawn([exe, ...launchArgs], {
			cwd: opts.cwd,
			stdout: "ignore",
			stderr: "ignore",
			stdin: "ignore",
		});
		child.unref();
		subprocess = child;
		pid = child.pid;
		cdpUrl = `http://127.0.0.1:${port}`;
		try {
			await waitForCdp(cdpUrl, 30_000, opts.signal);
		} catch (err) {
			await gracefulKillTreeOnce(child.pid).catch(() => undefined);
			if (err instanceof ToolAbortError) throw err;
			if (err instanceof Error && err.name === "AbortError") throw err;
			throw new ToolError(`Failed to attach to ${path.basename(exe)} on ${cdpUrl}: ${(err as Error).message}`);
		}
	}

	const puppeteer = await loadPuppeteer();
	let browser: Browser;
	try {
		browser = await connectPuppeteer(puppeteer, {
			browserURL: cdpUrl,
			defaultViewport: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
	} catch (err) {
		if (subprocess) await gracefulKillTreeOnce(subprocess.pid);
		throw new ToolError(`Connected to ${cdpUrl} but puppeteer.connect failed: ${(err as Error).message}`);
	}
	return {
		key: browserKey(kind),
		kind,
		browser,
		wsEndpoint: browser.wsEndpoint(),
		cdpUrl,
		pid,
		subprocess,
		refCount: 0,
		stealth: { browserSession: null, override: null },
	};
}

export function holdBrowser(handle: BrowserHandle): void {
	handle.refCount++;
}

export async function releaseBrowser(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	handle.refCount = Math.max(0, handle.refCount - 1);
	if (handle.refCount === 0) {
		// Only evict if the registry still points at THIS handle. After a disconnect,
		// `acquireBrowser` may have already replaced the entry with a fresh live handle
		// under the same key; deleting blindly would orphan that new browser.
		if (browsers.get(handle.key) === handle) browsers.delete(handle.key);
		await disposeBrowserHandle(handle, opts);
	}
}

async function disposeBrowserHandle(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	// A launch request is only a choice of engine. The tab owns the materialized process.
	if ("launchPerTab" in handle) return;
	if ("client" in handle) {
		handle.client.close();
		return;
	}
	if ("tern" in handle) {
		handle.tern.close();
		return;
	}
	if ("webkit" in handle) {
		// The host is oms's own process whoever asked: it stops with its last tab, `kill` or not.
		await handle.webkit.close();
		return;
	}
	if (handle.kind.kind === "camoufox") {
		// The worker normally closes its BiDi browser. Its supervisor retains the real child
		// across disconnect, so init failure, timeout and forced worker termination are safe too.
		await stopCamoufoxProcess(handle.browser);
		return;
	}
	if (handle.kind.kind === "headless") {
		if (handle.sharedDaemon) {
			// The broker owns the Chromium; this process only drops its CDP
			// connection. `kill` is scoped to spawned-app browsers — stopping the
			// shared daemon here would tear down every other session's tabs. The
			// daemon dies with the last oms client in the project (broker idle
			// teardown), when its CDP endpoint stops answering after a failed tab
			// cleanup (`stopSharedBrowserIfUnreachable`), or via an explicit stop
			// (`write proc://<name>/kill`).
			if (handle.browser.connected) {
				try {
					handle.browser.disconnect();
				} catch (err) {
					logger.debug("Failed to disconnect from shared browser", { error: (err as Error).message });
				}
			}
			return;
		}
		if (handle.browser.connected) await closeLaunchedBrowser(handle.browser);
		// OMS owns the profile directory (puppeteer's temp cleanup is disabled by
		// our explicit --user-data-dir), so remove it now the process tree has
		// exited. Tolerant of the Windows lock-held window (issue #7058).
		if (handle.userDataDir) await removeUserDataDir(handle.userDataDir);
		return;
	}
	// Connected and relay browsers belong to the user: drop our CDP link, never kill.
	if (handle.kind.kind === "connected" || handle.kind.kind === "relay") {
		if (handle.browser.connected) {
			try {
				handle.browser.disconnect();
			} catch (err) {
				logger.debug("Failed to disconnect from remote browser", { error: (err as Error).message });
			}
		}
		return;
	}
	if (handle.browser.connected) {
		try {
			handle.browser.disconnect();
		} catch (err) {
			logger.debug("Failed to disconnect from spawned browser", { error: (err as Error).message });
		}
	}
	// A discovered CDP PID is borrowed, not ours to kill on close or abort.
	if (opts.kill && handle.subprocess && handle.subprocess.exitCode === null) {
		await gracefulKillTreeOnce(handle.subprocess.pid);
	}
}

/**
 * Attach to the project-shared broker-owned Chromium. Failures surface as
 * `ToolError` — a CLI-host process never silently falls back to a private
 * Chromium, so a broken broker cannot quietly recreate per-process launch
 * storms.
 */
async function openSharedHeadlessHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "headless" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const vp = opts.viewport ?? DEFAULT_VIEWPORT;
	try {
		const shared = await ensureSharedBrowser({
			projectDir: opts.cwd,
			headless: kind.headless,
			viewport: vp,
			signal: opts.signal,
		});
		if (!shared) {
			throw new ToolError(
				`Shared browser daemon unavailable (broker start or Chromium launch failed); check \`oms ps\` for oms.browser.* daemons and ${getLogsDir()} for details`,
			);
		}
		const puppeteer = await loadPuppeteer();
		const browser = await connectPuppeteer(puppeteer, {
			browserWSEndpoint: shared.wsEndpoint,
			defaultViewport: kind.headless
				? {
						width: vp.width,
						height: vp.height,
						deviceScaleFactor: vp.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
					}
				: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		// Attaching to the shared daemon is the natural point to sweep targets
		// left behind by oms processes that died without teardown — bounds
		// accumulation without a background timer. Best-effort and detached so a
		// slow reap never delays the open (issue #10022).
		void reapOrphanSharedTargets(browser, { projectDir: shared.projectDir, daemonName: shared.daemonName });
		return {
			key: browserKey(kind),
			kind,
			browser,
			wsEndpoint: shared.wsEndpoint,
			sharedDaemon: { name: shared.daemonName, projectDir: shared.projectDir },
			refCount: 0,
			stealth: { browserSession: null, override: null },
		};
	} catch (err) {
		if (err instanceof ToolAbortError || err instanceof ToolError) throw err;
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");
		throw new ToolError(`Shared browser attach failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** Test-only accessor for the module-global browsers map. */
export function getBrowsersMapForTest(): ReadonlyMap<string, BrowserHandle> {
	return browsers;
}
