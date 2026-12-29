import { describe, expect, it } from "vitest";

import { CLEAN_GOOGLE_MAP_STYLE } from "./google-map-style";

describe("estilo limpio del mapa Google de OCR", () => {
  it("oculta todos los POI y el transporte público", () => {
    expect(CLEAN_GOOGLE_MAP_STYLE).toEqual([
      {
        featureType: "poi",
        elementType: "all",
        stylers: [{ visibility: "off" }],
      },
      {
        featureType: "transit",
        elementType: "all",
        stylers: [{ visibility: "off" }],
      },
    ]);
  });

  it("no toca calles ni referencias geográficas", () => {
    const featureTypes = CLEAN_GOOGLE_MAP_STYLE.map(
      (rule) => rule.featureType
    );
    expect(featureTypes).not.toContain("road");
    expect(featureTypes).not.toContain("administrative");
    expect(featureTypes).not.toContain("landscape");
    expect(featureTypes).not.toContain("water");
  });
});
