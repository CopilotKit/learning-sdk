import { serverEndpoint } from "./endpoint.js";
import { LearningError } from "./errors.js";

/**
 * A capture token is `v1.<payload>.<signature>`, both parts base64url. The payload says where
 * the browser connects and with which one-use join token. The signature is an HMAC-SHA256 under a
 * key derived from the Project key, so only the server that minted a token can resume its
 * Trajectory. The browser reads the payload and never checks the signature.
 */
export interface CaptureTokenPayload {
  /** The one-use gateway join token Intelligence issued. */
  joinToken: string;
  /** The gateway's browser socket endpoint, for example wss://realtime.example/client. */
  socketUrl: string;
  trajectoryId: string;
  /** Binds a resume token to the same setup test without passing the test ID to the browser. */
  setupTestDigest?: string;
  /** A change in authorized live evidence membership starts a new Trajectory. */
  membershipDigest?: string;
  /** A keyed digest of the user ID, so a token cannot resume another user's Trajectory. */
  user: string;
  /** Milliseconds since the epoch. */
  issuedAt: number;
  /** The join token is refused after this time, in milliseconds since the epoch. */
  expiresAt: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_TOKEN_LENGTH = 8192;

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/u.test(text)) throw new Error("not base64url");
  const binary = atob(text.replace(/-/gu, "+").replace(/_/gu, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const invalidToken = () =>
  new LearningError("INVALID_ARGUMENT", { detail: "The capture token is invalid." });

/** Reads a token's payload without checking its signature. Throws INVALID_ARGUMENT. */
export function decodeCaptureToken(token: unknown): CaptureTokenPayload {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) throw invalidToken();
  const [version, payload, signature, extra] = token.split(".");
  if (version !== "v1" || !payload || !signature || extra !== undefined) throw invalidToken();
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(fromBase64Url(payload)));
  } catch {
    throw invalidToken();
  }
  const parsed = value as Partial<CaptureTokenPayload> | null;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.joinToken !== "string" ||
    !/^[\x21-\x7e]{1,4096}$/u.test(parsed.joinToken) ||
    typeof parsed.socketUrl !== "string" ||
    serverEndpoint(parsed.socketUrl, "wss:") === undefined ||
    typeof parsed.trajectoryId !== "string" ||
    !/^[\x21-\x7e]{1,128}$/u.test(parsed.trajectoryId) ||
    (parsed.setupTestDigest !== undefined &&
      (typeof parsed.setupTestDigest !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/u.test(parsed.setupTestDigest))) ||
    (parsed.membershipDigest !== undefined &&
      (typeof parsed.membershipDigest !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/u.test(parsed.membershipDigest))) ||
    typeof parsed.user !== "string" ||
    !Number.isSafeInteger(parsed.issuedAt) ||
    !Number.isSafeInteger(parsed.expiresAt)
  )
    throw invalidToken();
  return parsed as CaptureTokenPayload;
}

async function signingKey(secret: string): Promise<CryptoKey> {
  // Derive a purpose-bound key so the signature never exposes or reuses the Project key itself.
  const root = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign(
    "HMAC",
    root,
    encoder.encode("learning-sdk capture token v1"),
  );
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** Signs capture tokens and checks tokens this signer minted. */
export function createCaptureTokenSigner(secret: string) {
  let key: Promise<CryptoKey> | undefined;
  const getKey = () => {
    key ??= signingKey(secret);
    return key;
  };
  const userDigest = async (userId: string) =>
    toBase64Url(
      new Uint8Array(
        await crypto.subtle.sign("HMAC", await getKey(), encoder.encode(`user:${userId}`)),
      ).slice(0, 16),
    );
  return {
    userDigest,
    async sign(payload: CaptureTokenPayload): Promise<string> {
      const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
      const signature = await crypto.subtle.sign(
        "HMAC",
        await getKey(),
        encoder.encode(`v1.${body}`),
      );
      return `v1.${body}.${toBase64Url(new Uint8Array(signature))}`;
    },
    /** The payload of a token this signer minted for `userId`, or undefined for any other. */
    async verify(token: unknown, userId: string): Promise<CaptureTokenPayload | undefined> {
      let payload: CaptureTokenPayload;
      try {
        payload = decodeCaptureToken(token);
      } catch {
        return undefined;
      }
      const [version, body, signature] = (token as string).split(".") as [string, string, string];
      let signatureBytes: Uint8Array<ArrayBuffer>;
      try {
        signatureBytes = fromBase64Url(signature);
      } catch {
        return undefined;
      }
      const valid = await crypto.subtle.verify(
        "HMAC",
        await getKey(),
        signatureBytes,
        encoder.encode(`${version}.${body}`),
      );
      if (!valid || payload.user !== (await userDigest(userId))) return undefined;
      return payload;
    },
  };
}
