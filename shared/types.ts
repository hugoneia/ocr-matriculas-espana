/**
 * Unified type exports
 * Import shared types from this single entry point.
 */

export type * from "../drizzle/schema";
export * from "./_core/errors";

// Tipos compartidos de la app (una sola definición; ver lib/).
export type { NotificationRule } from "../lib/notification-rules";
export type { StoredDetection } from "../lib/stored-detections";
export type { DetectionRecordIdentity } from "../lib/record-key";
