import { CodeChallengeMethod, OAuth2Client, type TokenPayload } from "google-auth-library";
import { OAuthError } from "./errors";
import type { OAuthProvider } from "./oauth";

export interface GoogleIdentity {
  sub: string;
  email: string | undefined;
  emailVerified: boolean | undefined;
  hostedDomain: string | undefined;
  name: string | undefined;
  givenName: string | undefined;
  familyName: string | undefined;
  picture: string | undefined;
  locale: string | undefined;
}

export interface GoogleOauthOptions {
  clientId: string;
  clientSecret: string;
  scopes?: readonly string[];
}

export interface GoogleIdTokenRequest {
  idToken: string;
  /** The nonce the app asked Google to put in the token, when it sent one. */
  nonce?: string;
}

export interface GoogleOauthProvider extends OAuthProvider<GoogleIdentity> {
  /**
   * Turns an ID token a native app got from Google into an identity, with no redirect or code exchange.
   * The app has to request it for this provider's client ID (Android's `serverClientId`).
   */
  verifyIdToken(request: GoogleIdTokenRequest): Promise<GoogleIdentity>;
}

const defaultScopes = ["openid", "email", "profile"] as const;

export function googleOauth({
  clientId,
  clientSecret,
  scopes = defaultScopes,
}: GoogleOauthOptions): GoogleOauthProvider {
  const client = new OAuth2Client(clientId, clientSecret);

  async function verifiedPayload(idToken: string, nonce: string | undefined): Promise<TokenPayload> {
    const ticket = await client.verifyIdToken({ idToken, audience: clientId });
    const payload = ticket.getPayload();
    if (!payload) {
      throw new Error("Failed to get payload from Google ID token.");
    }
    if (nonce !== undefined && payload.nonce !== nonce) {
      throw new Error("Google ID token nonce does not match the OAuth request.");
    }
    return payload;
  }

  return {
    getAuthorizationUrl(request) {
      try {
        return client.generateAuthUrl({
          redirect_uri: request.redirectUri,
          scope: [...scopes],
          state: request.state,
          ...(request.codeChallenge === undefined
            ? {}
            : {
                code_challenge: request.codeChallenge,
                code_challenge_method: CodeChallengeMethod.S256,
              }),
          ...(request.nonce === undefined ? {} : { nonce: request.nonce }),
        });
      } catch (error) {
        throw new OAuthError(error);
      }
    },
    async getIdentity(request) {
      try {
        const token = await client.getToken({
          code: request.code,
          redirect_uri: request.redirectUri,
          ...(request.codeVerifier === undefined ? {} : { codeVerifier: request.codeVerifier }),
        });
        return payloadToIdentity(await verifiedPayload(token.tokens.id_token as string, request.nonce));
      } catch (error) {
        throw new OAuthError(error);
      }
    },
    async verifyIdToken({ idToken, nonce }) {
      try {
        return payloadToIdentity(await verifiedPayload(idToken, nonce));
      } catch (error) {
        throw new OAuthError(error);
      }
    },
  };
}

function payloadToIdentity(payload: TokenPayload): GoogleIdentity {
  return {
    sub: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified,
    hostedDomain: payload.hd,
    name: payload.name,
    givenName: payload.given_name,
    familyName: payload.family_name,
    picture: payload.picture,
    locale: payload.locale,
  };
}
