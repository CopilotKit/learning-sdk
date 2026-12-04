import { unzipSync, zipSync } from "fflate";
import { z } from "zod";
import { referencedMedia, sha256, toBase64, verifyBundleMedia, verifyMediaType } from "./media.js";
import {
  ATIF_MAX_INPUT_BYTES,
  ATIF_MAX_MEDIA,
  type AtifBundle,
  AtifBundleSchema,
  type AtifReceipt,
  AtifReceiptSchema,
  type AtifTrajectory,
  AtifTrajectorySchema,
  AudioMediaType,
  ImageMediaType,
  MediaPath,
  pathKey,
  relativePath,
} from "./schema.js";

export type {
  AtifBundle,
  AtifContentPart,
  AtifMediaType,
  AtifReceipt,
  AtifStep,
  AtifTrajectory,
} from "./schema.js";
export {
  ATIF_MAX_INPUT_BYTES,
  AtifBundleSchema,
  AtifReceiptSchema,
  AtifTrajectorySchema,
} from "./schema.js";

const manifestName = "media-manifest.json";
const trajectoryName = "trajectory.json";
const receiptName = "receipt.json";
const resultName = "result.json";
const headers = [trajectoryName, receiptName, resultName, manifestName];
const maxJsonNodes = 300_000;
const maxArchiveEntries = 2_048;
const maxJsonDepth = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const ReceiptFile = AtifReceiptSchema.extend({ version: z.literal(1) });
const Manifest = z.strictObject({
  version: z.literal(1),
  media: z
    .array(
      z.strictObject({
        path: MediaPath,
        mediaType: z.union([ImageMediaType, AudioMediaType]),
        bytes: z.int().min(1).max(ATIF_MAX_INPUT_BYTES),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      }),
    )
    .max(ATIF_MAX_MEDIA),
});

function assertJson(value: unknown) {
  const frames: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let nodes = 0;
  let textLength = 0;
  while (frames.length) {
    const item = frames.pop();
    if (!item) break;
    const { value, depth } = item;
    if (++nodes > maxJsonNodes || depth > maxJsonDepth) {
      throw new TypeError("ATIF JSON is too complex.");
    }
    if (typeof value === "string") textLength += value.length;
    else if (typeof value === "object" && value !== null) {
      const entries = Object.entries(value);
      if (entries.length + nodes + frames.length > maxJsonNodes) {
        throw new TypeError("ATIF JSON is too complex.");
      }
      for (const [key, child] of entries) {
        textLength += key.length;
        frames.push({ value: child, depth: depth + 1 });
      }
    } else if (
      value !== undefined &&
      value !== null &&
      typeof value !== "boolean" &&
      (typeof value !== "number" || !Number.isFinite(value))
    ) {
      throw new TypeError("ATIF evidence must contain JSON data.");
    }
    // Base64 in the in-memory bundle can exceed the exchange file limit.
    if (textLength > ATIF_MAX_INPUT_BYTES * 2) throw new TypeError("ATIF evidence is too large.");
  }
}

function parseSchema<T>(schema: z.ZodType<T>, value: unknown, description: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (issue?.code === "custom") throw new TypeError(issue.message);
  throw new TypeError(`Invalid ${description}.`);
}

function jsonPart(bytes: Uint8Array) {
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    throw new TypeError("ATIF files must contain UTF-8 JSON.");
  }
}

/** Validate an ATIF document without resolving its attachments. */
export function parseAtifTrajectory(value: unknown): AtifTrajectory {
  assertJson(value);
  if (
    !value ||
    typeof value !== "object" ||
    !("schema_version" in value) ||
    value.schema_version !== "ATIF-v1.8"
  ) {
    throw new TypeError("Expected an ATIF-v1.8 trajectory.");
  }
  const trajectory = parseSchema(AtifTrajectorySchema, value, "ATIF trajectory");
  referencedMedia(trajectory);
  return trajectory;
}

function validateBundle(value: unknown) {
  assertJson(value);
  const bundle = parseSchema(AtifBundleSchema, value, "ATIF bundle");
  const attachments = verifyBundleMedia(bundle.trajectory, bundle.media);
  return { bundle, attachments };
}

/** Validate the in-memory form, including correspondence and media headers. */
export function parseAtifBundle(value: unknown): AtifBundle {
  return validateBundle(value).bundle;
}

function externalReferences(trajectory: AtifTrajectory): boolean {
  return Boolean(
    trajectory.continued_trajectory_ref ||
      trajectory.steps.some((step) =>
        step.observation?.results.some((result) =>
          result.subagent_trajectory_ref?.some(
            (ref) =>
              ref.trajectory_path &&
              !trajectory.subagent_trajectories?.some(
                (child) => child.trajectory_id === ref.trajectory_id,
              ),
          ),
        ),
      ) ||
      trajectory.subagent_trajectories?.some(externalReferences),
  );
}

function externalReceipt(trajectory: AtifTrajectory, bytes: Uint8Array): AtifReceipt {
  return {
    source: {
      kind: "external",
      digest: sha256(bytes),
      ...(trajectory.trajectory_id ? { id: trajectory.trajectory_id } : {}),
      ...(trajectory.session_id ? { runId: trajectory.session_id } : {}),
    },
    partial: false,
    gaps: [],
    steps: [],
    omissions: [],
  };
}

function addReferenceGap(trajectory: AtifTrajectory, receipt: AtifReceipt): AtifReceipt {
  if (!externalReferences(trajectory)) return receipt;
  const unresolved = "unresolved_trajectory_reference";
  return {
    ...receipt,
    partial: true,
    gaps: receipt.gaps.includes(unresolved) ? receipt.gaps : [...receipt.gaps, unresolved],
  };
}

type ArchiveBudget = { remaining: number };
function readArchive(bytes: Uint8Array, selected: ReadonlySet<string>, budget: ArchiveBudget) {
  const seen = new Set<string>();
  const lengths = new Map<string, number>();
  let totalCompressed = 0;
  const files = unzipSync(bytes, {
    filter({ name, size, originalSize, compression }) {
      const path = name.endsWith("/") ? name.slice(0, -1) : name;
      const key = pathKey(path);
      if (!relativePath(path)) throw new TypeError("Use relative file paths inside the ATIF ZIP.");
      if (seen.has(key)) throw new TypeError("ATIF ZIP has duplicate file paths.");
      seen.add(key);
      if (seen.size > maxArchiveEntries) throw new TypeError("ATIF ZIP contains too many files.");
      totalCompressed += size;
      if (totalCompressed > bytes.length) throw new TypeError("Invalid ATIF ZIP entry lengths.");
      if (!selected.has(name)) return false;
      if (compression !== 0 && compression !== 8)
        throw new TypeError("Unsupported ATIF ZIP compression.");
      budget.remaining -= originalSize;
      if (budget.remaining < 0) throw new TypeError("Expanded ATIF ZIP is too large.");
      lengths.set(name, originalSize);
      return true;
    },
  });
  for (const [name, length] of lengths) {
    if (files[name]?.length !== length) throw new TypeError("Invalid expanded ATIF file length.");
  }
  return files;
}

function readReceipt(bytes: Uint8Array): AtifReceipt {
  const value = jsonPart(bytes);
  assertJson(value);
  const { version: _version, ...receipt } = parseSchema(ReceiptFile, value, "ATIF receipt");
  return receipt;
}

function readZip(bytes: Uint8Array): AtifBundle {
  const budget = { remaining: ATIF_MAX_INPUT_BYTES };
  const files = readArchive(bytes, new Set(headers), budget);
  const document = files[trajectoryName];
  if (!document) throw new TypeError("ATIF ZIP must contain trajectory.json.");
  const trajectory = parseAtifTrajectory(jsonPart(document));
  const references = referencedMedia(trajectory);
  const manifestValue = files[manifestName] ? jsonPart(files[manifestName]) : undefined;
  assertJson(manifestValue);
  const manifest =
    manifestValue === undefined
      ? undefined
      : parseSchema(Manifest, manifestValue, "ATIF media manifest");
  const declared = new Map(manifest?.media.map((item) => [item.path, item]));
  if (manifest && (declared.size !== references.size || declared.size !== manifest.media.length)) {
    throw new TypeError("ATIF media manifest does not match the referenced attachments.");
  }
  const media = references.size ? readArchive(bytes, new Set(references.keys()), budget) : {};
  const attachments: Record<string, string> = {};
  for (const [path, mediaType] of references) {
    const content = media[path];
    if (!Object.hasOwn(media, path) || !content)
      throw new TypeError("An ATIF attachment is missing.");
    const record = declared.get(path);
    if (
      manifest &&
      (!record || record.mediaType !== mediaType || record.bytes !== content.length)
    ) {
      throw new TypeError("ATIF media manifest does not match the attachment.");
    }
    if (record && record.sha256 !== sha256(content)) {
      throw new TypeError("ATIF attachment digest does not match the manifest.");
    }
    verifyMediaType(content, mediaType);
    attachments[path] = toBase64(content);
  }
  const bundle = parseAtifBundle({
    trajectory,
    receipt: files[receiptName]
      ? readReceipt(files[receiptName])
      : externalReceipt(trajectory, bytes),
    media: attachments,
    ...(files[resultName] ? { verifier: jsonPart(files[resultName]) } : {}),
  });
  return { ...bundle, receipt: addReferenceGap(bundle.trajectory, bundle.receipt) };
}

/** Read a single-run ATIF JSON file or an ATIF ZIP from local bytes. */
export function ingestAtif(bytes: Uint8Array): AtifBundle {
  if (bytes.length > ATIF_MAX_INPUT_BYTES) throw new TypeError("ATIF input is too large.");
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try {
      return readZip(bytes);
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError("Invalid ATIF ZIP.");
    }
  }
  const trajectory = parseAtifTrajectory(jsonPart(bytes));
  const receipt = addReferenceGap(trajectory, externalReceipt(trajectory, bytes));
  return parseAtifBundle({ trajectory, receipt, media: {} });
}

function omitReasoning(document: AtifTrajectory, omissions: Map<string, number>) {
  const record = (kind: string) => omissions.set(kind, (omissions.get(kind) ?? 0) + 1);
  for (const step of document.steps) {
    const reasoning = step.reasoning_content;
    if (reasoning != null) {
      record("reasoning_content");
      // Cua Bench also puts the same reasoning into the message when it has no visible text.
      if (reasoning.length > 0 && step.message === reasoning) {
        step.message = "";
        record("mirrored_reasoning_message");
      }
    }
    delete step.reasoning_content;
  }
  for (const child of document.subagent_trajectories ?? []) omitReasoning(child, omissions);
}

function jsonBytes(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

/** Build a portable local archive. The ATIF document and its evidence sidecars remain separate files. */
export function exportAtif(value: AtifBundle): Uint8Array {
  const { bundle, attachments } = validateBundle(value);
  const { trajectory } = bundle;
  let receipt = addReferenceGap(trajectory, bundle.receipt);
  const removed = new Map<string, number>();
  omitReasoning(trajectory, removed);
  if (removed.size > 0) {
    const omissions = receipt.omissions.filter(({ kind, count }) => {
      const newCount = removed.get(kind);
      if (newCount === undefined) return true;
      removed.set(kind, newCount + count);
      return false;
    });
    receipt = {
      ...receipt,
      partial: true,
      omissions: [...omissions, ...Array.from(removed, ([kind, count]) => ({ kind, count }))],
    };
  }
  const files: Record<string, Uint8Array> = {
    [trajectoryName]: jsonBytes(trajectory),
    [receiptName]: jsonBytes({ ...receipt, version: 1 }),
  };
  if (bundle.verifier !== undefined) files[resultName] = jsonBytes(bundle.verifier);
  if (attachments.size) {
    const media = [];
    for (const [path, { bytes, mediaType }] of attachments) {
      files[path] = bytes;
      media.push({ path, mediaType, bytes: bytes.length, sha256: sha256(bytes) });
    }
    files[manifestName] = jsonBytes({ version: 1, media });
  }
  const total = Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0);
  if (total > ATIF_MAX_INPUT_BYTES) throw new TypeError("ATIF export is too large.");
  const zip = zipSync(files, { level: 0, mtime: new Date(1980, 0, 1) });
  if (zip.length > ATIF_MAX_INPUT_BYTES) throw new TypeError("ATIF export is too large.");
  return zip;
}
