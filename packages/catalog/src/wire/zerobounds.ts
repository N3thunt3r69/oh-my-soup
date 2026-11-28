export const ZEROBOUNDS_API_BASE_URL = "https://chat.zerobounds.org/api/v1";

/** Resolve a configured endpoint onto an OpenAI-compatible API surface. */
export function normalizeZeroboundsBaseUrl(baseUrl?: string): string {
	const trimmed = baseUrl?.trim().replace(/\/+$/, "");
	if (!trimmed) return ZEROBOUNDS_API_BASE_URL;
	if (trimmed.endsWith("/api/v1") || trimmed.endsWith("/v1")) return trimmed;
	return `${trimmed}/api/v1`;
}
