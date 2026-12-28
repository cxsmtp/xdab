// The shared code is kept free of browser and Node types; the tests only need these two.
declare const console: { log(...args: unknown[]): void };
declare function setTimeout(fn: () => void, ms?: number): unknown;
