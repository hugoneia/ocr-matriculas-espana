// Load environment variables with proper priority (system > .env)
import "./scripts/load-env.js";
import type { ExpoConfig } from "expo/config";

// Bundle ID format: space.manus.<project_name_dots>.<timestamp>
// e.g., "my-app" created at 2024-01-15 10:30:45 -> "space.manus.my.app.t20240115103045"
// Bundle ID can only contain letters, numbers, and dots
// Android requires each dot-separated segment to start with a letter
const rawBundleId = "com.app.ocrmatriculasespana";
const bundleId =
  rawBundleId
    .replace(/[-_]/g, ".") // Replace hyphens/underscores with dots
    .replace(/[^a-zA-Z0-9.]/g, "") // Remove invalid chars
    .replace(/\.+/g, ".") // Collapse consecutive dots
    .replace(/^\.+|\.+$/g, "") // Trim leading/trailing dots
    .toLowerCase()
    .split(".")
    .map((segment) => {
      // Android requires each segment to start with a letter
      // Prefix with 'x' if segment starts with a digit
      return /^[a-zA-Z]/.test(segment) ? segment : "x" + segment;
    })
    .join(".") || "space.manus.app";
// Extract timestamp from bundle ID and prefix with "manus" for deep link scheme
// e.g., "space.manus.my.app.t20240115103045" -> "manus20240115103045"
const timestamp = bundleId.split(".").pop()?.replace(/^t/, "") ?? "";
const schemeFromBundleId = `manus${timestamp}`;

const env = {
  // App branding - update these values directly (do not use env vars)
  appName: "OCR Matrículas España",
  appSlug: "ocr-matriculas-espana",
  // S3 URL of the app logo - set this to the URL returned by generate_image when creating custom logo
  // Leave empty to use the default icon from assets/images/icon.png
  logoUrl: "https://d2xsxph8kpxj0f.cloudfront.net/310519663367952824/6nSuWvBbMoZtmiDXurz63s/icon-erCvjA4GJz4SbeQ8wjKb5b.png",
  scheme: schemeFromBundleId,
  iosBundleId: bundleId,
  androidPackage: bundleId,
};

const config: ExpoConfig = {
  name: env.appName,
  slug: env.appSlug,
  version: "1.2.5",
  orientation: "portrait",
  icon: "./assets/images/icon.png",
  scheme: env.scheme,
  userInterfaceStyle: "automatic",
  ios: {
    supportsTablet: true,
    bundleIdentifier: env.iosBundleId,
    "infoPlist": {
        "ITSAppUsesNonExemptEncryption": false,
        "NSCameraUsageDescription": "Necesitamos acceso a tu cámara para capturar fotos de matrículas",
        "NSLocationWhenInUseUsageDescription": "Necesitamos tu ubicación mientras escaneas para registrar coincidencias de matrículas."
      }
  },
  android: {
    versionCode: 10205,
    adaptiveIcon: {
      backgroundColor: "#E6F4FE",
      foregroundImage: "./assets/images/android-icon-foreground.png",
      backgroundImage: "./assets/images/android-icon-background.png",
      monochromeImage: "./assets/images/android-icon-monochrome.png",
    },
    predictiveBackGestureEnabled: false,
    package: env.androidPackage,
    config: {
      googleMaps: {
        apiKey: process.env.GOOGLE_MAPS_API_KEY ?? "",
      },
    },
    permissions: ["CAMERA", "ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION"],
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: true,
        data: [
          {
            scheme: env.scheme,
            host: "*",
          },
        ],
        category: ["BROWSABLE", "DEFAULT"],
      },
    ],
  },
  web: {
    bundler: "metro",
    output: "static",
    favicon: "./assets/images/favicon.png",
  },
  plugins: [
    "expo-router",
    // singleTask en MainActivity vía plugin propio (mismo que LPD):
    // la trampolín de share-intent reenvía el CSV a MainActivity con
    // NEW_TASK|CLEAR_TOP|SINGLE_TOP y singleTask garantiza que en
    // caliente se reutiliza la raíz existente (onNewIntent) en vez
    // de apilar otra MainActivity. La clave
    // android.activityLaunchMode no existe en Expo y se ignoraría
    // (ver plugins/with-main-activity-single-task.js).
    "./plugins/with-main-activity-single-task",
    // Trampolín de share-intent: el único filtro ACTION_SEND CSV
    // (text/csv, application/csv, application/vnd.ms-excel,
    // text/comma-separated-values) vive en una actividad plana sin
    // React que reenvía a MainActivity en la tarea propia. El
    // selector nunca crea una MainActivity intrusa en la tarea
    // emisora (ver plugins/with-safe-share-intent.js).
    "./plugins/with-safe-share-intent",
    [
      "expo-share-intent",
      {
        // disableAndroid solo salta los mods de manifiesto de
        // expo-share-intent (filtros SEND en MainActivity y
        // atributos launchMode), verificado en 8.0.1; el módulo
        // nativo sigue activo por autolinking y procesa el intent
        // ya entregado a la raíz. Los filtros SEND los pone la
        // trampolín, no este plugin.
        disableAndroid: true,
        disableIOS: true,
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission: "Allow $(PRODUCT_NAME) to access your microphone.",
      },
    ],
    [
      "expo-splash-screen",
      {
        image: "./assets/images/splash-icon.png",
        imageWidth: 200,
        resizeMode: "contain",
        backgroundColor: "#ffffff",
        dark: {
          backgroundColor: "#000000",
        },
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "Necesitamos acceso a tu cámara para capturar fotos de matrículas",
      },
    ],
    [
      "expo-location",
      {
        locationWhenInUsePermission: "Necesitamos tu ubicación mientras escaneas para registrar coincidencias de matrículas.",
      },
    ],
    [
      "expo-media-library",
      {
        photosPermission: "Necesitamos acceso a tus fotos para guardar las fotografías de matrículas.",
        savePhotosPermission: "Necesitamos permiso para guardar las fotografías de matrículas.",
        granularPermissions: ["photo"],
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          buildArchs: ["armeabi-v7a", "arm64-v8a"],
          minSdkVersion: 24,
          compileSdkVersion: 36,
          targetSdkVersion: 36,
        },
      },
    ],
  ],
  experiments: {
    typedRoutes: true,
  },
};

export default config;
