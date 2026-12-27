import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import activate from "../radiance.ts";

const state = vi.hoisted(() => ({ agentDir: "" }));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	CONFIG_DIR_NAME: ".pi",
	getAgentDir: () => state.agentDir,
}));

type RequestHandler = (event: { payload: unknown }, ctx: ExtensionContext) => unknown;

const handlers = new Map<string, RequestHandler>();
const registerProvider = vi.fn();
const pi = {
	on: (event: string, handler: RequestHandler) => handlers.set(event, handler),
	registerCommand: vi.fn(),
	registerProvider,
	unregisterProvider: vi.fn(),
} as unknown as ExtensionAPI;

let agentDir: string;
let beforeProviderRequest: RequestHandler;

beforeAll(async () => {
	agentDir = await mkdtemp(join(tmpdir(), "pi-radiance-test-"));
	state.agentDir = agentDir;
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: "http://radiance.test/v1",
					api: "openai-completions",
					apiKey: "test",
				},
			},
		}),
	);

	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				data: [
					{
						id: "reasoning",
						capabilities: {
							chat: true,
							reasoning: true,
							reasoning_efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
						},
					},
					{ id: "plain", capabilities: { chat: true, reasoning: false } },
					{
						id: "restricted",
						capabilities: { chat: true, reasoning: true, reasoning_efforts: ["low", "high"] },
					},
				],
			}),
		}),
	);

	await activate(pi);
	const handler = handlers.get("before_provider_request");
	if (!handler) throw new Error("before_provider_request handler was not registered");
	beforeProviderRequest = handler;
});

afterAll(async () => {
	vi.unstubAllGlobals();
	await rm(agentDir, { recursive: true, force: true });
});

interface RequestOptions {
	modelId?: string;
	thinkingLevel?: string;
	provider?: string;
	baseUrl?: string;
}

function request(payload: unknown, options: RequestOptions = {}): unknown {
	const modelId = options.modelId ?? "reasoning";
	return beforeProviderRequest(
		{ payload },
		{
			model: {
				id: modelId,
				provider: options.provider ?? "local",
				baseUrl: options.baseUrl ?? "http://radiance.test/v1",
				reasoning: modelId !== "plain",
			},
			thinkingLevel: options.thinkingLevel ?? "off",
			hasUI: true,
			ui: { notify: vi.fn() },
		} as unknown as ExtensionContext,
	);
}

describe("before_provider_request reasoning budgets", () => {
	it("sets a zero budget when thinking is off", () => {
		expect(request({ model: "reasoning" })).toEqual({ model: "reasoning", thinking_budget: 0 });
		expect(request({ reasoning_effort: "none" })).toEqual({ reasoning_effort: "none", thinking_budget: 0 });
		expect(request({ reasoning_effort: "none", thinking_budget: null })).toEqual({
			reasoning_effort: "none",
			thinking_budget: 0,
		});
		expect(request({ reasoning_effort: "medium" }, { modelId: "restricted" })).toEqual({
			reasoning_effort: "high",
			thinking_budget: 0,
		});
	});

	it("preserves explicit Radiance reasoning budgets", () => {
		const budgets = [
			{ thinking_budget: 128 },
			{ thinking_token_budget: 128 },
			{ thinking_budget_tokens: 128 },
			{ reasoning_budget: 128 },
			{ reasoning_budget_tokens: 128 },
			{ reasoning: { max_tokens: 128 } },
			{ thinking: { budget_tokens: 128 } },
		];

		for (const budget of budgets) {
			expect(request({ reasoning_effort: "none", ...budget })).toBeUndefined();
		}
	});

	it("preserves explicit zero budgets across flat and grouped aliases", () => {
		const budgets = [
			{ thinking_budget: 0 },
			{ thinking_token_budget: 0 },
			{ thinking_budget_tokens: 0 },
			{ reasoning_budget: 0 },
			{ reasoning_budget_tokens: 0 },
			{ reasoning: { max_tokens: 0 } },
			{ thinking: { budget_tokens: 0 } },
		];

		for (const budget of budgets) {
			expect(request({ reasoning_effort: "medium", ...budget }, { modelId: "restricted" })).toEqual({
				reasoning_effort: "high",
				...budget,
			});
		}
	});

	it("combines explicit positive budgets with reasoning-effort normalization", () => {
		const payload = { reasoning_effort: "medium", thinking_budget: 128 };
		const original = structuredClone(payload);
		expect(request(payload, { modelId: "restricted" })).toEqual({
			reasoning_effort: "high",
			thinking_budget: 128,
		});
		expect(payload).toEqual(original);
	});

	it("does not mutate the original payload", () => {
		const payload = { reasoning_effort: "medium", nested: { value: 1 } };
		const original = structuredClone(payload);
		const result = request(payload, { modelId: "restricted" }) as Record<string, unknown>;
		expect(result).toEqual({ reasoning_effort: "high", nested: { value: 1 }, thinking_budget: 0 });
		expect(payload).toEqual(original);
		expect(result).not.toBe(payload);
		expect(result.nested).toBe(payload.nested);
	});

	it("does not add a budget to models without reasoning support", () => {
		expect(request({ model: "plain" }, { modelId: "plain" })).toBeUndefined();
	});

	it("retains existing reasoning-effort mapping for other thinking levels", () => {
		for (const thinkingLevel of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
			expect(request({ reasoning_effort: thinkingLevel }, { thinkingLevel })).toBeUndefined();
		}
		expect(request({ reasoning_effort: "medium" }, { modelId: "restricted", thinkingLevel: "high" })).toEqual({
			reasoning_effort: "high",
		});
	});

	it("ignores non-Radiance providers", () => {
		expect(
			request(
				{ reasoning_effort: "none" },
				{ provider: "other", baseUrl: "http://other.test/v1" },
			),
		).toBeUndefined();
	});

	it("retains dynamic model discovery and reasoning mappings", () => {
		const call = registerProvider.mock.calls.at(-1);
		expect(call?.[0]).toBe("local");
		expect(call?.[1].models).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "reasoning",
					reasoning: true,
					thinkingLevelMap: expect.objectContaining({ off: "none", high: "high" }),
				}),
				expect.objectContaining({ id: "plain", reasoning: false }),
			]),
		);
	});
});
