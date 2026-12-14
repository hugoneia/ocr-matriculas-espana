import { describe, expect, it } from "vitest";

import {
  buildEvidenceFileName,
  buildEvidenceId,
  enqueueEvidence,
  EVIDENCE_MAX_ATTEMPTS,
  markEvidenceFailed,
  nextDueEvidence,
  nextEvidenceRetryAt,
  parseEvidenceQueue,
  removeEvidence,
  serializeEvidenceQueue,
  type EvidenceQueueEntry,
} from "./evidence-queue";

function makeEntry(id: string, overrides: Partial<EvidenceQueueEntry> = {}): EvidenceQueueEntry {
  return {
    id,
    photoFileName: `evidence-${id}.jpg`,
    photoWidth: 1080,
    photoHeight: 1920,
    standardMessage: "¡1234BCD está en el registro!",
    customMessage: null,
    plate: "1234BCD",
    date: "14/12/2026",
    time: "11:34:00",
    fileName: `OCRMatriculas-1234BCD-${id}.jpg`,
    coordinates: null,
    attempts: 0,
    nextRetryAt: 0,
    createdAt: 1_000,
    ...overrides,
  };
}

describe("evidence-queue", () => {
  it("nombre de archivo único en el mismo segundo (milisegundos + contador)", () => {
    const now = new Date(2026, 11, 14, 11, 34, 5, 123);
    const first = buildEvidenceFileName("1234BCD", now, 1);
    const second = buildEvidenceFileName("1234BCD", now, 2);
    expect(first).toBe("OCRMatriculas-1234BCD-20261214113405123-00001.jpg");
    expect(second).not.toBe(first);
  });

  it("id único con contador en el mismo milisegundo", () => {
    expect(buildEvidenceId(1_700_000_000_000, 1)).not.toBe(buildEvidenceId(1_700_000_000_000, 2));
  });

  it("encola en FIFO sin duplicar ids y persiste ida y vuelta", () => {
    let queue: EvidenceQueueEntry[] = [];
    queue = enqueueEvidence(queue, makeEntry("1"));
    queue = enqueueEvidence(queue, makeEntry("2"));
    queue = enqueueEvidence(queue, makeEntry("1"));
    expect(queue.map((entry) => entry.id)).toEqual(["1", "2"]);

    const restored = parseEvidenceQueue(serializeEvidenceQueue(queue));
    expect(restored).toEqual(queue);
  });

  it("contenido corrupto o ausente devuelve cola vacía", () => {
    expect(parseEvidenceQueue(null)).toEqual([]);
    expect(parseEvidenceQueue("no-json")).toEqual([]);
    expect(parseEvidenceQueue('{"id":"1"}')).toEqual([]);
    expect(parseEvidenceQueue('[{"id":"1"}]')).toEqual([]);
  });

  it("25 evidencias encoladas se drenan todas en orden", () => {
    let queue: EvidenceQueueEntry[] = [];
    for (let index = 0; index < 25; index += 1) {
      queue = enqueueEvidence(queue, makeEntry(String(index)));
    }
    const saved: string[] = [];
    let next = nextDueEvidence(queue, Date.now());
    while (next) {
      saved.push(next.id);
      queue = removeEvidence(queue, next.id);
      next = nextDueEvidence(queue, Date.now());
    }
    expect(saved).toHaveLength(25);
    expect(queue).toEqual([]);
  });

  it("un fallo programa reintento con espera creciente y no bloquea a las demás", () => {
    const now = 100_000;
    let queue = [makeEntry("1"), makeEntry("2")];
    const first = markEvidenceFailed(queue, "1", now);
    queue = first.entries;
    expect(first.attempts).toBe(1);
    expect(first.exhausted).toBe(false);
    // La entrada en espera no bloquea: la siguiente lista es la "2".
    expect(nextDueEvidence(queue, now)?.id).toBe("2");
    expect(nextEvidenceRetryAt(queue, now)).toBe(now + first.retryDelayMs);
    // Vencida la espera, vuelve a estar lista.
    expect(nextDueEvidence(queue, now + first.retryDelayMs)?.id).toBe("1");

    const second = markEvidenceFailed(queue, "1", now);
    expect(second.retryDelayMs).toBeGreaterThan(first.retryDelayMs);
  });

  it("agota los intentos solo tras EVIDENCE_MAX_ATTEMPTS fallos", () => {
    let queue = [makeEntry("1")];
    let result = markEvidenceFailed(queue, "1", 0);
    queue = result.entries;
    for (let attempt = 2; attempt <= EVIDENCE_MAX_ATTEMPTS; attempt += 1) {
      result = markEvidenceFailed(queue, "1", 0);
      queue = result.entries;
    }
    expect(result.attempts).toBe(EVIDENCE_MAX_ATTEMPTS);
    expect(result.exhausted).toBe(true);
    // La espera tiene tope aunque sigan los fallos.
    expect(result.retryDelayMs).toBeLessThanOrEqual(60_000);
  });
});
