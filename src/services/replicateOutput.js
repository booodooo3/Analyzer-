const asHttpUrl = (value) => {
  if (value instanceof URL) value = value.href;
  if (typeof value !== 'string' || !value.trim()) return null;

  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
};

export const extractReplicateOutputUrl = (output) => {
  const pending = Array.isArray(output) ? [...output] : [output];

  while (pending.length > 0) {
    const candidate = pending.shift();

    if (Array.isArray(candidate)) {
      pending.unshift(...candidate);
      continue;
    }

    let value = candidate;
    if (candidate && typeof candidate === 'object' && !(candidate instanceof URL)) {
      value = typeof candidate.url === 'function' ? candidate.url() : candidate.url ?? candidate.href;
    }
    if (Array.isArray(value)) {
      pending.unshift(...value);
      continue;
    }
    const url = asHttpUrl(value);
    if (url) return url;
  }

  return null;
};
