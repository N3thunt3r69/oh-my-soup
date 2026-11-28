import { afterEach, describe, expect, test, vi } from "bun:test";
import { getEnvApiKey } from "@oh-my-soup/pi-ai/env-api-key";
import { getProviderDefinition } from "@oh-my-soup/pi-ai/registry";
import { getOAuthProviders } from "@oh-my-soup/pi-ai/registry/oauth";
import { buildModel } from "@oh-my-soup/pi-catalog/build";
import { isCatalogDescriptor, resolveModelCacheProviderId } from "@oh-my-soup/pi-catalog/provider-models";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-soup/pi-catalog/provider-models/descriptors";
import { zeroboundsModelManagerOptions } from "@oh-my-soup/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-soup/pi-catalog/types";
import { ZEROBOUNDS_API_BASE_URL, normalizeZeroboundsBaseUrl } from "@oh-my-soup/pi-catalog/wire/zerobounds";

const MODEL_ROWS = [
	{
		id: "canto-preview-r3",
		object: "model",
		default: true,
		usage_weight: 1,
		context_window: 262_144,
		max_output_tokens: 131_072,
	},
	{
		id: "canto-preview-20261127",
		object: "model",
		default: false,
		usage_weight: 2,
		context_window: 262_144,
		max_output_tokens: 131_072,
	},
] satisfies Record<string, unknown>[];

function modelsFetch(rows: readonly Record<string, unknown>[]) {
	const calls: string[] = [];
	const authorizations: (string | null)[] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push(String(input));
		authorizations.push(new Headers(init?.headers).get("authorization"));
		return Response.json({ object: "list", data: rows });
	};
	return { calls, authorizations, fetch };
}

async function discover(rows: readonly Record<string, unknown>[] = MODEL_ROWS, baseUrl?: string) {
	const probe = modelsFetch(rows);
	const options = zeroboundsModelManagerOptions({ apiKey: "zbt_test", fetch: probe.fetch, baseUrl });
	const specs = (await options.fetchDynamicModels?.()) ?? [];
	return {
		...probe,
		options,
		models: specs.map(spec => buildModel(spec as ModelSpec<"openai-completions">)),
	};
}

const originalApiKey = Bun.env.ZEROBOUNDS_API_KEY;

afterEach(() => {
	if (originalApiKey === undefined) delete Bun.env.ZEROBOUNDS_API_KEY;
	else Bun.env.ZEROBOUNDS_API_KEY = originalApiKey;
	vi.restoreAllMocks();
});

describe("Zerobounds provider support", () => {
	test("maps live limits and creates a rolling latest alias from one default row", async () => {
		const { calls, authorizations, models } = await discover();

		expect(calls).toEqual([`${ZEROBOUNDS_API_BASE_URL}/models`]);
		expect(authorizations).toEqual(["Bearer zbt_test"]);

		const concrete = models.find(model => model.id === "canto-preview-r3");
		expect(concrete).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 131_072,
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "high", "max"], defaultLevel: "low" },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(concrete?.compat).toMatchObject({
			reasoningDisableMode: "false-effort",
			reasoningContentField: "reasoning_content",
			maxTokensField: "max_tokens",
		});

		const latest = models.find(model => model.id === "latest");
		expect(latest).toMatchObject({
			name: "Latest · canto-preview-r3",
			contextWindow: concrete?.contextWindow,
			maxTokens: concrete?.maxTokens,
			reasoning: concrete?.reasoning,
			thinking: concrete?.thinking,
			cost: concrete?.cost,
		});
		expect(latest?.requestModelId).toBeUndefined();
	});

	test("does not treat usage_weight as token pricing", async () => {
		const { models } = await discover();
		expect(models.find(model => model.id === "canto-preview-20261127")?.cost).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
	});

	test("synthesizes latest only when the alias target is unambiguous", async () => {
		const withoutDefault = MODEL_ROWS.map(row => ({ ...row, default: false }));
		expect((await discover(withoutDefault)).models.some(model => model.id === "latest")).toBe(false);

		const multipleDefaults = MODEL_ROWS.map(row => ({ ...row, default: true }));
		expect((await discover(multipleDefaults)).models.some(model => model.id === "latest")).toBe(false);

		const realLatest = [
			...MODEL_ROWS,
			{
				id: "latest",
				object: "model",
				default: false,
				usage_weight: 1,
				context_window: 8_192,
				max_output_tokens: 4_096,
			},
		];
		const latest = (await discover(realLatest)).models.find(model => model.id === "latest");
		expect(latest).toMatchObject({ name: "latest", contextWindow: 8_192, maxTokens: 4_096 });
	});

	test("registers provider discovery, auth and endpoint-scoped caching", async () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === "zerobounds");
		expect(descriptor).toMatchObject({
			defaultModel: "latest",
			dynamicModelsAuthoritative: true,
			skipCrossProviderReferenceFills: true,
		});
		expect(isCatalogDescriptor(descriptor!)).toBe(false);
		expect(DEFAULT_MODEL_PER_PROVIDER.zerobounds).toBe("latest");

		Bun.env.ZEROBOUNDS_API_KEY = "zbt_env";
		expect(getEnvApiKey("zerobounds")).toBe("zbt_env");
		expect(getOAuthProviders().find(item => item.id === "zerobounds")?.name).toBe("Zerobounds");

		const login = getProviderDefinition("zerobounds")?.login;
		const probed: string[] = [];
		const onAuth = vi.fn();
		const key = await login?.({
			onAuth,
			onPrompt: async () => "  Bearer zbt_login  ",
			fetch: async (input, init) => {
				probed.push(`${new Headers(init?.headers).get("authorization")} ${String(input)}`);
				return Response.json({ object: "usage", account: {}, api_key: null });
			},
		});
		expect(key).toBe("zbt_login");
		expect(onAuth).toHaveBeenCalledWith({
			url: "https://chat.zerobounds.org/",
			instructions: "Create or copy an API key from Zerobounds",
		});
		expect(probed).toEqual(["Bearer zbt_login https://chat.zerobounds.org/api/v1/usage"]);

		expect(normalizeZeroboundsBaseUrl("   ")).toBe(ZEROBOUNDS_API_BASE_URL);
		expect(normalizeZeroboundsBaseUrl("https://gateway.example/")).toBe("https://gateway.example/api/v1");
		const canonical = resolveModelCacheProviderId("zerobounds", {});
		const proxy = resolveModelCacheProviderId("zerobounds", { baseUrl: "https://gateway.example" });
		expect(proxy).toBe(resolveModelCacheProviderId("zerobounds", { baseUrl: "https://gateway.example/api/v1/" }));
		expect(proxy).not.toBe(canonical);
		expect(zeroboundsModelManagerOptions({ baseUrl: "https://gateway.example" }).cacheProviderId).toBe(proxy);
	});
});
