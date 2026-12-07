import { fetch as undiciFetch, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici';

export interface ModelTransport {
  readonly proxy?: string;
  readonly fetch: typeof fetch;
  close(): Promise<void>;
}

/** Also gate SDK retries and tool follow-ups at the actual provider request boundary. */
export function withModelAbortSignal(fetcher: typeof fetch, owner?: AbortSignal): typeof fetch {
  if (!owner) return fetcher;
  return (input, init) => {
    owner.throwIfAborted();
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return fetcher(input, { ...init, signal: requestSignal ? AbortSignal.any([owner, requestSignal]) : owner });
  };
}

/** Bound silence both before response headers and between streaming response chunks. */
export function withModelInactivityTimeout(fetcher: typeof fetch, timeoutMs?: number): typeof fetch {
  if (timeoutMs === undefined || timeoutMs === 0) return fetcher;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('model inactivity timeout must be a positive integer');
  return async (input, init) => {
    const abort = new AbortController();
    const signal = init?.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal;
    let timedOut = false, timer: ReturnType<typeof setTimeout> | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const failure = () => new Error(`model response inactive for ${timeoutMs}ms`);
    const reset = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; abort.abort(failure()); void reader?.cancel().catch(() => {}); }, timeoutMs);
      timer.unref?.();
    };
    const clear = () => { if (timer) clearTimeout(timer); timer = undefined; };
    reset();
    let response: Response;
    try { response = await fetcher(input, { ...init, signal }); }
    catch (error) { clear(); throw timedOut ? failure() : error; }
    if (!response.body) { clear(); return response; }
    reader = response.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (timedOut) throw failure();
          const item = await reader!.read();
          if (timedOut) throw failure();
          if (item.done) { clear(); controller.close(); return; }
          reset(); controller.enqueue(item.value);
        } catch (error) { clear(); controller.error(timedOut ? failure() : error); }
      },
      async cancel(reason) { clear(); abort.abort(reason); await reader?.cancel(reason); },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/**
 * Create a fetch implementation scoped to model requests.
 *
 * The dispatcher is deliberately injected into model discovery and Pi calls
 * instead of changing the process-wide dispatcher, so backend, SSH, and other
 * application HTTP requests keep their existing routing.
 */
export function createModelTransport(proxy?: string): ModelTransport {
  const normalized = proxy?.trim().replace(/\/+$/, '');
  if (!normalized) return { fetch, close: async () => undefined };

  const parsed = new URL(normalized);
  let dispatcher: Dispatcher;
  if (parsed.protocol === 'socks5:') {
    dispatcher = new Socks5ProxyAgent(parsed);
  } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    dispatcher = new ProxyAgent(normalized);
  } else {
    throw new Error('model.proxy must use http, https, or socks5');
  }

  const proxiedFetch: typeof fetch = (input, init) => undiciFetch(
    input as Parameters<typeof undiciFetch>[0],
    { ...(init ?? {}), dispatcher } as Parameters<typeof undiciFetch>[1],
  ) as unknown as ReturnType<typeof fetch>;

  return {
    proxy: normalized,
    fetch: proxiedFetch,
    close: () => dispatcher.close(),
  };
}
