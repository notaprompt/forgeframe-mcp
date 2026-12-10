import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  OllamaDreamGenerator,
  createDreamGeneratorFromEnv,
  isLoopbackHost,
  stripThinkBlocks,
} from './dream-generator.js';
import type { Generator } from '@forgeframe/memory';

function mockFetchOk(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: async () => body,
  });
}

describe('OllamaDreamGenerator', () => {
  let originalFetch: typeof globalThis.fetch;
  const savedBaseUrl = process.env.OLLAMA_BASE_URL;
  const savedModel = process.env.FORGEFRAME_DREAM_MODEL;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.FORGEFRAME_DREAM_MODEL;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (savedBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = savedBaseUrl;
    if (savedModel === undefined) delete process.env.FORGEFRAME_DREAM_MODEL;
    else process.env.FORGEFRAME_DREAM_MODEL = savedModel;
  });

  it('implements the Generator interface', () => {
    const gen: Generator = new OllamaDreamGenerator();
    expect(typeof gen.generate).toBe('function');
  });

  describe('sovereignty guard', () => {
    it('accepts the loopback default (127.0.0.1)', () => {
      expect(() => new OllamaDreamGenerator()).not.toThrow();
    });

    it('accepts localhost', () => {
      expect(() => new OllamaDreamGenerator({ baseUrl: 'http://localhost:11434' })).not.toThrow();
    });

    it('accepts IPv6 loopback ::1', () => {
      expect(() => new OllamaDreamGenerator({ baseUrl: 'http://[::1]:11434' })).not.toThrow();
    });

    it('REJECTS a remote host (throws)', () => {
      expect(() => new OllamaDreamGenerator({ baseUrl: 'http://192.168.1.50:11434' })).toThrow(
        /non-local/i,
      );
    });

    it('REJECTS a public hostname (throws)', () => {
      expect(() => new OllamaDreamGenerator({ baseUrl: 'https://ollama.example.com' })).toThrow(
        /non-local/i,
      );
    });

    it('REJECTS a malformed URL (fail closed)', () => {
      expect(() => new OllamaDreamGenerator({ baseUrl: 'not a url' })).toThrow(/invalid/i);
    });

    it('reads OLLAMA_BASE_URL from env and rejects a remote value', () => {
      process.env.OLLAMA_BASE_URL = 'http://10.0.0.5:11434';
      expect(() => new OllamaDreamGenerator()).toThrow(/non-local/i);
    });
  });

  describe('generate', () => {
    it('returns the trimmed response string on a mocked OK fetch', async () => {
      globalThis.fetch = mockFetchOk({ response: '  a quiet dream  ' }) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      expect(await gen.generate('seed')).toBe('a quiet dream');
    });

    it('calls /api/generate with think:false, stream:false, low temperature', async () => {
      const fetchMock = mockFetchOk({ response: 'ok' });
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      await gen.generate('seed');

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:11434/api/generate',
        expect.objectContaining({ method: 'POST' }),
      );
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.stream).toBe(false);
      expect(body.think).toBe(false);
      expect(body.options.temperature).toBeLessThanOrEqual(0.5);
      expect(body.prompt).toBe('seed');
    });

    it('respects FORGEFRAME_DREAM_MODEL for the model tag', async () => {
      process.env.FORGEFRAME_DREAM_MODEL = 'qwen3.5:27b';
      const fetchMock = mockFetchOk({ response: 'ok' });
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      await gen.generate('seed');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.model).toBe('qwen3.5:27b');
    });

    it('defaults to qwen3:8b when no model is configured', async () => {
      const gen = new OllamaDreamGenerator();
      expect(gen.model).toBe('qwen3:8b');
    });

    it('strips <think> blocks from the response', async () => {
      globalThis.fetch = mockFetchOk({
        response: '<think>plan the imagery</think>The garden folded inward.',
      }) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      expect(await gen.generate('seed')).toBe('The garden folded inward.');
    });

    it('returns null (never throws) when fetch rejects', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      await expect(gen.generate('seed')).resolves.toBeNull();
    });

    it('returns null on a non-OK response (model missing / 404)', async () => {
      globalThis.fetch = mockFetchOk({}, 404) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      expect(await gen.generate('seed')).toBeNull();
    });

    it('returns null on bad JSON', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('Unexpected token');
        },
      }) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      expect(await gen.generate('seed')).toBeNull();
    });

    it('returns null when response is missing or empty after stripping', async () => {
      globalThis.fetch = mockFetchOk({ response: '<think>only thinking</think>' }) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator();
      expect(await gen.generate('seed')).toBeNull();
    });

    it('returns null (never throws) on timeout / abort', async () => {
      globalThis.fetch = vi.fn().mockImplementation((_url, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          const signal = init.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }) as unknown as typeof fetch;
      const gen = new OllamaDreamGenerator({ timeoutMs: 5 });
      await expect(gen.generate('seed')).resolves.toBeNull();
    });
  });
});

describe('createDreamGeneratorFromEnv', () => {
  const savedModel = process.env.FORGEFRAME_DREAM_MODEL;
  const savedBaseUrl = process.env.OLLAMA_BASE_URL;

  afterEach(() => {
    if (savedModel === undefined) delete process.env.FORGEFRAME_DREAM_MODEL;
    else process.env.FORGEFRAME_DREAM_MODEL = savedModel;
    if (savedBaseUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = savedBaseUrl;
  });

  beforeEach(() => {
    delete process.env.FORGEFRAME_DREAM_MODEL;
    delete process.env.OLLAMA_BASE_URL;
  });

  it('returns a generator when FORGEFRAME_DREAM_MODEL is unset (default model)', () => {
    const gen = createDreamGeneratorFromEnv();
    expect(gen).toBeInstanceOf(OllamaDreamGenerator);
    expect((gen as OllamaDreamGenerator).model).toBe('qwen3:8b');
  });

  it('returns null when FORGEFRAME_DREAM_MODEL=off', () => {
    process.env.FORGEFRAME_DREAM_MODEL = 'off';
    expect(createDreamGeneratorFromEnv()).toBeNull();
  });

  it('returns null when FORGEFRAME_DREAM_MODEL=none', () => {
    process.env.FORGEFRAME_DREAM_MODEL = 'none';
    expect(createDreamGeneratorFromEnv()).toBeNull();
  });

  it('returns null when FORGEFRAME_DREAM_MODEL is empty/whitespace', () => {
    process.env.FORGEFRAME_DREAM_MODEL = '   ';
    expect(createDreamGeneratorFromEnv()).toBeNull();
  });

  it('honors an explicit model override', () => {
    process.env.FORGEFRAME_DREAM_MODEL = 'qwen3.5:27b';
    const gen = createDreamGeneratorFromEnv() as OllamaDreamGenerator;
    expect(gen.model).toBe('qwen3.5:27b');
  });
});

describe('isLoopbackHost', () => {
  it('accepts loopback forms', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
      expect(isLoopbackHost(h)).toBe(true);
    }
  });
  it('rejects non-loopback forms', () => {
    for (const h of ['192.168.1.5', '10.0.0.1', 'ollama.example.com', '0.0.0.0', '128.0.0.1']) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });
});

describe('stripThinkBlocks', () => {
  it('removes a closed think block', () => {
    expect(stripThinkBlocks('<think>x</think>hello')).toBe('hello');
  });
  it('removes a dangling unclosed think block', () => {
    expect(stripThinkBlocks('before<think>never closed')).toBe('before');
  });
  it('leaves plain text untouched', () => {
    expect(stripThinkBlocks('just words')).toBe('just words');
  });
});
