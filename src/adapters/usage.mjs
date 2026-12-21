// Generated from packages/agent-core/adapters/usage.mjs in Trunks820/grow. Run npm run sync.
const valid = n => Number.isSafeInteger(n) && n >= 0;

// Never copy provider metadata or arbitrary nested objects into a run receipt.
export function reportedUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const counters = {
    input_tokens: raw.inputTokens ?? raw.input_tokens ?? raw.input,
    output_tokens: raw.outputTokens ?? raw.output_tokens ?? raw.output,
    cache_read_tokens: raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cache_read_tokens ??
      raw.cache_read_input_tokens ?? raw.cached_input_tokens ?? raw.cacheRead,
    cache_write_tokens: raw.cachedWriteTokens ?? raw.cache_write_tokens ?? raw.cache_creation_input_tokens,
    reasoning_output_tokens: raw.thoughtTokens ?? raw.thinking_tokens ?? raw.reasoning_output_tokens,
    total_tokens: raw.totalTokens ?? raw.total_tokens
  };
  const entries = Object.entries(counters).filter(([, n]) => valid(n));
  return entries.length ? Object.fromEntries(entries) : null;
}

// DSH emits per-message counters. A missing counter is not an observed zero.
export function dshUsage(events) {
  let turns = 0;
  const sums = {};
  const samples = {};
  for (const event of events) {
    const u = reportedUsage(event?.message?.usage ?? event?.usage);
    if (!u) continue;
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_tokens']) {
      if (!valid(u[key])) continue;
      const field = 'sum_' + key;
      sums[field] = (sums[field] ?? 0) + u[key];
      samples[field] = (samples[field] ?? 0) + 1;
    }
    if (valid(u.total_tokens)) sums.peak_turn_total_tokens = Math.max(sums.peak_turn_total_tokens ?? 0, u.total_tokens);
    turns++;
  }
  const partial = Object.keys(samples).filter(k => samples[k] < turns);
  return Object.keys(sums).length ? { turns, ...sums, ...(partial.length && { partial }) } : null;
}
