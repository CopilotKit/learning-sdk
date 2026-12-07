/**
 * Shared building blocks for the other @learning-sdk packages. Not a stable API: it can change in
 * any release.
 */
export {
  isOversized,
  parseBoundedJson,
  readBoundedBytes,
  readBoundedJson,
} from "./bounded-json.js";
export { serverEndpoint } from "./endpoint.js";
export {
  codeFor,
  createHttp,
  type Http,
  type HttpConfig,
  type Operation,
  type Reply,
  refusal,
  type TokenSource,
} from "./http.js";
export { invalidResponse, pageRequest, parsePage, record } from "./page.js";
export {
  type CaptureTokenPayload,
  createCaptureTokenSigner,
  decodeCaptureToken,
  fromBase64Url,
  toBase64Url,
} from "./token.js";
