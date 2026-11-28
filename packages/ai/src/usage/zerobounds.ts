import { normalizeZeroboundsBaseUrl } from "@oh-my-soup/pi-catalog/wire/zerobounds";
import { ProviderHttpError } from "../error";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, DAY_MS, HOUR_MS, parseIsoTimestamp, usageStatus, WEEK_MS } from "./shared";

const ZEROBOUNDS_PROVIDER = "zerobounds";
const INVALID_KEY_CODES: Readonly<Record<string, true>> = {
	invalid_api_key: true,
	api_key_expired: true,
};

interface ZeroboundsLimit {
	limit?: unknown;
	used?: unknown;
	remaining?: unknown;
	percent_used?: unknown;
	started_at?: unknown;
	resets_at?: unknown;
	period?: unknown;
}

interface ZeroboundsUsagePayload {
	account?: {
		set_by?: unknown;
		unlimited?: unknown;
		session?: ZeroboundsLimit;
		weekly?: ZeroboundsLimit;
		reset_credits?: unknown;
	};
	api_key?: ZeroboundsLimit | null;
}

function toNonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function buildLimit(
	value: ZeroboundsLimit | undefined,
	options: { id: string; label: string; window: UsageWindow; shared?: boolean },
): UsageLimit | null {
	if (!value || !isRecord(value)) return null;
	const used = toNonNegativeNumber(value.used);
	const limit = toNonNegativeNumber(value.limit);
	const remaining = toNonNegativeNumber(value.remaining);
	const percentUsed = toNonNegativeNumber(value.percent_used);
	if (used === undefined && limit === undefined && remaining === undefined && percentUsed === undefined) return null;

	const amount = buildUsageAmount({
		used,
		limit,
		remaining,
		usedFraction: percentUsed === undefined ? undefined : percentUsed / 100,
		unit: "tokens",
	});
	return {
		id: options.id,
		label: options.label,
		scope: {
			provider: ZEROBOUNDS_PROVIDER,
			windowId: options.window.id,
			...(options.shared !== undefined ? { shared: options.shared } : {}),
		},
		window: options.window,
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

function accountWindow(value: ZeroboundsLimit | undefined, id: "5h" | "7d"): UsageWindow {
	const resetsAt = parseIsoTimestamp(value?.resets_at);
	return {
		id,
		label: id === "5h" ? "5 hour" : "7 day",
		durationMs: id === "5h" ? 5 * HOUR_MS : WEEK_MS,
		...(resetsAt !== undefined ? { resetsAt } : {}),
	};
}

function apiKeyWindow(value: ZeroboundsLimit): { period: string; window: UsageWindow } {
	const period =
		value.period === "day" || value.period === "week" || value.period === "month" ? value.period : "custom";
	const startedAt = parseIsoTimestamp(value.started_at);
	const resetsAt = parseIsoTimestamp(value.resets_at);
	const measuredDuration =
		startedAt !== undefined && resetsAt !== undefined && resetsAt > startedAt ? resetsAt - startedAt : undefined;
	const durationMs = measuredDuration ?? (period === "day" ? DAY_MS : period === "week" ? WEEK_MS : undefined);
	return {
		period,
		window: {
			id: `key-${period}`,
			label: `API key ${period}`,
			...(durationMs !== undefined ? { durationMs } : {}),
			...(resetsAt !== undefined ? { resetsAt } : {}),
		},
	};
}

async function fetchZeroboundsUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== ZEROBOUNDS_PROVIDER) return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const url = `${normalizeZeroboundsBaseUrl(params.baseUrl)}/usage`;
	let payload: ZeroboundsUsagePayload;
	try {
		const response = await ctx.fetch(url, {
			headers: { authorization: `Bearer ${credential.apiKey}`, accept: "application/json" },
			signal: params.signal,
		});
		if (!response.ok) {
			let code: string | undefined;
			try {
				const errorPayload = (await response.json()) as unknown;
				code =
					isRecord(errorPayload) && isRecord(errorPayload.error) && typeof errorPayload.error.code === "string"
						? errorPayload.error.code
						: undefined;
			} catch {
				code = undefined;
			}
			if (response.status === 401 && code !== undefined && INVALID_KEY_CODES[code] === true) {
				throw new ProviderHttpError(`Zerobounds usage endpoint rejected the API key (${code})`, response.status);
			}
			ctx.logger?.warn("Zerobounds usage fetch failed", { status: response.status, code });
			return null;
		}
		const json = (await response.json()) as unknown;
		if (!isRecord(json)) {
			ctx.logger?.warn("Zerobounds usage response was not a JSON object");
			return null;
		}
		payload = json as ZeroboundsUsagePayload;
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Zerobounds usage fetch error", { error: String(error) });
		return null;
	}

	const limits: UsageLimit[] = [];
	const session = buildLimit(payload.account?.session, {
		id: "zerobounds:session",
		label: "5-hour limit",
		window: accountWindow(payload.account?.session, "5h"),
		shared: true,
	});
	if (session) limits.push(session);
	const weekly = buildLimit(payload.account?.weekly, {
		id: "zerobounds:weekly",
		label: "Weekly limit",
		window: accountWindow(payload.account?.weekly, "7d"),
		shared: true,
	});
	if (weekly) limits.push(weekly);
	if (payload.api_key && isRecord(payload.api_key)) {
		const { period, window } = apiKeyWindow(payload.api_key);
		const apiKey = buildLimit(payload.api_key, {
			id: `zerobounds:api-key:${period}`,
			label: `API key cap (${period})`,
			window,
		});
		if (apiKey) limits.push(apiKey);
	}
	if (limits.length === 0) return null;

	return {
		provider: ZEROBOUNDS_PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			setBy: payload.account?.set_by,
			unlimited: payload.account?.unlimited,
			resetCredits: payload.account?.reset_credits,
			endpoint: url,
		},
		raw: payload,
	};
}

export const zeroboundsUsageProvider: UsageProvider = {
	id: ZEROBOUNDS_PROVIDER,
	fetchUsage: fetchZeroboundsUsage,
	supports: params => params.provider === ZEROBOUNDS_PROVIDER && params.credential.type === "api_key",
	validatesCredentials: true,
};
