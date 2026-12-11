import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * D10: configuración mínima de vitest.
 *
 * - Alias `@` -> raíz del repo, igual que en tsconfig.json: los
 *   módulos bajo test (p. ej. lib/detection-sound.ts) hacen
 *   `require("@/assets/sounds/alert.mp3")` y sin alias vitest no
 *   los resuelve.
 * - Entorno node: los módulos bajo test son lógica pura (o se
 *   mockean sus dependencias nativas en cada test).
 */
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["**/*.test.ts"],
  },
});
