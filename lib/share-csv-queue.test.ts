import { beforeEach, describe, expect, it, vi } from "vitest";

// AsyncStorage y FileSystem reales importan react-native/expo: se
// sustituyen por almacenes en memoria. Los stores viven en vi.hoisted
// para sobrevivir a vi.resetModules(), que simula un remount /
// reinicio del proceso JS conservando el almacenamiento persistente.
const stores = vi.hoisted(() => ({
  asyncStorage: new Map<string, string>(),
  files: new Map<string, string>(),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => stores.asyncStorage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      stores.asyncStorage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      stores.asyncStorage.delete(key);
    }),
  },
}));

vi.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "cache/",
  copyAsync: vi.fn(async ({ from, to }: { from: string; to: string }) => {
    const content = stores.files.get(from);
    if (content === undefined) throw new Error(`ENOENT ${from}`);
    stores.files.set(to, content);
  }),
  readAsStringAsync: vi.fn(async (uri: string) => {
    const content = stores.files.get(uri);
    if (content === undefined) throw new Error(`ENOENT ${uri}`);
    return content;
  }),
  writeAsStringAsync: vi.fn(async (uri: string, content: string) => {
    stores.files.set(uri, content);
  }),
  deleteAsync: vi.fn(async (uri: string) => {
    stores.files.delete(uri);
  }),
  getInfoAsync: vi.fn(async (uri: string) => ({
    exists: stores.files.has(uri),
  })),
}));

const CSV_A = "matricula,fecha,hora\n1234BCD,2026-12-12,10:00\n";
const CSV_B = "matricula,fecha,hora\n5678FGH,2026-12-12,11:00\n";

async function loadQueue() {
  vi.resetModules();
  return import("./share-csv-queue");
}

beforeEach(() => {
  stores.asyncStorage.clear();
  stores.files.clear();
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("offerSharedCsv: deduplicación por contenido", () => {
  it("mismo contenido con nombre y URI distintos es duplicate-pending", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a/uno.csv", CSV_A);
    stores.files.set("content://b/dos.csv", CSV_A);

    const first = await queue.offerSharedCsv({
      uri: "content://a/uno.csv",
      name: "uno.csv",
    });
    const second = await queue.offerSharedCsv({
      uri: "content://b/dos.csv",
      name: "dos.csv",
    });

    expect(first.decision).toBe("offered");
    expect(second.decision).toBe("duplicate-pending");
    expect(second.pending?.id).toBe(first.pending?.id);
    // Se conserva el pendiente original, no la copia.
    expect(second.pending?.uri).toBe(first.pending?.uri);
  });

  it("nombre nulo y URI distinta tras resolver es already-resolved", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a/uno.csv", CSV_A);
    stores.files.set("content://b/sin-nombre", CSV_A);

    const first = await queue.offerSharedCsv({
      uri: "content://a/uno.csv",
      name: "uno.csv",
    });
    await queue.resolveSharedCsv(first.pending!);

    const again = await queue.offerSharedCsv({
      uri: "content://b/sin-nombre",
      name: null,
    });
    expect(again.decision).toBe("already-resolved");
    expect(again.pending).toBeNull();
    expect((await queue.recoverPendingSharedCsv()).decision).toBe("empty");
  });

  it("con el hueco ocupado, un CSV distinto es busy y no se encola", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    stores.files.set("content://b.csv", CSV_B);

    const first = await queue.offerSharedCsv({ uri: "content://a.csv" });
    const second = await queue.offerSharedCsv({ uri: "content://b.csv" });

    expect(second.decision).toBe("busy");
    expect(second.pending).toBeNull();
    const recovered = await queue.recoverPendingSharedCsv();
    expect(recovered.pending?.id).toBe(first.pending?.id);
  });

  it("URI de origen ausente es missing, sin lanzar ni ocupar el hueco", async () => {
    const queue = await loadQueue();
    const result = await queue.offerSharedCsv({
      uri: "content://no-existe.csv",
      name: "no-existe.csv",
    });
    expect(result.decision).toBe("missing");
    expect((await queue.recoverPendingSharedCsv()).decision).toBe("empty");
  });
});

describe("claim/resolve idempotentes", () => {
  it("busy durante la importación: no entra un segundo CSV ni se reclama dos veces", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    stores.files.set("content://b.csv", CSV_B);

    const offered = await queue.offerSharedCsv({ uri: "content://a.csv" });
    const claim = await queue.claimSharedCsv(offered.pending!);
    expect(claim.status).toBe("claimed");

    // Reclamar otra vez mientras importa: busy, no una segunda importación.
    expect((await queue.claimSharedCsv(offered.pending!)).status).toBe("busy");
    // Un CSV distinto durante la importación: busy, no se encola.
    expect(
      (await queue.offerSharedCsv({ uri: "content://b.csv" })).decision
    ).toBe("busy");
    // El mismo contenido re-emitido: ya resuelto.
    expect(
      (await queue.offerSharedCsv({ uri: "content://a.csv" })).decision
    ).toBe("already-resolved");

    await queue.finishClaimedSharedCsv(claim.pending!);
    expect((await queue.claimSharedCsv(offered.pending!)).status).toBe(
      "already-resolved"
    );
    expect((await queue.resolveSharedCsv(offered.pending!)).status).toBe(
      "already-resolved"
    );
  });

  it("resolver dos veces es idempotente y no toca otro pendiente", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    stores.files.set("content://b.csv", CSV_B);

    const a = await queue.offerSharedCsv({ uri: "content://a.csv" });
    expect((await queue.resolveSharedCsv(a.pending!)).status).toBe("resolved");
    expect((await queue.resolveSharedCsv(a.pending!)).status).toBe(
      "already-resolved"
    );

    const b = await queue.offerSharedCsv({ uri: "content://b.csv" });
    expect(b.decision).toBe("offered");
    // Un resolve tardío de A no borra el pendiente B.
    expect((await queue.resolveSharedCsv(a.pending!)).status).toBe(
      "already-resolved"
    );
    expect((await queue.recoverPendingSharedCsv()).pending?.id).toBe(
      b.pending?.id
    );
  });

  it("fichero borrado: claim y recover devuelven missing en silencio", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    const offered = await queue.offerSharedCsv({ uri: "content://a.csv" });

    stores.files.delete(offered.pending!.uri);
    const claim = await queue.claimSharedCsv(offered.pending!);
    expect(claim.status).toBe("missing");
    expect((await queue.recoverPendingSharedCsv()).decision).toBe("empty");
    // Y la re-emisión del mismo contenido no resucita el diálogo.
    expect(
      (await queue.offerSharedCsv({ uri: "content://a.csv" })).decision
    ).toBe("already-resolved");
  });

  it("fichero borrado antes de recuperar: missing y hueco libre para otro CSV", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    stores.files.set("content://b.csv", CSV_B);
    const offered = await queue.offerSharedCsv({ uri: "content://a.csv" });
    stores.files.delete(offered.pending!.uri);

    expect((await queue.recoverPendingSharedCsv()).decision).toBe("missing");
    expect(
      (await queue.offerSharedCsv({ uri: "content://b.csv" })).decision
    ).toBe("offered");
  });
});

describe("remount / reinicio JS", () => {
  it("el pendiente se recupera una vez y tras resolver no resucita", async () => {
    let queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    const offered = await queue.offerSharedCsv({ uri: "content://a.csv" });

    // Remount: módulo nuevo, mismo almacenamiento.
    queue = await loadQueue();
    const recovered = await queue.recoverPendingSharedCsv();
    expect(recovered.decision).toBe("recovered");
    expect(recovered.pending?.id).toBe(offered.pending?.id);

    await queue.resolveSharedCsv(recovered.pending!);

    queue = await loadQueue();
    expect((await queue.recoverPendingSharedCsv()).decision).toBe("empty");
    // Re-emisión tras el remount, con otro nombre: already-resolved.
    stores.files.set("content://otra.csv", CSV_A);
    expect(
      (
        await queue.offerSharedCsv({
          uri: "content://otra.csv",
          name: "otra.csv",
        })
      ).decision
    ).toBe("already-resolved");
  });

  it("lastResolved caduca a los 5 minutos y el mismo CSV puede volver", async () => {
    const queue = await loadQueue();
    stores.files.set("content://a.csv", CSV_A);
    const offered = await queue.offerSharedCsv({ uri: "content://a.csv" });
    await queue.resolveSharedCsv(offered.pending!);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
      expect(
        (await queue.offerSharedCsv({ uri: "content://a.csv" })).decision
      ).toBe("offered");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("migración del registro antiguo", () => {
  it("la lista antigua de tombstones (con nombre) bloquea el mismo contenido", async () => {
    const queue = await loadQueue();
    const id = queue.sharedCsvContentId(CSV_A);
    const [length, hash] = id.split("-");
    stores.asyncStorage.set(
      "ocr_shared_csv_resolved_keys",
      JSON.stringify([
        { key: `export-20261212.csv|${length}|${hash}`, at: Date.now() },
      ])
    );
    stores.files.set("content://nuevo-nombre.csv", CSV_A);

    const result = await queue.offerSharedCsv({
      uri: "content://nuevo-nombre.csv",
      name: "nuevo-nombre.csv",
    });
    expect(result.decision).toBe("already-resolved");
    // La clave antigua se ha migrado al registro único y borrado.
    expect(stores.asyncStorage.has("ocr_shared_csv_resolved_keys")).toBe(false);
    const record = JSON.parse(
      stores.asyncStorage.get(queue.SHARE_CSV_SLOT_STORAGE_KEY)!
    );
    expect(record.lastResolved.id).toBe(id);
    expect(record.pending).toBeNull();
  });
});
