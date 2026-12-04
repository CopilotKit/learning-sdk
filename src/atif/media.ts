import { hash } from "fast-sha256";
import type { AtifContentPart, AtifMediaType, AtifTrajectory } from "./schema.js";
import { ATIF_MAX_INPUT_BYTES, ATIF_MAX_MEDIA, pathKey } from "./schema.js";

export const sha256 = (bytes: Uint8Array) =>
  Array.from(hash(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export function referencedMedia(trajectory: AtifTrajectory) {
  const media = new Map<string, AtifMediaType>();
  const keys = new Set<string>();
  const add = (content: string | AtifContentPart[] | null | undefined) => {
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (part.type === "text") continue;
      const { path, media_type } = part.source;
      const type = media.get(path);
      const key = pathKey(path);
      if ((type && type !== media_type) || (!type && keys.has(key))) {
        throw new TypeError("Conflicting ATIF media paths or types.");
      }
      media.set(path, media_type);
      keys.add(key);
      if (media.size > ATIF_MAX_MEDIA) throw new TypeError("Too many ATIF media attachments.");
    }
  };
  const visit = (document: AtifTrajectory) => {
    for (const step of document.steps) {
      add(step.message);
      for (const result of step.observation?.results ?? []) add(result.content);
    }
    for (const subagent of document.subagent_trajectories ?? []) visit(subagent);
  };
  visit(trajectory);
  return media;
}

export function verifyMediaType(bytes: Uint8Array, mediaType: AtifMediaType) {
  const prefix = (...magic: number[]) => magic.every((byte, index) => byte === bytes[index]);
  const ascii = (value: string, offset = 0) =>
    Array.from(value).every((char, index) => char.charCodeAt(0) === bytes[index + offset]);
  const second = bytes[1] ?? 0;
  const mpegFrame = bytes[0] === 0xff && (second & 0xe0) === 0xe0;
  const matches = {
    "image/png": prefix(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    "image/jpeg": prefix(0xff, 0xd8, 0xff),
    "image/gif": ascii("GIF87a") || ascii("GIF89a"),
    "image/webp": ascii("RIFF") && ascii("WEBP", 8),
    "audio/wav": ascii("RIFF") && ascii("WAVE", 8),
    "audio/mpeg": ascii("ID3") || (mpegFrame && (second & 0x06) !== 0),
    "audio/mp4": ascii("ftyp", 4),
    "audio/aac": mpegFrame && (second & 0xf6) === 0xf0,
    "audio/ogg": ascii("OggS"),
    "audio/flac": ascii("fLaC"),
    "audio/webm": prefix(0x1a, 0x45, 0xdf, 0xa3),
    "audio/aiff": ascii("FORM") && (ascii("AIFF", 8) || ascii("AIFC", 8)),
  };
  if (!matches[mediaType]) throw new TypeError("ATIF attachment does not match its media type.");
}

export function fromBase64(value: string) {
  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    throw new TypeError("ATIF attachment must be base64 encoded.");
  }
  // The wire form is canonical padded base64.
  if (!decoded.length || btoa(decoded) !== value) {
    throw new TypeError("ATIF attachment must be base64 encoded.");
  }
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < bytes.length; index++) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}

export function toBase64(bytes: Uint8Array) {
  const chunkSize = 0x4000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return btoa(chunks.join(""));
}

export function verifyBundleMedia(trajectory: AtifTrajectory, media: Record<string, string>) {
  const references = referencedMedia(trajectory);
  const attachments = new Map<string, { mediaType: AtifMediaType; bytes: Uint8Array }>();
  let total = 0;
  for (const [path, content] of Object.entries(media)) {
    const mediaType = references.get(path);
    if (!mediaType) throw new TypeError("ATIF bundle contains an unreferenced attachment.");
    if (total + Math.floor((content.length / 4) * 3) > ATIF_MAX_INPUT_BYTES + 2) {
      throw new TypeError("ATIF bundle is too large.");
    }
    const bytes = fromBase64(content);
    total += bytes.length;
    if (total > ATIF_MAX_INPUT_BYTES) throw new TypeError("ATIF bundle is too large.");
    verifyMediaType(bytes, mediaType);
    attachments.set(path, { mediaType, bytes });
  }
  if (attachments.size !== references.size) throw new TypeError("An ATIF attachment is missing.");
  return attachments;
}
