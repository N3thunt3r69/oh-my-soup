import { describe, expect, it } from "bun:test";

import type { FetchImpl } from "@oh-my-soup/pi-ai/types";
import type { UsageFetchContext, UsageFetchParams } from "@oh-my-soup/pi-ai/usage";
import { zeroboundsUsageProvider } from "@oh-my-soup/pi-ai/usage/zerobounds";

function credential(): UsageFetchParams["credential"] {
	return { type: "api_key", apiKey: "zbt_test" };
}

type SeenRequest = { url?: string; authorization?: string | null };

function makeCtx(body: unknown, status = 200, seen?: SeenRequest): UsageFetchContext {
	const fetch: FetchImpl = async (input, init) => {
		if (seen) {
			seen.url = String(input);
			seen.authorization = new Headers(init?.headers).get("authorization");
		}
		return Response.json(body, { status });
	};
	return { fetch };
}

const payload = {
	object: "usage",
	account: {
		set_by: "site default",
		unlimited: false,
		session: {
			limit: 1_000,
			used: 250,
			remaining: 750,
			percent_used: 25,
			started_at: "2026-11-27T10:00:00Z",
			resets_at: "2026-11-27T15:00:00Z",
		},
		weekly: {
			limit: 10_000,
			used: 4_000,
			remaining: 6_000,
			percent_used: 40,
			started_at: "2026-11-23T00:00:00Z",
			resets_at: "2026-11-30T00:00:00Z",
		},
		reset_credits: 2,
	},
	api_key: {
		limit: 5_000,
		used: 100,
		remaining: 4_900,
		percent_used: 2,
		started_at: "2026-11-01T00:00:00Z",
		resets_at: "2026-12-01T00:00:00Z",
		period: "month",
	},
};

describe("Zerobounds usage provider", () => {
	it("maps account windows and the optional API-key cap", async () => {
		const seen: SeenRequest = {};
		const report = await zeroboundsUsageProvider.fetchUsage(
			{ provider: "zerobounds", credential: credential(), signal: undefined },
			makeCtx(payload, 200, seen),
		);

		expect(seen).toEqual({
			url: "https://chat.zerobounds.org/api/v1/usage",
			authorization: "Bearer zbt_test",
		});
		expect(report?.limits).toHaveLength(3);
		expect(report?.limits[0]).toMatchObject({
			id: "zerobounds:session",
			label: "5-hour limit",
			scope: { provider: "zerobounds", windowId: "5h", shared: true },
			window: {
				id: "5h",
				label: "5 hour",
				durationMs: 5 * 60 * 60 * 1_000,
				resetsAt: Date.parse("2026-11-27T15:00:00Z"),
			},
			amount: {
				used: 250,
				limit: 1_000,
				remaining: 750,
				usedFraction: 0.25,
				remainingFraction: 0.75,
				unit: "tokens",
			},
			status: "ok",
		});
		expect(report?.limits[1]).toMatchObject({
			id: "zerobounds:weekly",
			scope: { provider: "zerobounds", windowId: "7d", shared: true },
			window: { id: "7d", durationMs: 7 * 24 * 60 * 60 * 1_000 },
			amount: { usedFraction: 0.4, remainingFraction: 0.6, unit: "tokens" },
		});
		expect(report?.limits[2]).toMatchObject({
			id: "zerobounds:api-key:month",
			label: "API key cap (month)",
			scope: { provider: "zerobounds", windowId: "key-month" },
			window: {
				id: "key-month",
				durationMs: 30 * 24 * 60 * 60 * 1_000,
				resetsAt: Date.parse("2026-12-01T00:00:00Z"),
			},
			amount: { used: 100, limit: 5_000, remaining: 4_900, usedFraction: 0.02, unit: "tokens" },
		});
		expect(report?.metadata).toMatchObject({ setBy: "site default", unlimited: false, resetCredits: 2 });
	});

	it("does not turn an absent API-key cap into a zero limit", async () => {
		const report = await zeroboundsUsageProvider.fetchUsage(
			{ provider: "zerobounds", credential: credential(), signal: undefined },
			makeCtx({ ...payload, api_key: null }),
		);

		expect(report?.limits).toHaveLength(2);
		expect(report?.limits.some(limit => limit.id.startsWith("zerobounds:api-key:"))).toBe(false);
	});

	it("throws only when Zerobounds identifies an invalid or expired key", async () => {
		for (const code of ["invalid_api_key", "api_key_expired"]) {
			await expect(
				zeroboundsUsageProvider.fetchUsage(
					{ provider: "zerobounds", credential: credential(), signal: undefined },
					makeCtx({ error: { message: code, type: "authentication_error", code } }, 401),
				),
			).rejects.toMatchObject({ status: 401 });
		}

		const preserved = [
			[403, "email_unverified"],
			[403, "account_suspended"],
			[403, "ip_blocked"],
			[429, "rate_limit_exceeded"],
			[429, "too_many_running"],
			[429, "quota_exceeded"],
			[429, "key_quota_exceeded"],
			[401, "authentication_unavailable"],
		] as const;
		for (const [status, code] of preserved) {
			const report = await zeroboundsUsageProvider.fetchUsage(
				{ provider: "zerobounds", credential: credential(), signal: undefined },
				makeCtx({ error: { message: code, type: "authentication_error", code } }, status),
			);
			expect(report, code).toBeNull();
		}
	});

	it("ignores unsupported credentials and unusable success payloads", async () => {
		const oauth = await zeroboundsUsageProvider.fetchUsage(
			{ provider: "zerobounds", credential: { type: "oauth" }, signal: undefined },
			makeCtx(payload),
		);
		expect(oauth).toBeNull();

		const empty = await zeroboundsUsageProvider.fetchUsage(
			{ provider: "zerobounds", credential: credential(), signal: undefined },
			makeCtx({ object: "usage", account: {}, api_key: null }),
		);
		expect(empty).toBeNull();
	});
});
