/**
 * Minimal runtime polyfills for the Node versions declared in `engines.node`
 * (`>=20`). Node 22+ ships `Promise.withResolvers`; Node 20 does not, but
 * `@opencode/client` uses it for SSE streams.
 */

export interface PromiseWithResolvers<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

interface PromiseConstructorWithResolvers extends PromiseConstructor {
  withResolvers?: <T>() => PromiseWithResolvers<T>;
}

/** Standards-compliant `Promise.withResolvers` implementation. */
export function createPromiseWithResolvers<T>(): PromiseWithResolvers<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * Installs the polyfill only when the runtime lacks a native implementation.
 * The property is defined non-enumerably so feature-detection loops and
 * `Object.keys(Promise)` keep their standard shape.
 */
export function installPromiseWithResolversPolyfill(target: PromiseConstructor = Promise): void {
  const promiseConstructor = target as PromiseConstructorWithResolvers;
  if (typeof promiseConstructor.withResolvers === "function") return;

  Object.defineProperty(promiseConstructor, "withResolvers", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: function withResolvers<T>(): PromiseWithResolvers<T> {
      return createPromiseWithResolvers<T>();
    },
  });
}

installPromiseWithResolversPolyfill();
