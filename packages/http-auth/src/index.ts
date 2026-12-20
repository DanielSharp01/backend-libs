import { authenticationRequired, invalidSession } from "./auth";
import { malformedBearerHeader } from "./bearer";
import { oauthDenied, oauthFailed } from "./oauth-callback";

export const authErrors = [authenticationRequired, invalidSession, malformedBearerHeader, oauthDenied, oauthFailed] as const;

export { authentication, AuthenticationRequired } from "./auth";
export { bearerTokenScheme, MalformedBearerHeader } from "./bearer";
export type { BearerTokenSchemeOptions } from "./bearer";
export { cookieScheme } from "./cookie";
export type { CookieSchemeOptions } from "./cookie";
export { oauthCallback } from "./oauth-callback";
export type { OAuthCallbackOptions, OAuthCallbackPkce } from "./oauth-callback";
