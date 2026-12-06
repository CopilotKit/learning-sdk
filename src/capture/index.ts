import { type CaptureOptions, createCapture } from "./client.js";
import { type CaptureGrantOptions, fetchCaptureGrant } from "./transport.js";

export { LearningError, type LearningErrorCode } from "../errors.js";
export type { CollectorBatch } from "./batch.js";
export type { CaptureFinish, CaptureOptions, TrajectoryCapture } from "./client.js";
export { type CaptureGrant, type CaptureGrantOptions, fetchCaptureGrant } from "./transport.js";
export type TrajectoryCaptureOptions =
  | CaptureOptions
  | (CaptureGrantOptions & { trajectoryId?: string });

/** Creates a capture without starting I/O. Start it before emitting, then await finish(). */
export function createTrajectoryCapture(options: TrajectoryCaptureOptions) {
  return createCapture(
    "connect" in options
      ? options
      : {
          trajectoryId: options.trajectoryId,
          connect: (id, signal) => fetchCaptureGrant(options, id, signal),
        },
  );
}
