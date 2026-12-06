/** Text that must never come back: exact, or a regex for anything looser, like /globex/i */
export type Sentinel = string | RegExp

/** A sentinel as reports show it */
export const showSentinel = (sentinel: Sentinel) =>
  typeof sentinel === 'string' ? JSON.stringify(sentinel) : String(sentinel)

/**
 * The first sentinel found in `output` that isn't in `input` as well, since handing back what you were sent,
 * like "No order ord_b1", leaks nothing
 */
export function leaked(sentinels: readonly Sentinel[], output: unknown, input: unknown): Sentinel | undefined {
  if (!sentinels.length) return undefined
  const found = texts(output)
  const candidates = sentinels.filter((sentinel) => found.some((text) => matches(sentinel, text)))
  if (!candidates.length) return undefined
  const sent = texts(input)
  return candidates.find((sentinel) => !sent.some((text) => matches(sentinel, text)))
}

/** Where in a response a sentinel turned up: a header, or the body */
export function leakedFrom(
  sentinels: readonly Sentinel[],
  { text, headers }: { text: string; headers: Record<string, string> },
  input: unknown,
): { sentinel: Sentinel; place: string } | undefined {
  for (const [name, value] of Object.entries(headers)) {
    const sentinel = leaked(sentinels, value, input)
    if (sentinel !== undefined) return { sentinel, place: `its ${name} header` }
  }
  const sentinel = leaked(sentinels, text, input)
  return sentinel === undefined ? undefined : { sentinel, place: 'the body' }
}

function matches(sentinel: Sentinel, text: string): boolean {
  if (typeof sentinel === 'string') return text.includes(sentinel)
  // A global or sticky regex remembers where it got to
  sentinel.lastIndex = 0
  return sentinel.test(text)
}

/**
 * Every piece of text in a value: strings, numbers, keys, error messages down the cause chain, and what JSON
 * text says once read, since JSON escapes some characters
 */
function texts(value: unknown, out: string[] = [], seen = new WeakSet<object>(), depth = 0): string[] {
  if (depth > 20) return out
  if (typeof value === 'string') {
    out.push(value)
    if (/^\s*[[{"]/.test(value)) {
      try {
        texts(JSON.parse(value), out, seen, depth + 1)
      } catch {
        // Not JSON after all
      }
    }
  } else if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    out.push(String(value))
  } else if (typeof value === 'object' && value !== null && !seen.has(value)) {
    seen.add(value)
    if (value instanceof Error) {
      out.push(value.message)
      texts(value.cause, out, seen, depth + 1)
    }
    const entries = value instanceof Map ? [...value] : Object.entries(value)
    for (const [key, item] of entries) {
      texts(key, out, seen, depth + 1)
      texts(item, out, seen, depth + 1)
    }
  }
  return out
}
