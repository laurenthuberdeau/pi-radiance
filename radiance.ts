/**
 * radiance — simplified pi extension for a Radiance multi-model server.
 *
 * Read-only by design: only issues GET requests (/v1/models and /admin/fleet).
 * Polling /v1/models does not count as use and never wakes a cold model.
 *
 * Server connection (`baseUrl`, `api`, `apiKey`) is read from
 * `<pi-agent-dir>/models.json` under `providers[provider]`.
 *
 * Config (all optional, later sources win):
 *   <pi-agent-dir>/pi-radiance.json
 *   <project>/.pi/pi-radiance.json
 *
 * {
 *   "provider": "local",
 *   "pollMs": 20000,
 *   "activePollMs": 4000,
 *   "notifyOnCold": true,
 *   "notifyOnEviction": true,
 *   "notifyOnOtherLoad": true,
 *   "notifyOnCatalogChange": false,
 *   "notifyThinkingLevel": true,
 *   "preferWarmModel": true,
 *   "showFleet": true,
 *   "enabled": true
 * }
 */

import {
	CONFIG_DIR_NAME,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import type { Api, RefreshModelsContext } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONFIG_FILE = "pi-radiance.json";
const STATUS_KEY = "radiance";
const REQUEST_TIMEOUT_MS = 6_000;
const STARTUP_TIMEOUT_MS = 10_000;
const MIN_POLL_GAP_MS = 1_200;
const STARTUP_SNAPSHOT_FRESH_MS = 5_000;
const FALLBACK_CONTEXT = 128_000;
const FALLBACK_MAX_TOKENS = 16_384;

interface UserConfig {
	provider: string;
	pollMs: number;
	activePollMs: number;
	notifyOnCold: boolean;
	notifyOnEviction: boolean;
	notifyOnOtherLoad: boolean;
	notifyOnCatalogChange: boolean;
	notifyThinkingLevel: boolean;
	preferWarmModel: boolean;
	showFleet: boolean;
	enabled: boolean;
}

interface ModelsJsonProvider {
	baseUrl?: string;
	api?: Api;
	apiKey?: string;
	headers?: Record<string, string | null>;
}

interface RadianceConfig extends UserConfig {
	baseUrl: string;
	api: Api;
	apiKey: string;
	headers?: Record<string, string>;
}

const DEFAULTS: UserConfig = {
	provider: "local",
	pollMs: 20_000,
	activePollMs: 4_000,
	notifyOnCold: true,
	notifyOnEviction: true,
	notifyOnOtherLoad: true,
	notifyOnCatalogChange: false,
	notifyThinkingLevel: true,
	preferWarmModel: true,
	showFleet: true,
	enabled: true,
};

function toApiBase(url: string): string {
	const clean = url.trim().replace(/\/+$/, "");
	if (!clean) return "";
	return /\/v\d+$/.test(clean) ? clean : `${clean}/v1`;
}

function serverRoot(apiBase: string): string {
	return apiBase.replace(/\/+$/, "").replace(/\/v\d+$/, "");
}

function validInterval(value: unknown, fallback: number): number {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
	return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : fallback;
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
	try {
		if (!existsSync(path)) return undefined;
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function resolveEnvValue(raw: string | undefined): string {
	const value = raw?.trim() ?? "";
	if (!value || value.startsWith("!")) return "";
	if (value.includes("$")) {
		const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, b) => process.env[a ?? b] ?? "");
		return expanded.trim();
	}
	return value;
}

function mergeHeaders(
	...sources: Array<Record<string, string | null> | undefined>
): Record<string, string> | undefined {
	const byLower = new Map<string, [string, string]>();
	for (const src of sources) {
		for (const [name, raw] of Object.entries(src ?? {})) {
			const lower = name.toLowerCase();
			if (raw === null) {
				byLower.delete(lower);
			} else if (typeof raw === "string") {
				const resolved = resolveEnvValue(raw);
				if (resolved) byLower.set(lower, [name, resolved]);
			}
		}
	}
	return byLower.size > 0 ? Object.fromEntries(byLower.values()) : undefined;
}

async function loadConfig(cwd?: string, ctx?: ExtensionContext): Promise<RadianceConfig> {
	const agentDir = getAgentDir();
	const globalCfg = (await readJsonFile<Partial<UserConfig>>(join(agentDir, CONFIG_FILE))) ?? {};
	const projectCfg = cwd ? ((await readJsonFile<Partial<UserConfig>>(join(cwd, CONFIG_DIR_NAME, CONFIG_FILE))) ?? {}) : {};
	const merged: UserConfig = { ...DEFAULTS, ...globalCfg, ...projectCfg };
	const provider = merged.provider.trim() || DEFAULTS.provider;

	const modelsJson = await readJsonFile<{ providers?: Record<string, ModelsJsonProvider> }>(join(agentDir, "models.json"));
	const providerCfg = modelsJson?.providers?.[provider];

	let apiKey = resolveEnvValue(providerCfg?.apiKey);
	let headers = mergeHeaders(providerCfg?.headers);
	if (ctx) {
		try {
			const resolved = await ctx.modelRegistry.getProviderAuth(provider);
			if (resolved?.auth?.apiKey?.trim()) apiKey = resolved.auth.apiKey.trim();
			if (resolved?.auth?.headers) headers = mergeHeaders(headers, resolved.auth.headers);
		} catch {
			// Fall back to startup-resolved auth.
		}
	}

	return {
		...merged,
		provider,
		pollMs: validInterval(merged.pollMs, DEFAULTS.pollMs),
		activePollMs: validInterval(merged.activePollMs, DEFAULTS.activePollMs),
		baseUrl: toApiBase(providerCfg?.baseUrl ?? ""),
		api: providerCfg?.api ?? "openai-completions",
		apiKey,
		headers,
	};
}

function isConfigured(cfg: RadianceConfig): boolean {
	return cfg.enabled && Boolean(cfg.baseUrl);
}

function providerSignature(cfg: RadianceConfig): string {
	return JSON.stringify([cfg.enabled, cfg.provider, cfg.baseUrl, cfg.api]);
}

// ---------------------------------------------------------------------------
// Radiance API types
// ---------------------------------------------------------------------------

type ModelStatus = "cold" | "loading" | "resident" | "parked" | "closing" | "failed";

interface LoadProgress {
	phase?: string;
	read_bytes?: number;
	total_bytes?: number;
}

interface Capabilities {
	chat?: boolean | null;
	tools?: boolean | null;
	reasoning?: boolean | null;
	reasoning_efforts?: string[] | null;
	image?: boolean | null;
	embedding?: boolean | null;
	rerank?: boolean | null;
	image_generation?: boolean | null;
	classify?: boolean | null;
}

interface ModelCard {
	id: string;
	state?: ModelStatus;
	load_progress?: LoadProgress;
	max_model_len?: number;
	aliases?: string[] | null;
	virtual?: boolean | null;
	metadata?: Record<string, unknown> | null;
	capabilities?: Capabilities;
	tp?: number;
	pinned?: boolean;
	ttl_seconds?: number;
}

interface FleetCard {
	card?: number;
	name?: string;
	vram_bytes?: number;
	free_bytes?: number;
	power_w?: number;
	temp_c?: number;
}

interface Fleet {
	version?: string;
	uptime_s?: number;
	cards?: FleetCard[];
}

interface Snapshot {
	cards: ModelCard[];
	byId: Map<string, ModelCard>;
	fetchedAt: number;
}

// ---------------------------------------------------------------------------
// HTTP (GET only)
// ---------------------------------------------------------------------------

function authHeaders(apiKey: string, headers?: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = { Accept: "application/json", ...headers };
	const hasAuth = Object.keys(out).some((k) => k.toLowerCase() === "authorization");
	if (apiKey && !hasAuth) out.Authorization = `Bearer ${apiKey}`;
	return out;
}

async function getJson<T>(
	url: string,
	apiKey: string,
	headers: Record<string, string> | undefined,
	timeoutMs: number,
	externalSignal?: AbortSignal,
): Promise<{ ok: true; data: T } | { ok: false; status: number }> {
	try {
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout;
		const res = await fetch(url, { method: "GET", headers: authHeaders(apiKey, headers), signal });
		if (!res.ok) return { ok: false, status: res.status };
		return { ok: true, data: (await res.json()) as T };
	} catch {
		return { ok: false, status: 0 };
	}
}

async function fetchSnapshot(
	cfg: RadianceConfig,
	signal?: AbortSignal,
	timeoutMs = REQUEST_TIMEOUT_MS,
	apiKeyOverride?: string,
): Promise<{ ok: true; snapshot: Snapshot } | { ok: false; error: string }> {
	const res = await getJson<{ data?: unknown[] }>(
		`${cfg.baseUrl}/models`,
		apiKeyOverride ?? cfg.apiKey,
		cfg.headers,
		timeoutMs,
		signal,
	);
	if (!res.ok) return { ok: false, error: `models ${res.status || "unreachable"}` };
	const rawCards = res.data?.data;
	if (!Array.isArray(rawCards)) return { ok: false, error: "invalid /models response" };

	const cards = rawCards.filter(
		(c): c is ModelCard => Boolean(c && typeof c === "object" && typeof (c as ModelCard).id === "string" && (c as ModelCard).id.length > 0),
	);
	const byId = new Map<string, ModelCard>();
	for (const card of cards) {
		byId.set(card.id, card);
		for (const alias of card.aliases ?? []) {
			if (typeof alias === "string" && alias.length > 0) byId.set(alias, card);
		}
	}
	return { ok: true, snapshot: { cards, byId, fetchedAt: Date.now() } };
}

// ---------------------------------------------------------------------------
// Formatting & effort helpers
// ---------------------------------------------------------------------------

const STATUS_ORDER: ModelStatus[] = ["resident", "loading", "parked", "closing", "cold", "failed"];
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_ORDER = ["none", ...EFFORT_LEVELS];
const OFF_EFFORTS = new Set(["none", "minimal"]);
const EFFORT_ALIAS: Record<string, string> = {
	off: "none",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

function icon(state: ModelStatus | undefined): string {
	switch (state) {
		case "resident": return "●";
		case "loading": return "◐";
		case "parked": return "◑";
		case "closing": return "◌";
		case "failed": return "✕";
		default: return "○";
	}
}

function progressText(card: ModelCard | undefined): string {
	const p = card?.load_progress;
	if (!p) return "";
	const pct =
		typeof p.read_bytes === "number" && typeof p.total_bytes === "number" && p.total_bytes > 0
			? ` ${Math.floor((p.read_bytes / p.total_bytes) * 100)}%`
			: "";
	return `${p.phase ?? "loading"}${pct}`;
}

function fmtCtx(tokens: number | undefined): string {
	if (typeof tokens !== "number" || tokens <= 0) return "-";
	if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
	if (tokens >= 1024) return `${Math.round(tokens / 1024)}k`;
	return String(tokens);
}

function fmtBytes(bytes: number | undefined): string {
	return typeof bytes === "number" && bytes > 0 ? `${(bytes / 1024 ** 3).toFixed(1)}G` : "-";
}

function residentCards(snap: Snapshot): ModelCard[] {
	return snap.cards.filter((c) => c.state === "resident");
}

function shortList(cards: ModelCard[], limit = 3): string {
	if (cards.length === 0) return "none";
	const names = cards.slice(0, limit).map((c) => c.id);
	return names.join(", ") + (cards.length > limit ? ` +${cards.length - limit}` : "");
}

/** Pick the nearest accepted effort (preferring upward), never flipping thinking on/off. */
function nearestEffort(allowed: string[], want: string): string | undefined {
	if (allowed.includes(want)) return want;
	const wantOff = OFF_EFFORTS.has(want);
	const candidates = allowed.filter((w) => OFF_EFFORTS.has(w) === wantOff && EFFORT_ORDER.includes(w));
	if (candidates.length === 0) return undefined;
	const rank = (w: string) => EFFORT_ORDER.indexOf(w);
	const upward = candidates.filter((w) => rank(w) >= rank(want)).sort((a, b) => rank(a) - rank(b));
	return upward[0] ?? [...candidates].sort((a, b) => rank(b) - rank(a))[0];
}

function hasExplicitThinkingBudget(record: Record<string, unknown>): boolean {
	const fields = ["thinking_token_budget", "thinking_budget", "thinking_budget_tokens", "reasoning_budget", "reasoning_budget_tokens"];
	if (fields.some((field) => record[field] != null)) return true;

	const grouped = [
		["reasoning", "max_tokens"],
		["thinking", "budget_tokens"],
	] as const;
	return grouped.some(([outer, inner]) => {
		const value = record[outer];
		return (
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			(value as Record<string, unknown>)[inner] != null
		);
	});
}

// ---------------------------------------------------------------------------
// Model conversion (Radiance cards -> pi provider models)
// ---------------------------------------------------------------------------

function isChatCard(card: ModelCard): boolean {
	const caps = card.capabilities ?? {};
	if (card.virtual === true || caps.chat === false) return false;
	return caps.embedding !== true && caps.rerank !== true && caps.image_generation !== true && caps.classify !== true;
}

function thinkingFrom(card: ModelCard): Record<string, unknown> {
	const caps = card.capabilities ?? {};
	if (caps.reasoning === false) {
		return { reasoning: false, compat: { supportsReasoningEffort: false } };
	}
	const efforts = caps.reasoning_efforts;
	const map: Record<string, string | null> = Array.isArray(efforts) && efforts.includes("none") ? { off: "none" } : {};
	if (Array.isArray(efforts) && efforts.length > 0) {
		for (const level of EFFORT_LEVELS) map[level] = efforts.includes(level) ? level : null;
	} else {
		for (const level of ["minimal", "low", "medium", "high"]) map[level] = level;
	}
	return { reasoning: true, thinkingLevelMap: map, compat: { supportsReasoningEffort: true } };
}

function stateLabel(state: ModelStatus | undefined): string {
	return state === "resident" ? "loaded" : (state ?? "?");
}

function modelDisplayName(card: ModelCard): string {
	const base = typeof card.metadata?.display_name === "string" ? card.metadata.display_name : card.id;
	return card.state ? `${base} · ${icon(card.state)} ${stateLabel(card.state)}` : base;
}

function cardsToModels(cards: ModelCard[], cfg: RadianceConfig): ProviderModelConfig[] {
	return cards
		.filter(isChatCard)
		.sort(
			(a, b) =>
				STATUS_ORDER.indexOf(a.state ?? "cold") - STATUS_ORDER.indexOf(b.state ?? "cold") ||
				a.id.localeCompare(b.id),
		)
		.map((card) => {
			const caps = card.capabilities ?? {};
			const contextWindow = typeof card.max_model_len === "number" && card.max_model_len > 0 ? card.max_model_len : FALLBACK_CONTEXT;
			return {
				id: card.id,
				name: modelDisplayName(card),
				api: cfg.api,
				baseUrl: cfg.baseUrl,
				input: caps.image === true ? ["text", "image"] : ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: Math.min(FALLBACK_MAX_TOKENS, contextWindow),
				...thinkingFrom(card),
			} as ProviderModelConfig;
		});
}

function capFingerprint(def: ProviderModelConfig): string {
	const r = def as unknown as Record<string, unknown>;
	return JSON.stringify([r.id, r.input ?? null, r.reasoning ?? null, r.thinkingLevelMap ?? null, r.contextWindow ?? null]);
}

function displayFingerprint(defs: ProviderModelConfig[]): string {
	return defs.map((d) => `${d.id}\0${d.name}`).join("\n");
}

/** Returning undefined leaves pi's model list untouched on failed refresh (unlike [], which clears it). */
const NO_CHANGE = undefined as unknown as ProviderModelConfig[];

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default async function (pi: ExtensionAPI) {
	let cfg: RadianceConfig = await loadConfig(process.cwd());
	let registeredProvider: string | undefined;
	let registeredSignature: string | undefined;
	let snapshot: Snapshot | undefined;
	let catalogDefs: ProviderModelConfig[] = [];
	let catalogPublished = false;

	// Session concurrency control: one epoch + AbortController invalidates all stale async work,
	// and a single recursive setTimeout + inFlightPoll prevents overlapping polls.
	let epoch = 0;
	let sessionAbort = new AbortController();
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let inFlightPoll: Promise<void> | undefined;
	let lastPollAt = 0;
	let consecutiveErrors = 0;
	let warnedUnreachable = false;
	const cooldowns = new Map<string, number>();

	const isCurrent = (e: number, signal?: AbortSignal) =>
		e === epoch && !sessionAbort.signal.aborted && !signal?.aborted;

	function clearPollTimer() {
		if (pollTimer) clearTimeout(pollTimer);
		pollTimer = undefined;
	}

	function resetSession() {
		epoch += 1;
		sessionAbort.abort();
		sessionAbort = new AbortController();
		clearPollTimer();
		inFlightPoll = undefined;
		cooldowns.clear();
		lastPollAt = 0;
		consecutiveErrors = 0;
		warnedUnreachable = false;
	}

	function notify(ctx: ExtensionContext, level: "info" | "warning" | "error", message: string) {
		if (ctx.hasUI) ctx.ui.notify(message, level);
		else console.error(`[radiance] ${message}`);
	}

	function notifyCool(
		ctx: ExtensionContext,
		id: string,
		level: "info" | "warning" | "error",
		message: string,
		windowMs = 5 * 60_000,
	) {
		const until = cooldowns.get(id) ?? 0;
		const now = Date.now();
		if (until > now) return;
		cooldowns.set(id, windowMs === Infinity ? Infinity : now + windowMs);
		notify(ctx, level, message);
	}

	function isRadianceModel(ctx: ExtensionContext): boolean {
		if (!ctx.model) return false;
		if (ctx.model.provider === cfg.provider) return true;
		const modelBase = toApiBase(ctx.model.baseUrl ?? "");
		return Boolean(modelBase && modelBase === cfg.baseUrl);
	}

	function activeCard(ctx: ExtensionContext): ModelCard | undefined {
		return snapshot && ctx.model && isRadianceModel(ctx) ? snapshot.byId.get(ctx.model.id) : undefined;
	}

	// --- provider registration & catalog sync ------------------------------

	function registerProvider(models?: ProviderModelConfig[]) {
		pi.registerProvider(cfg.provider, {
			api: cfg.api,
			baseUrl: cfg.baseUrl,
			models,
			refreshModels,
		});
		registeredProvider = cfg.provider;
		registeredSignature = providerSignature(cfg);
	}

	function syncRegistrationForConfig(): boolean {
		const sig = providerSignature(cfg);
		if (sig === registeredSignature) return false;
		if (registeredProvider && (!isConfigured(cfg) || registeredProvider !== cfg.provider)) {
			try {
				pi.unregisterProvider(registeredProvider);
			} catch {
				// ignore
			}
			registeredProvider = undefined;
		}
		snapshot = undefined;
		catalogDefs = [];
		catalogPublished = false;
		if (!isConfigured(cfg)) {
			registeredSignature = sig;
			return true;
		}
		registerProvider(undefined);
		return true;
	}

	async function refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
		if (!isConfigured(cfg) || !context.allowNetwork || context.signal.aborted) {
			return catalogDefs.length > 0 ? catalogDefs : NO_CHANGE;
		}
		const myEpoch = epoch;
		const activeCfg = cfg;
		const credentialKey =
			context.credential?.type === "api_key"
				? context.credential.key
				: context.credential?.type === "oauth"
					? context.credential.access
					: undefined;
		const signal = AbortSignal.any([sessionAbort.signal, context.signal]);
		const res = await fetchSnapshot(activeCfg, signal, REQUEST_TIMEOUT_MS, credentialKey || activeCfg.apiKey);
		if (!res.ok || !isCurrent(myEpoch, context.signal) || cfg !== activeCfg) {
			return catalogDefs.length > 0 ? catalogDefs : NO_CHANGE;
		}
		snapshot = res.snapshot;
		catalogDefs = cardsToModels(res.snapshot.cards, activeCfg);
		catalogPublished = true;
		return catalogDefs;
	}

	function syncCatalog(ctx: ExtensionContext, next: Snapshot) {
		if (!isConfigured(cfg) || !ctx.isIdle()) return;
		const defs = cardsToModels(next.cards, cfg);

		const beforeCaps = new Map(catalogPublished ? catalogDefs.map((d) => [d.id, capFingerprint(d)]) : []);
		const afterCaps = new Map(defs.map((d) => [d.id, capFingerprint(d)]));
		const added = [...afterCaps.keys()].filter((id) => !beforeCaps.has(id));
		const removed = [...beforeCaps.keys()].filter((id) => !afterCaps.has(id));
		const changed = [...afterCaps.keys()].filter((id) => beforeCaps.has(id) && beforeCaps.get(id) !== afterCaps.get(id));
		const displayChanged = displayFingerprint(defs) !== displayFingerprint(catalogDefs);
		if (catalogPublished && added.length === 0 && removed.length === 0 && changed.length === 0 && !displayChanged) return;

		const prevDefs = catalogDefs;
		const prevPublished = catalogPublished;
		catalogDefs = defs;
		try {
			registerProvider(defs);
			catalogPublished = true;
		} catch {
			catalogDefs = prevDefs;
			catalogPublished = prevPublished;
			return;
		}

		const diff = [
			added.length ? `+${added.join(", +")}` : "",
			removed.length ? `-${removed.join(", -")}` : "",
			changed.length ? `~${changed.join(", ~")}` : "",
		]
			.filter(Boolean)
			.join(" ");
		if (cfg.notifyOnCatalogChange && prevPublished && diff) {
			notifyCool(ctx, `catalog|${diff}`, "info", `Radiance model list changed: ${diff}.`);
		}
	}

	// --- status bar & warnings ---------------------------------------------

	function updateStatus(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		if (!isConfigured(cfg) || !snapshot || snapshot.cards.length === 0 || !isRadianceModel(ctx)) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const theme = ctx.ui.theme;
		const card = activeCard(ctx);
		const state = card?.state;
		const loaded = residentCards(snapshot).length;
		const cold = snapshot.cards.filter((c) => c.state === "cold" || c.state === "parked").length;
		const tone =
			state === "resident" ? "success" : state === "loading" ? "accent" : state === "failed" ? "error" : "warning";

		const statusText = state === "loading" ? progressText(card) || "loading" : stateLabel(state);
		const parts = [
			theme.fg("dim", "rad "),
			theme.fg(tone, `${icon(state)} ${statusText}`),
			theme.fg("dim", ` · ${loaded} up/${cold} cold`),
		];
		ctx.ui.setStatus(STATUS_KEY, parts.join(""));
	}

	function warnModelState(ctx: ExtensionContext, card: ModelCard | undefined, modelId: string, why: string) {
		if (!snapshot) return;
		if (!card) {
			if (snapshot.cards.length > 0) {
				notifyCool(ctx, `unknown|${modelId}|${why}`, "info", `${modelId} is not in this Radiance server's model list.`, Infinity);
			}
			return;
		}
		const state = card.state;
		if (!state || state === "resident") return;

		if (state === "loading") {
			notifyCool(
				ctx,
				`loading|${card.id}|${why}`,
				"info",
				`${card.id} is loading (${progressText(card) || "starting"}).`,
				Infinity,
			);
			return;
		}
		if (state === "failed") {
			notifyCool(
				ctx,
				`failed|${card.id}|${why}`,
				"error",
				`${card.id} failed to load. Check the Radiance logs; other models remain usable.`,
				Infinity,
			);
			return;
		}
		if (state === "closing") {
			notifyCool(ctx, `closing|${card.id}|${why}`, "info", `${card.id} is closing.`, Infinity);
			return;
		}

		if (!cfg.notifyOnCold) return;

		const others = residentCards(snapshot).filter((c) => c.id !== card.id);
		if (others.length === 0) return;
		const verb = state === "parked" ? "parked (weights in host RAM)" : "cold";
		notifyCool(
			ctx,
			`cold|${card.id}|${state}`,
			"warning",
			`${card.id} is ${verb} — your first request loads it and may evict ${shortList(others)}.`,
		);
	}

	function warnThinkingLevel(ctx: ExtensionContext) {
		if (!cfg.notifyThinkingLevel) return;
		const card = activeCard(ctx);
		const level = ctx.thinkingLevel;
		if (!card || !level) return;
		const allowed = card.capabilities?.reasoning_efforts;
		if (!Array.isArray(allowed) || allowed.length === 0) return;
		const want = EFFORT_ALIAS[level] ?? level;
		if (allowed.includes(want) || allowed.includes(level)) return;

		const mapped = (ctx.model as { thinkingLevelMap?: Record<string, string | null> } | undefined)?.thinkingLevelMap;
		if (mapped && Object.prototype.hasOwnProperty.call(mapped, level)) {
			const val = mapped[level];
			if (val === null || (typeof val === "string" && allowed.includes(val))) return;
		}
		notifyCool(
			ctx,
			`effort|${card.id}|${level}`,
			"warning",
			`${card.id} rejects reasoning_effort "${want}" — the server accepts: ${allowed.join(", ")}. Current thinking level: ${level}.`,
		);
	}

	function reportTransitions(ctx: ExtensionContext, prev: Snapshot, next: Snapshot) {
		const currentId = ctx.model?.id;
		for (const card of next.cards) {
			const before = prev.byId.get(card.id)?.state;
			if (!before || before === card.state) continue;
			const isCurrent = card.id === currentId;

			if (isCurrent && card.state === "loading") {
				notifyCool(
					ctx,
					`loading|${card.id}`,
					"info",
					`${card.id} started loading${progressText(card) ? ` (${progressText(card)})` : ""}.`,
					60_000,
				);
			} else if (cfg.notifyOnEviction && isCurrent && before === "resident" && (card.state === "cold" || card.state === "parked")) {
				const ttl = typeof card.ttl_seconds === "number" && card.ttl_seconds > 0 ? ` (idle TTL ${Math.round(card.ttl_seconds)}s)` : "";
				const others = residentCards(next).filter((c) => c.id !== card.id);
				const evict = others.length > 0 ? ` and may evict ${shortList(others)}` : "";
				notifyCool(
					ctx,
					`evict|${card.id}|${card.state}`,
					"warning",
					`${card.id} was ${card.state === "parked" ? "parked" : "evicted"} while selected${ttl}. ` +
						`The next request will reload the model${evict}.`,
				);
			} else if (cfg.notifyOnOtherLoad && !isCurrent && card.state === "resident" && (before === "cold" || before === "loading" || before === "parked")) {
				const mine = currentId ? next.byId.get(currentId)?.state : undefined;
				const verb = before === "parked" ? "restored from parked" : "loaded by someone else";
				notifyCool(
					ctx,
					`${before === "parked" ? "restore" : "otherload"}|${card.id}`,
					"info",
					`${card.id} is now loaded (${verb})${currentId ? `; ${currentId} is ${mine ? stateLabel(mine) : "unknown"}.` : "."}`,
					3 * 60_000,
				);
			}
		}
	}

	// --- polling -----------------------------------------------------------

	function nextPollDelay(ctx: ExtensionContext): number {
		const card = activeCard(ctx);
		const activeNonResident = Boolean(card && card.state !== "resident");
		const anyLoading = Boolean(snapshot?.cards.some((c) => c.state === "loading"));
		return activeNonResident || anyLoading ? cfg.activePollMs : cfg.pollMs;
	}

	function schedulePoll(ctx: ExtensionContext, delayMs = nextPollDelay(ctx)) {
		clearPollTimer();
		if (!isConfigured(cfg)) return;
		const myEpoch = epoch;
		pollTimer = setTimeout(() => {
			pollTimer = undefined;
			if (!isCurrent(myEpoch)) return;
			void poll(ctx);
		}, delayMs);
		pollTimer.unref?.();
	}

	async function poll(ctx: ExtensionContext, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
		if (!isConfigured(cfg)) return;
		const myEpoch = epoch;
		if (!isCurrent(myEpoch, opts.signal)) return;

		if (!opts.force && Date.now() - lastPollAt < MIN_POLL_GAP_MS) {
			schedulePoll(ctx);
			return;
		}
		while (inFlightPoll) {
			if (!opts.force) return inFlightPoll;
			await inFlightPoll;
			if (!isCurrent(myEpoch, opts.signal)) return;
		}

		const run = (async () => {
			clearPollTimer();
			lastPollAt = Date.now();
			const activeCfg = cfg;
			const signal = opts.signal ? AbortSignal.any([sessionAbort.signal, opts.signal]) : sessionAbort.signal;
			const prev = snapshot;
			const res = await fetchSnapshot(activeCfg, signal);
			if (!isCurrent(myEpoch, opts.signal) || cfg !== activeCfg) return;

			if (!res.ok) {
				consecutiveErrors += 1;
				snapshot = undefined;
				if (consecutiveErrors === 3 && !warnedUnreachable) {
					warnedUnreachable = true;
					notify(ctx, "warning", `Radiance server unreachable at ${serverRoot(activeCfg.baseUrl)} (${res.error}).`);
				}
				updateStatus(ctx);
				return;
			}

			if (warnedUnreachable) {
				warnedUnreachable = false;
				notify(ctx, "info", `Radiance server is reachable again at ${serverRoot(activeCfg.baseUrl)}.`);
			}
			consecutiveErrors = 0;
			snapshot = res.snapshot;

			if (prev && prev.cards.length > 0 && isRadianceModel(ctx)) {
				reportTransitions(ctx, prev, res.snapshot);
			}
			updateStatus(ctx);
			syncCatalog(ctx, res.snapshot);
		})();

		inFlightPoll = run;
		try {
			await run;
		} finally {
			if (inFlightPoll === run) inFlightPoll = undefined;
			if (isCurrent(myEpoch)) schedulePoll(ctx);
		}
	}

	// --- warm-model preference ---------------------------------------------

	async function preferWarmModel(ctx: ExtensionContext, reason: string, signal?: AbortSignal): Promise<boolean> {
		if (!cfg.preferWarmModel || !snapshot || !ctx.model || !isRadianceModel(ctx)) return false;
		if (reason !== "startup" && reason !== "resume" && reason !== "new" && reason !== "fork") return false;
		if (activeCard(ctx)?.state === "resident") return false;

		const provider = ctx.model.provider || cfg.provider;
		const wasState = activeCard(ctx)?.state ?? "unknown to the server";
		const scoped = new Set(ctx.scopedModels?.map((m) => `${m.model.provider}/${m.model.id}`) ?? []);
		const preserveCtx = reason === "resume" || reason === "fork";
		const minCtx = preserveCtx ? (ctx.model.contextWindow ?? 0) : 0;

		const candidates = snapshot.cards.filter((card) => {
			if (card.state !== "resident") return false;
			if (scoped.size > 0 && !scoped.has(`${provider}/${card.id}`)) return false;
			if (preserveCtx && minCtx > 0 && (typeof card.max_model_len !== "number" || card.max_model_len < minCtx)) {
				return false;
			}
			return true;
		});

		const previous = ctx.model;
		const myEpoch = epoch;
		for (const card of candidates) {
			if (!isCurrent(myEpoch, signal)) return false;
			const model = ctx.modelRegistry.find(provider, card.id);
			if (!model) continue;
			try {
				if (!(await pi.setModel(model))) continue;
			} catch {
				continue;
			}
			if (!isCurrent(myEpoch, signal)) return false;
			notify(ctx, "info", `${card.id} is warm — started there instead of ${previous.id} (${wasState}).`);
			return true;
		}
		return false;
	}

	// --- /radiance command -------------------------------------------------

	function formatTable(snap: Snapshot, filter: string): string {
		const rows = [...snap.cards]
			.sort((a, b) => STATUS_ORDER.indexOf(a.state ?? "cold") - STATUS_ORDER.indexOf(b.state ?? "cold") || a.id.localeCompare(b.id))
			.filter((r) => !filter || r.id.includes(filter));

		const header = ["MODEL", "STATE", "CTX", "TP", "EFFORTS", "TOOLS", "IMG"];
		const body = rows.map((row) => {
			const caps = row.capabilities;
			const statusText = row.state === "loading" ? `loading ${progressText(row)}`.trim() : stateLabel(row.state);
			return [
				row.id,
				`${icon(row.state)} ${statusText}${row.pinned ? " pinned" : ""}`,
				fmtCtx(row.max_model_len),
				row.tp ? String(row.tp) : "-",
				caps?.reasoning_efforts ? caps.reasoning_efforts.join(",") : caps?.reasoning ? "any" : "-",
				caps?.tools == null ? "-" : caps.tools ? "yes" : "no",
				caps?.image == null ? "-" : caps.image ? "yes" : "no",
			];
		});

		const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
		const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
		const coldCount = snap.cards.filter((c) => c.state === "cold" || c.state === "parked").length;

		return [
			line(header),
			widths.map((w) => "-".repeat(w)).join("  "),
			...body.map(line),
			"",
			`loaded: ${shortList(residentCards(snap), 99)} · cold/parked: ${coldCount}`,
		].join("\n");
	}

	async function fetchFleetLines(activeCfg: RadianceConfig, signal: AbortSignal): Promise<string[]> {
		if (!activeCfg.showFleet) return [];
		const res = await getJson<Fleet>(
			`${serverRoot(activeCfg.baseUrl)}/admin/fleet`,
			activeCfg.apiKey,
			activeCfg.headers,
			REQUEST_TIMEOUT_MS,
			signal,
		);
		if (!res.ok || !res.data.cards) return [];
		const head = `radiance ${res.data.version ?? "?"} · up ${Math.round((res.data.uptime_s ?? 0) / 60)}min`;
		const gpus = res.data.cards.map((c) =>
			[
				c.name ?? `gpu ${c.card}`,
				`${fmtBytes(c.free_bytes)} free/${fmtBytes(c.vram_bytes)}`,
				typeof c.power_w === "number" ? `${c.power_w.toFixed(0)}W` : undefined,
				typeof c.temp_c === "number" ? `${c.temp_c.toFixed(0)}C` : undefined,
			]
				.filter(Boolean)
				.join(" "),
		);
		return [head, ...gpus.map((g) => `gpu: ${g}`)];
	}

	pi.registerCommand("radiance", {
		description: "Show Radiance server model states (loaded/cold/loading), context, capabilities",
		getArgumentCompletions: (prefix: string) => {
			if (!snapshot || snapshot.cards.length === 0) return null;
			const items = snapshot.cards
				.map((c) => ({ value: c.id, label: `${c.id} — ${stateLabel(c.state)}` }))
				.filter((item) => item.value.startsWith(prefix));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const myEpoch = epoch;
			const signal = sessionAbort.signal;
			cfg = await loadConfig(ctx.cwd, ctx);
			if (!isCurrent(myEpoch)) return;
			syncRegistrationForConfig();
			if (!cfg.enabled) {
				updateStatus(ctx);
				notify(ctx, "info", `pi-radiance is disabled (${CONFIG_FILE}: enabled=false).`);
				return;
			}
			if (!cfg.baseUrl) {
				updateStatus(ctx);
				notify(ctx, "warning", `No baseUrl configured for provider "${cfg.provider}" in models.json.`);
				return;
			}
			const activeCfg = cfg;
			while (inFlightPoll) {
				await inFlightPoll;
				if (!isCurrent(myEpoch) || cfg !== activeCfg) return;
			}
			const res = await fetchSnapshot(activeCfg, signal);
			if (!isCurrent(myEpoch) || cfg !== activeCfg) return;
			if (!res.ok) {
				notify(ctx, "error", `Radiance ${activeCfg.baseUrl}/models failed (${res.error}).`);
				return;
			}
			snapshot = res.snapshot;
			consecutiveErrors = 0;
			warnedUnreachable = false;
			updateStatus(ctx);
			syncCatalog(ctx, res.snapshot);
			if (!pollTimer) schedulePoll(ctx);

			const fleet = await fetchFleetLines(activeCfg, signal);
			if (!isCurrent(myEpoch) || cfg !== activeCfg) return;
			notify(ctx, "info", [formatTable(res.snapshot, (args ?? "").trim()), ...fleet].join("\n"));
		},
	});

	// --- automatic reasoning_effort mapping --------------------------------

	function allowedEfforts(modelId: string): string[] | undefined {
		const fromCard = snapshot?.byId.get(modelId)?.capabilities?.reasoning_efforts;
		if (Array.isArray(fromCard) && fromCard.length > 0) return fromCard;
		const def = catalogDefs.find((d) => d.id === modelId) as { thinkingLevelMap?: Record<string, string | null> } | undefined;
		if (!def?.thinkingLevelMap) return undefined;
		const words = [...new Set(Object.values(def.thinkingLevelMap).filter((v): v is string => typeof v === "string"))];
		return words.length > 0 ? words : undefined;
	}

	pi.on("before_provider_request", (event, ctx) => {
		if (!isConfigured(cfg) || !ctx.model || !isRadianceModel(ctx)) return undefined;
		const payload = event.payload;
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
		const record = payload as Record<string, unknown>;
		// Some Radiance templates still produce reasoning for reasoning_effort "none".
		const zeroBudget = ctx.thinkingLevel === "off" && ctx.model.reasoning && !hasExplicitThinkingBudget(record);
		const sent = record.reasoning_effort;
		if (typeof sent !== "string") return zeroBudget ? { ...record, thinking_budget: 0 } : undefined;
		const allowed = allowedEfforts(ctx.model.id);
		if (!allowed || allowed.includes(sent)) return zeroBudget ? { ...record, thinking_budget: 0 } : undefined;
		const fixed = nearestEffort(allowed, sent);
		if (!fixed) return zeroBudget ? { ...record, thinking_budget: 0 } : undefined;
		notifyCool(
			ctx,
			`effort-fix|${ctx.model.id}|${sent}|${fixed}`,
			"warning",
			`${ctx.model.id} does not accept reasoning_effort "${sent}" (accepts: ${allowed.join(", ")}); using "${fixed}".`,
		);
		return zeroBudget ? { ...record, reasoning_effort: fixed, thinking_budget: 0 } : { ...record, reasoning_effort: fixed };
	});

	// --- lifecycle ---------------------------------------------------------

	pi.on("session_start", async (event, ctx) => {
		const bootSnap = snapshot;
		resetSession();
		const myEpoch = epoch;
		const startupSignal = AbortSignal.timeout(STARTUP_TIMEOUT_MS);

		cfg = await loadConfig(ctx.cwd, ctx);
		if (!isCurrent(myEpoch)) return;
		const configChanged = syncRegistrationForConfig();
		if (!isConfigured(cfg)) {
			updateStatus(ctx);
			return;
		}

		try {
			// Reuse the factory's startup snapshot if config didn't change and it was just fetched.
			if (!configChanged && bootSnap && Date.now() - bootSnap.fetchedAt < STARTUP_SNAPSHOT_FRESH_MS) {
				snapshot = bootSnap;
				lastPollAt = bootSnap.fetchedAt;
			} else {
				await poll(ctx, { force: true, signal: startupSignal });
				if (!isCurrent(myEpoch, startupSignal)) return;
			}

			if (snapshot) {
				const switched = await preferWarmModel(ctx, event.reason, startupSignal);
				if (!isCurrent(myEpoch, startupSignal)) return;
				if (!switched && isRadianceModel(ctx)) {
					warnModelState(ctx, activeCard(ctx), ctx.model?.id ?? "", "start");
					warnThinkingLevel(ctx);
				}
			}
			updateStatus(ctx);
		} finally {
			if (isCurrent(myEpoch)) schedulePoll(ctx);
		}
	});

	pi.on("model_select", async (_event, ctx) => {
		if (!isConfigured(cfg)) return;
		const myEpoch = epoch;
		await poll(ctx, { force: true });
		if (!isCurrent(myEpoch)) return;
		const card = activeCard(ctx);
		if (card) {
			// Clear per-model cooldowns so an explicit switch always warns once.
			for (const id of [...cooldowns.keys()]) {
				if (id.includes(`|${card.id}|`)) cooldowns.delete(id);
			}
			warnModelState(ctx, card, card.id, "select");
			warnThinkingLevel(ctx);
		}
		updateStatus(ctx);
		schedulePoll(ctx, 1_500);
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		if (isConfigured(cfg)) warnThinkingLevel(ctx);
	});

	pi.on("turn_start", (_event, ctx) => {
		if (isConfigured(cfg)) schedulePoll(ctx, 0);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (isConfigured(cfg)) schedulePoll(ctx, 250);
	});

	pi.on("session_before_switch", () => resetSession());
	pi.on("session_before_fork", () => resetSession());

	pi.on("session_shutdown", (_event, ctx) => {
		resetSession();
		snapshot = undefined;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	// --- startup bootstrap -------------------------------------------------
	// pi resolves the initial model before session_start, so fetch and register here.

	if (!isConfigured(cfg)) {
		registeredSignature = providerSignature(cfg);
		return;
	}
	const boot = await fetchSnapshot(cfg, AbortSignal.timeout(STARTUP_TIMEOUT_MS), STARTUP_TIMEOUT_MS);
	if (boot.ok) {
		snapshot = boot.snapshot;
		catalogDefs = cardsToModels(boot.snapshot.cards, cfg);
		catalogPublished = true;
		registerProvider(catalogDefs);
	} else {
		registerProvider(undefined);
	}
}
