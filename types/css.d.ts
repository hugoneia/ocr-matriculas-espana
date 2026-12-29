// Allow side-effect CSS imports (e.g. "@/global.css" in app/_layout.tsx).
// Expo declares this in expo/types, but that is only loaded via the
// generated, gitignored expo-env.d.ts, which is absent in a clean clone
// (Codemagic), so tsc fails there with TS2882. Keep this declaration in
// the repo so `pnpm check` passes without generated files.
declare module "*.css";
