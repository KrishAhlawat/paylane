import {
  FaultInjector,
  InjectedFault,
  faultInjectorFromEnv,
  parseFaults,
} from "./fault-injector";

describe("parseFaults", () => {
  it("reads error and delay rules", () => {
    expect(
      parseFaults("bank.response:error:0.1, webhook.send:delay:1:200"),
    ).toEqual([
      { point: "bank.response", mode: "error", rate: 0.1 },
      { point: "webhook.send", mode: "delay", rate: 1, delayMs: 200 },
    ]);
  });

  it("treats an empty value as no faults", () => {
    expect(parseFaults("")).toEqual([]);
  });

  it.each([
    "bank.typo:error:1",
    "bank.request:explode:1",
    "bank.request:error:0",
    "bank.request:error:2",
    "bank.request:error",
    "bank.request:error:1:50",
    "bank.request:delay:1",
    "bank.request:delay:1:50:9",
  ])("rejects %s", (spec) => {
    expect(() => parseFaults(spec)).toThrow(/Invalid fault/);
  });
});

describe("FaultInjector", () => {
  it("does nothing without rules", async () => {
    await expect(
      new FaultInjector().hit("bank.request"),
    ).resolves.toBeUndefined();
  });

  it("throws only at the configured point", async () => {
    const faults = new FaultInjector(parseFaults("bank.request:error:1"));
    await expect(faults.hit("bank.request")).rejects.toThrow(InjectedFault);
    await expect(faults.hit("bank.response")).resolves.toBeUndefined();
  });

  it("fires according to the rate", async () => {
    let roll = 0.5;
    const faults = new FaultInjector(
      parseFaults("bank.request:error:0.5"),
      () => roll,
    );
    await expect(faults.hit("bank.request")).resolves.toBeUndefined();
    roll = 0.49;
    await expect(faults.hit("bank.request")).rejects.toThrow(InjectedFault);
  });

  it("waits on a delay rule", async () => {
    jest.useFakeTimers();
    const faults = new FaultInjector(parseFaults("bank.request:delay:1:100"));
    let done = false;
    const hit = faults.hit("bank.request").then(() => (done = true));

    await jest.advanceTimersByTimeAsync(99);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await hit;
    expect(done).toBe(true);
    jest.useRealTimers();
  });

  it("can be disarmed", async () => {
    const faults = new FaultInjector(parseFaults("bank.request:error:1"));
    faults.set([]);
    await expect(faults.hit("bank.request")).resolves.toBeUndefined();
  });
});

describe("faultInjectorFromEnv", () => {
  it("refuses to run faults in production", () => {
    expect(() =>
      faultInjectorFromEnv({
        NODE_ENV: "production",
        FAULTS: "bank.request:error:1",
      }),
    ).toThrow(/production/);
  });

  it("allows production without faults", () => {
    expect(() =>
      faultInjectorFromEnv({ NODE_ENV: "production" }),
    ).not.toThrow();
  });
});