import { lastHumanTurn } from "./cache-turn.js";
import { estimateTokenCost, loadPricing } from "../core/pricing.js";
export const UNASSIGNED_COMPANY = "unassigned";
const PAGE_SIZE = 30;
const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"];
class Totals {
    tokens = {};
    counts = {};
    records = 0;
    estimatedUsd = null;
    partialEstimate = false;
    add(entry, cost) {
        this.records++;
        for (const field of fields) {
            const value = entry[field];
            if (value !== undefined) {
                this.tokens[field] = (this.tokens[field] ?? 0) + value;
                this.counts[field] = (this.counts[field] ?? 0) + 1;
            }
        }
        if (cost.usd !== null)
            this.estimatedUsd = (this.estimatedUsd ?? 0) + cost.usd;
        this.partialEstimate ||= cost.partial || cost.usd === null;
    }
    result() {
        return {
            tokens: this.tokens,
            partial: fields.filter(field => this.counts[field] !== undefined && this.counts[field] < this.records),
            estimatedUsd: this.estimatedUsd,
            partialEstimate: this.partialEstimate,
        };
    }
}
function pricingCatalog() {
    try {
        return loadPricing();
    }
    catch {
        // Invalid local pricing configuration must not suppress observed tokens.
        return undefined;
    }
}
function price(catalog, { model, provider }) {
    if (!catalog || !model)
        return;
    const qualified = provider ? provider + "/" + model : undefined;
    const reference = catalog.model_references[model];
    const matchesReference = (provider === "zai" && reference?.model === model && reference.source.startsWith("https://docs.z.ai/"))
        || (provider === "softec-ai-lab" && model === "yoda" && reference?.model === "glm-5.3-flash")
        || (provider === "deepseek" && reference?.model === model && reference.source.startsWith("https://api-docs.deepseek.com/"));
    const key = qualified && Object.hasOwn(catalog.models, qualified) ? qualified
        : Object.hasOwn(catalog.models, model) && (catalog.overrides.has(model) || matchesReference
            || (provider === "openai" && /^gpt-/.test(model))) ? model : undefined;
    if (!key)
        return;
    return {
        rates: catalog.models[key],
        rate: catalog.overrides.has(key) ? { source: "Local pricing configuration", basis: "Configured USD per million tokens" }
            : { source: reference?.source ?? catalog.source, basis: reference?.basis ?? catalog.basis, date: reference?.updated_at ?? catalog.updated_at },
    };
}
function included(scope, owner, sessionId) {
    return (!scope.companyId || scope.companyId === (owner.companyId ?? UNASSIGNED_COMPANY))
        && (!scope.departmentId || scope.departmentId === owner.departmentId)
        && (!scope.botId || scope.botId === owner.botId)
        && (!scope.threadId || scope.threadId === sessionId);
}
export function summarizeUsage(records, attribution, scope, since, observedAt, threadPage = 0, showLast = true) {
    const catalog = pricingCatalog();
    const totals = new Totals();
    const models = new Map();
    const threads = new Map();
    const seen = new Set();
    const resolvedScope = { ...scope, threadId: scope.threadId ? attribution.resolveThreadId(scope.threadId) : undefined };
    for (const entry of records) {
        if (entry.timestamp < since || entry.timestamp > observedAt)
            continue;
        if (scope.projectId && (entry.projectId ?? "no-project") !== scope.projectId)
            continue;
        const owner = attribution.identify(entry.sessionId, entry.timestamp);
        if (!included(resolvedScope, owner, entry.sessionId))
            continue;
        const id = entry.sessionId + "\0" + entry.id;
        if (seen.has(id))
            continue;
        seen.add(id);
        const key = JSON.stringify([entry.harness, entry.provider ?? "", entry.model ?? ""]);
        let model = models.get(key);
        if (!model) {
            model = { sum: new Totals(), entry, threads: new Set(), pricing: price(catalog, entry) };
            models.set(key, model);
        }
        const rates = entry.priceable === true ? model.pricing?.rates : undefined;
        const cost = rates ? estimateTokenCost({
            input_tokens: entry.input ?? null, output_tokens: entry.output ?? null,
            cached_input_tokens: entry.cacheRead, cache_write_input_tokens: entry.cacheWrite,
        }, rates).total : { usd: null, partial: true };
        totals.add(entry, cost);
        model.sum.add(entry, cost);
        model.threads.add(entry.sessionId);
        let thread = threads.get(entry.sessionId);
        if (!thread) {
            thread = { rows: [], sum: new Totals(), entry, owner };
            threads.set(entry.sessionId, thread);
        }
        if (entry.timestamp > thread.entry.timestamp) {
            thread.entry = entry;
            thread.owner = owner;
        }
        thread.sum.add(entry, cost);
        if (showLast)
            thread.rows.push(entry);
    }
    const modelRows = Array.from(models, ([key, { sum, entry, threads, pricing }]) => ({
        ...sum.result(), key, provider: entry.provider, model: entry.model, harness: entry.harness, threads: threads.size,
        rate: sum.result().estimatedUsd !== null ? pricing?.rate : undefined,
    }));
    modelRows.sort((a, b) => ((b.tokens.input ?? 0) + (b.tokens.output ?? 0)) - ((a.tokens.input ?? 0) + (a.tokens.output ?? 0)) || a.key.localeCompare(b.key));
    const recent = [...threads.values()].sort((a, b) => b.entry.timestamp - a.entry.timestamp || a.entry.sessionId.localeCompare(b.entry.sessionId));
    const offset = threadPage * PAGE_SIZE;
    const threadRows = recent.slice(offset, offset + PAGE_SIZE).map(({ sum, entry, owner, rows }) => ({
        lastTurn: showLast ? lastHumanTurn(rows, since) : undefined,
        ...sum.result(), ...owner, threadId: entry.sessionId, latestAt: entry.timestamp, harness: entry.harness,
    }));
    return {
        totals: totals.result(), models: modelRows, threads: threadRows, threadCount: threads.size,
        hasMoreThreads: threads.size > offset + PAGE_SIZE,
    };
}
