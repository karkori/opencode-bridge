import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";

function collectingLogger(level: "error" | "warn" | "info" | "debug" = "info") {
  const lines: string[] = [];
  const logger = createLogger({ level, write: (line) => lines.push(line) });
  return { lines, logger };
}

describe("createLogger metadata safety", () => {
  it("serializes circular object references as [Circular] without throwing", () => {
    const { lines, logger } = collectingLogger();
    const meta: Record<string, unknown> = { name: "root" };
    meta["self"] = meta;
    meta["nested"] = { parent: meta };

    expect(() => logger.info("circular metadata", meta)).not.toThrow();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("circular metadata");
    expect(lines[0]).toContain('"name":"root"');
    expect(lines[0]).toContain("[Circular]");
  });

  it("serializes circular arrays as [Circular] without throwing", () => {
    const { lines, logger } = collectingLogger();
    const list: unknown[] = [];
    list.push(list);
    list.push("tail");

    expect(() => logger.warn("circular array", { list })).not.toThrow();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[Circular]");
    expect(lines[0]).toContain('"tail"');
  });

  it("converts BigInt values to strings instead of throwing", () => {
    const { lines, logger } = collectingLogger();
    const meta = {
      count: 9_007_199_254_740_993n,
      nested: { limits: [1n, 2n] },
    };

    expect(() => logger.info("bigint metadata", meta)).not.toThrow();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"count":"9007199254740993"');
    expect(lines[0]).toContain('"limits":["1","2"]');
  });

  it("never throws even when metadata accessors throw (catch/uncaughtException safety)", () => {
    const { lines, logger } = collectingLogger("error");
    const meta = Object.defineProperty({}, "explode", {
      enumerable: true,
      get() {
        throw new Error("accessor blew up");
      },
    }) as Record<string, unknown>;

    expect(() => logger.error("logging must survive", meta)).not.toThrow();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[ERROR]");
    expect(lines[0]).toContain("[log entry could not be serialized]");
  });

  it("keeps ordinary metadata JSON-serializable and redacts sensitive keys", () => {
    const { lines, logger } = collectingLogger();
    logger.info("normal metadata", {
      session_id: "ses_test123",
      count: 42,
      password: "raw-password",
    });

    expect(lines).toHaveLength(1);
    const suffix = lines[0]?.slice(lines[0].indexOf("{"));
    expect(suffix).toBeDefined();
    const parsed = JSON.parse(suffix ?? "{}") as Record<string, unknown>;
    expect(parsed["session_id"]).toBe("ses_test123");
    expect(parsed["count"]).toBe(42);
    expect(parsed["password"]).toBe("[REDACTED]");
  });
});
