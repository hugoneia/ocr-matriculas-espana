/** @type {const} */
const themeColors = {
  primary: { light: '#007AFF', dark: '#007AFF' },
  background: { light: '#ffffff', dark: '#151718' },
  surface: { light: '#f5f5f5', dark: '#1e2022' },
  // Tarjetas de sección: en claro vuelven al blanco del baseline (la
  // Fase 3 las dejó en surface #f5f5f5, más grises sin pedirlo); en
  // oscuro se mantiene el surface actual. cardInset es el fondo de las
  // filas internas: #F5F5F5 en claro como en el baseline, background
  // actual en oscuro. surface no cambia: los diálogos ya lo usaban así
  // en el baseline.
  card: { light: '#ffffff', dark: '#1e2022' },
  cardInset: { light: '#F5F5F5', dark: '#151718' },
  foreground: { light: '#11181C', dark: '#ECEDEE' },
  muted: { light: '#687076', dark: '#9BA1A6' },
  border: { light: '#E5E7EB', dark: '#334155' },
  success: { light: '#22C55E', dark: '#4ADE80' },
  warning: { light: '#F59E0B', dark: '#FBBF24' },
  error: { light: '#EF4444', dark: '#F87171' },
};

module.exports = { themeColors };
