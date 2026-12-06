import { signWebhook, verifyWebhook } from "./sign";

describe("webhook signing", () => {
  const secret = "whsec_test";
  const body = '{"id":"evt_1"}';

  it("round-trips", () => {
    const header = signWebhook(secret, body, 1_000);
    expect(header).toMatch(/^t=1000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook(secret, body, header, 300, 1_000)).toBe(true);
  });

  it("rejects a wrong secret or a tampered body", () => {
    const header = signWebhook(secret, body, 1_000);
    expect(verifyWebhook("other", body, header, 300, 1_000)).toBe(false);
    expect(verifyWebhook(secret, body + " ", header, 300, 1_000)).toBe(false);
  });

  it("rejects stale timestamps", () => {
    const header = signWebhook(secret, body, 1_000);
    expect(verifyWebhook(secret, body, header, 300, 1_301)).toBe(false);
  });

  it("rejects garbage headers", () => {
    expect(verifyWebhook(secret, body, "nonsense", 300, 1_000)).toBe(false);
  });
});