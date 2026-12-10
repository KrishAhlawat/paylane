/** Places in the code where a failure can be injected. */
export const FAULT_POINTS = [
  "bank.request", // the bank never hears about the payment
  "bank.response", // the bank decides, but the answer is lost
  "create.commit", // dies before phase 3 commits
  "capture.commit", // dies before the capture commits
  "refund.commit", // dies before the refund commits
  "webhook.send", // the merchant cannot be reached
  "webhook.ack", // delivered, but dies before saving that
] as const;

export type FaultPoint = (typeof FAULT_POINTS)[number];

export interface FaultRule {
  point: FaultPoint;
  mode: "error" | "delay";
  /** Chance of firing on each hit, above 0 and at most 1. */
  rate: number;
  /** How long a delay lasts. */
  delayMs?: number;
}

export class InjectedFault extends Error {
  constructor(readonly point: FaultPoint) {
    super(`injected fault at ${point}`);
    this.name = "InjectedFault";
  }
}

/** Parses "point:mode:rate[:delayMs]" entries separated by commas. */
export function parseFaults(spec: string): FaultRule[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [point, mode, rate, delayMs, ...extra] = entry.split(":");
      const fail = (why: string) =>
        new Error(`Invalid fault "${entry}": ${why}`);

      if (!(FAULT_POINTS as readonly string[]).includes(point)) {
        throw fail(`unknown point, use one of ${FAULT_POINTS.join(", ")}`);
      }
      if (mode !== "error" && mode !== "delay") {
        throw fail("mode must be error or delay");
      }
      const r = Number(rate);
      if (!(r > 0 && r <= 1)) throw fail("rate must be above 0 and at most 1");
      if (extra.length > 0) throw fail("too many parts");

      if (mode === "error") {
        if (delayMs !== undefined) throw fail("error takes no delay");
        return { point: point as FaultPoint, mode, rate: r };
      }
      const ms = Number(delayMs);
      if (!(Number.isInteger(ms) && ms > 0)) {
        throw fail("delay needs a positive whole number of milliseconds");
      }
      return { point: point as FaultPoint, mode, rate: r, delayMs: ms };
    });
}

/** Does nothing unless given rules. */
export class FaultInjector {
  constructor(
    private rules: FaultRule[] = [],
    private readonly rng: () => number = Math.random,
  ) {}

  /** Replaces the active rules, so a test can arm and disarm faults. */
  set(rules: FaultRule[]): void {
    this.rules = rules;
  }

  /** Call at a fault point. May wait, throw InjectedFault, or do nothing. */
  async hit(point: FaultPoint): Promise<void> {
    for (const rule of this.rules) {
      if (rule.point !== point || this.rng() >= rule.rate) continue;
      if (rule.mode === "error") throw new InjectedFault(point);
      await new Promise((resolve) => setTimeout(resolve, rule.delayMs));
    }
  }
}

export function faultInjectorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): FaultInjector {
  const rules = parseFaults(env.FAULTS ?? "");
  // The public deployment must never be able to break itself.
  if (rules.length > 0 && env.NODE_ENV === "production") {
    throw new Error("FAULTS cannot be set when NODE_ENV is production");
  }
  return new FaultInjector(rules);
}