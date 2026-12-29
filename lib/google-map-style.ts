/**
 * Mapa estándar limpio para localizar detecciones: se ocultan todos
 * los puntos de interés (comercios, restaurantes, hospitales,
 * colegios, parques, atracciones...) y el transporte público.
 * No se toca road, administrative, landscape ni water, así que las
 * calles, sus nombres y las referencias geográficas básicas quedan.
 *
 * Google solo aplica customMapStyle al mapa standard. El satélite de
 * edición no lleva etiquetas y se deja exactamente como estaba.
 */
export const CLEAN_GOOGLE_MAP_STYLE = [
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
];
