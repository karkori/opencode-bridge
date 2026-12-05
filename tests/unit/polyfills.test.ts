import { describe, expect, it } from "vitest";
import {
  createPromiseWithResolvers,
  installPromiseWithResolversPolyfill,
  type PromiseWithResolvers,
} from "../../src/polyfills.js";

type PromiseConstructorWithResolvers = PromiseConstructor & {
  withResolvers?: <T>() => PromiseWithResolvers<T>;
};

describe("Promise.withResolvers polyfill", () => {
  it("creates a clean { promise, resolve, reject } pair", async () => {
    const fulfilled = createPromiseWithResolvers<number>();
    expect(fulfilled.promise).toBeInstanceOf(Promise);
    expect(typeof fulfilled.resolve).toBe("function");
    expect(typeof fulfilled.reject).toBe("function");
    fulfilled.resolve(42);
    await expect(fulfilled.promise).resolves.toBe(42);

    const rejected = createPromiseWithResolvers<string>();
    const reason = new Error("expected rejection");
    rejected.reject(reason);
    await expect(rejected.promise).rejects.toBe(reason);
  });

  it("installs a non-enumerable polyfill when Promise.withResolvers is absent", async () => {
    const promiseConstructor: PromiseConstructorWithResolvers = Promise;
    const original = Object.getOwnPropertyDescriptor(Promise, "withResolvers");
    try {
      Object.defineProperty(promiseConstructor, "withResolvers", {
        configurable: true,
        enumerable: false,
        writable: true,
        value: undefined,
      });
      expect(typeof promiseConstructor.withResolvers).toBe("undefined");

      installPromiseWithResolversPolyfill();

      const withResolvers = promiseConstructor.withResolvers;
      expect(typeof withResolvers).toBe("function");
      if (withResolvers === undefined) {
        throw new Error("Promise.withResolvers was not installed");
      }

      const { promise, resolve } = withResolvers<number>();
      resolve(7);
      await expect(promise).resolves.toBe(7);

      const rejected = withResolvers<string>();
      const reason = new Error("polyfill rejection");
      rejected.reject(reason);
      await expect(rejected.promise).rejects.toBe(reason);

      expect(Object.getOwnPropertyDescriptor(Promise, "withResolvers")?.enumerable).toBe(false);
    } finally {
      if (original !== undefined) {
        Object.defineProperty(Promise, "withResolvers", original);
      } else {
        delete promiseConstructor.withResolvers;
      }
    }
  });

  it("never replaces an existing native implementation", () => {
    const promiseConstructor: PromiseConstructorWithResolvers = Promise;
    const original = Object.getOwnPropertyDescriptor(Promise, "withResolvers");
    const sentinel = <T>(): PromiseWithResolvers<T> => createPromiseWithResolvers<T>();
    try {
      Object.defineProperty(promiseConstructor, "withResolvers", {
        configurable: true,
        enumerable: false,
        writable: true,
        value: sentinel,
      });

      installPromiseWithResolversPolyfill();

      expect(promiseConstructor.withResolvers).toBe(sentinel);
    } finally {
      if (original !== undefined) {
        Object.defineProperty(Promise, "withResolvers", original);
      } else {
        delete promiseConstructor.withResolvers;
      }
    }
  });
});
