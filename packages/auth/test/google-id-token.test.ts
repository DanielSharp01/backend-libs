import { generateKeyPairSync, sign } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { OAuthError } from "../src/errors";
import { googleOauth } from "../src/google";

// The real verifier runs here; only Google's published certificates are swapped for a local key.
const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
const provider = googleOauth({ clientId: "client-id", clientSecret: "client-secret" });

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function idToken(claims: object = {}, key = google.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "https://accounts.google.com",
    aud: "client-id",
    sub: "google-user",
    email: "user@example.com",
    iat: now,
    exp: now + 3600,
    ...claims,
  };
  const signed = `${encode({ alg: "RS256", kid: "local" })}.${encode(payload)}`;
  return `${signed}.${sign("RSA-SHA256", Buffer.from(signed), key).toString("base64url")}`;
}

beforeAll(() => {
  const certs = { local: google.publicKey.export({ type: "spki", format: "pem" }).toString() };
  vi.spyOn(OAuth2Client.prototype, "getFederatedSignonCertsAsync").mockResolvedValue({ certs } as never);
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("googleOauth verifyIdToken", () => {
  it("turns a token issued for this client into an identity", async () => {
    await expect(provider.verifyIdToken({ idToken: idToken() })).resolves.toMatchObject({
      sub: "google-user",
      email: "user@example.com",
    });
  });

  it("accepts the expected nonce and refuses another or none", async () => {
    await expect(provider.verifyIdToken({ idToken: idToken({ nonce: "nonce" }), nonce: "nonce" })).resolves.toMatchObject({
      sub: "google-user",
    });
    await expect(provider.verifyIdToken({ idToken: idToken({ nonce: "other" }), nonce: "nonce" })).rejects.toBeInstanceOf(OAuthError);
    await expect(provider.verifyIdToken({ idToken: idToken(), nonce: "nonce" })).rejects.toBeInstanceOf(OAuthError);
  });

  it.each([
    ["another client's token", () => idToken({ aud: "another-client" }), "Wrong recipient"],
    ["another issuer's token", () => idToken({ iss: "https://accounts.example.com" }), "Invalid issuer"],
    ["an expired token", () => idToken({ iat: 1_000_000, exp: 1_003_600 }), "Token used too late"],
    ["a token signed with another key", () => idToken({}, stranger.privateKey), "Invalid token signature"],
    ["something that isn't a token", () => "not-a-token", "Wrong number of segments"],
  ])("refuses %s", async (_name, token, reason) => {
    await expect(provider.verifyIdToken({ idToken: token() })).rejects.toMatchObject({
      code: OAuthError.code,
      cause: expect.objectContaining({ message: expect.stringContaining(reason) }),
    });
  });
});
