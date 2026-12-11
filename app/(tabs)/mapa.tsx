import MapView, {
  Marker,
  PROVIDER_GOOGLE,
  type MarkerDragStartEndEvent,
  type Region,
} from "react-native-maps";
import { File, Paths } from "expo-file-system";
import * as Location from "expo-location";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { useFocusEffect } from "expo-router";

import { getDetectionRecordKey } from "@/lib/record-key";
import {
  parseDetectionCsvRow,
  serializeDetectionCsvRow,
} from "@/utils/detection-csv";
import { ScreenContainer } from "@/components/screen-container";
import { useAppDialog } from "@/hooks/use-app-dialog";
import { useColors } from "@/hooks/use-colors";
import type { ThemeColorPalette } from "@/constants/theme";
import { MaterialIcons } from "@expo/vector-icons";

type Coordinate = {
  latitude: number;
  longitude: number;
};

type CsvRecord = {
  rowIndex: number;
  originalLine: string;
  plate: string;
  date: string;
  time: string;
  coordinatesText: string;
  coordinate: Coordinate;
  place: string;
  // A9: sexta columna IS_HOME ("SI"/"NO", "NO" si no existe). Se conserva
  // al reescribir la línea tras arrastrar un marcador.
  isHome: string;
};

type CoordinateGroup = {
  key: string;
  coordinate: Coordinate;
  records: CsvRecord[];
};

const getCsvFile = () => new File(Paths.document, "matriculas_detectadas.csv");

const CSV_HEADER = "MATRÍCULA,FECHA,HORA,LATITUD/LONGITUD,LUGAR";
const NEW_RECORD_KEYS_STORAGE_KEY = "map_new_record_keys";

function parseCoordinate(value: string): Coordinate | null {
  const match = value.trim().match(
    /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/
  );

  if (!match) {
    return null;
  }

  const latitude = Number(match[1]);
  const longitude = Number(match[2]);

  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }

  return {
    latitude,
    longitude,
  };
}

function parseCsvLine(line: string, rowIndex: number): CsvRecord | null {
  // Parser compartido con Registros y Cámara (C4): antes esta variante
  // solo aceptaba cinco columnas y rechazaba las filas exportadas con
  // IS_HOME; ahora las acepta y la sexta columna se guarda en el registro
  // (A9) para conservarla al reescribir la línea.
  const parsed = parseDetectionCsvRow(line);

  if (!parsed) {
    return null;
  }

  const coordinate = parseCoordinate(parsed.rawCoordinates);

  if (!coordinate) {
    return null;
  }

  return {
    rowIndex,
    originalLine: line,
    plate: parsed.rawPlate.trim().toUpperCase(),
    date: parsed.rawDate.trim(),
    time: parsed.rawTime.trim(),
    coordinatesText: parsed.rawCoordinates.trim(),
    coordinate,
    place: parsed.rawPlace.trim(),
    isHome: parsed.rawHome.trim().toUpperCase(),
  };
}

const EARTH_RADIUS_METERS = 6371000;
const NEARBY_RADIUS_METERS = 5;
const MARKER_CLOSE_ZOOM_LATITUDE_DELTA = 0.0015;
const EDITING_MAX_LATITUDE_DELTA = 0.001;
const EDITING_MAX_LONGITUDE_DELTA = 0.001;

function distanceInMeters(a: Coordinate, b: Coordinate): number {
  const latitude1 = (a.latitude * Math.PI) / 180;
  const latitude2 = (b.latitude * Math.PI) / 180;
  const deltaLatitude = ((b.latitude - a.latitude) * Math.PI) / 180;
  const deltaLongitude = ((b.longitude - a.longitude) * Math.PI) / 180;

  const sinLatitude = Math.sin(deltaLatitude / 2);
  const sinLongitude = Math.sin(deltaLongitude / 2);

  const haversine =
    sinLatitude * sinLatitude +
    Math.cos(latitude1) *
      Math.cos(latitude2) *
      sinLongitude *
      sinLongitude;

  return (
    2 *
    EARTH_RADIUS_METERS *
    Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine))
  );
}

function buildUpdatedLine(
  record: CsvRecord,
  coordinate: Coordinate
): string {
  return serializeDetectionCsvRow({
    plate: record.plate,
    date: record.date,
    time: record.time,
    coordinates: `${coordinate.latitude},${coordinate.longitude}`,
    place: record.place,
    // A9: conservar IS_HOME=SI al arrastrar; sin sexta columna (o NO)
    // el serializador no la escribe, como antes.
    ...(record.isHome === "SI" ? { home: "SI" } : {}),
  });
}

export default function MapaScreen() {
  const { showDialog } = useAppDialog();
  // D2: colores del tema (claro/oscuro) en vez de blancos fijos.
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const mapRef = useRef<MapView | null>(null);

  const [records, setRecords] = useState<CsvRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPlate, setSelectedPlate] = useState<string | null>(null);
  const [showSuggestions, setShowSuggestions] = useState(false);

  const [selectedRecord, setSelectedRecord] = useState<CsvRecord | null>(null);
  const [editingCoordinate, setEditingCoordinate] =
    useState<Coordinate | null>(null);

  const [selectionGroup, setSelectionGroup] =
    useState<CoordinateGroup | null>(null);

  const [saving, setSaving] = useState(false);
  const [mapLatitudeDelta, setMapLatitudeDelta] = useState(0.08);
  const [mapLongitudeDelta, setMapLongitudeDelta] = useState(0.08);
  const [newRecordKeys, setNewRecordKeys] = useState<Set<string>>(new Set());
  const [mapType, setMapType] = useState<"standard" | "satellite">("standard");
  const mapTypeBeforeEditingRef = useRef<"standard" | "satellite">("standard");
  const hasCenteredOnEntryRef = useRef(false);

  // Fase 2 (B6): caché en memoria de la última carga al enfocar. Si el CSV
  // y las marcas de nuevos no cambiaron, no se re-parsea ni se re-escribe
  // estado. undefined = aún no cargado.
  const lastCsvContentRef = useRef<string | null | undefined>(undefined);
  const lastNewRecordKeysRawRef = useRef<string | null | undefined>(undefined);
  const lastRecordsJsonRef = useRef<string | null>(null);
  const lastNewRecordKeysJsonRef = useRef<string | null>(null);

  const loadRecords = useCallback(async () => {
    // Fase 2 (B6): solo se escribe estado si cambió.
    const applyNewRecordKeys = (keys: Set<string>) => {
      const keysJson = JSON.stringify([...keys].sort());
      if (keysJson === lastNewRecordKeysJsonRef.current) return;
      lastNewRecordKeysJsonRef.current = keysJson;
      setNewRecordKeys(keys);
    };

    try {
      const csvFile = getCsvFile();
      const info = await csvFile.info();
      const content = info.exists ? await csvFile.text() : null;
      const storedNewRecordKeys = await AsyncStorage.getItem(
        NEW_RECORD_KEYS_STORAGE_KEY,
      );

      // Fase 2 (B6): si el CSV y las marcas no cambiaron desde la última
      // carga, no re-parsear ni re-escribir estado. Las ediciones (arrastre
      // de marcador, entrada manual, borrado) cambian el CSV y la siguiente
      // carga procede.
      if (
        lastRecordsJsonRef.current !== null &&
        content === lastCsvContentRef.current &&
        storedNewRecordKeys === lastNewRecordKeysRawRef.current
      ) {
        return;
      }

      lastCsvContentRef.current = content;
      lastNewRecordKeysRawRef.current = storedNewRecordKeys;

      if (!info.exists || content === null) {
        const emptyJson = "[]";
        if (emptyJson !== lastRecordsJsonRef.current) {
          lastRecordsJsonRef.current = emptyJson;
          setRecords([]);
        }
        applyNewRecordKeys(new Set());
        setLoaded(true);
        return;
      }

      const lines = content
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "");

      const parsed: CsvRecord[] = [];

      for (let i = 1; i < lines.length; i += 1) {
        const record = parseCsvLine(lines[i], i);

        if (record) {
          parsed.push(record);
        }
      }

      const recordsJson = JSON.stringify(parsed);
      if (recordsJson !== lastRecordsJsonRef.current) {
        lastRecordsJsonRef.current = recordsJson;
        setRecords(parsed);
      }

      try {
        if (storedNewRecordKeys) {
          const parsedKeys = JSON.parse(storedNewRecordKeys);

          if (Array.isArray(parsedKeys)) {
            const validKeys = new Set(
              parsed.map((record) => getDetectionRecordKey(record)),
            );

            const cleanedKeys = parsedKeys.filter(
              (key): key is string =>
                typeof key === "string" && validKeys.has(key),
            );

            applyNewRecordKeys(new Set(cleanedKeys));

            if (cleanedKeys.length !== parsedKeys.length) {
              await AsyncStorage.setItem(
                NEW_RECORD_KEYS_STORAGE_KEY,
                JSON.stringify(cleanedKeys),
              );
              lastNewRecordKeysRawRef.current = JSON.stringify(cleanedKeys);
            }

            return;
          }
        }

        applyNewRecordKeys(new Set());
      } catch (error) {
        console.warn(
          "No se pudo cargar el estado de registros nuevos del mapa:",
          error,
        );
        applyNewRecordKeys(new Set());
      }
    } catch (error) {
      console.error("Error cargando registros para el mapa:", error);
      showDialog({
        title: "Mapa",
        message: "No se pudieron cargar los registros del CSV.",
        type: "error",
      });
      setRecords([]);
    } finally {
      setLoaded(true);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      hasCenteredOnEntryRef.current = false;
      void loadRecords();
    }, [loadRecords]),
  );

  const filteredRecords = useMemo(() => {
    if (!selectedPlate) {
      return records;
    }

    return records.filter((record) => record.plate === selectedPlate);
  }, [records, selectedPlate]);

  // D9: agrupar de verdad por coordenadas cercanas: cada registro se une
  // al primer grupo cuya coordenada esté a <= NEARBY_RADIUS_METERS; si no
  // hay ninguno, abre grupo propio. Antes cada registro era su propio
  // grupo (key por fila) y el concepto CoordinateGroup no agrupaba nada.
  const groups = useMemo<CoordinateGroup[]>(
    () => {
      const grouped: CoordinateGroup[] = [];

      for (const record of filteredRecords) {
        const existing = grouped.find(
          (group) =>
            distanceInMeters(group.coordinate, record.coordinate) <=
            NEARBY_RADIUS_METERS,
        );

        if (existing) {
          existing.records.push(record);
        } else {
          grouped.push({
            key: `${record.rowIndex}`,
            coordinate: record.coordinate,
            records: [record],
          });
        }
      }

      return grouped;
    },
    [filteredRecords],
  );

  const plateSuggestions = useMemo(() => {
    const query = searchQuery.trim().toUpperCase();

    if (!query) {
      return [];
    }

    const uniquePlates = Array.from(
      new Set(records.map((record) => record.plate).filter(Boolean))
    );

    return uniquePlates
      .filter((plate) => plate.includes(query))
      .sort();
  }, [records, searchQuery]);

  const fallbackInitialCoordinate = useMemo<Coordinate | null>(() => {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const coordinate = records[index].coordinate;

      if (
        Number.isFinite(coordinate.latitude) &&
        Number.isFinite(coordinate.longitude)
      ) {
        return coordinate;
      }
    }

    return null;
  }, [records]);

  const initialRegion = useMemo<Region | null>(() => {
    const coordinate = fallbackInitialCoordinate ?? groups[0]?.coordinate;

    if (!coordinate) {
      return null;
    }

    return {
      latitude: coordinate.latitude,
      longitude: coordinate.longitude,
      latitudeDelta: 0.08,
      longitudeDelta: 0.08,
    };
  }, [fallbackInitialCoordinate, groups]);

  const handleMapLoaded = async () => {
    if (!mapRef.current || hasCenteredOnEntryRef.current) {
      return;
    }

    hasCenteredOnEntryRef.current = true;

    try {
      const servicesEnabled = await Location.hasServicesEnabledAsync();

      if (servicesEnabled) {
        const permission = await Location.getForegroundPermissionsAsync();

        if (permission.status === "granted") {
          const currentLocation = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });

          mapRef.current.animateToRegion(
            {
              latitude: currentLocation.coords.latitude,
              longitude: currentLocation.coords.longitude,
              latitudeDelta: 0.02,
              longitudeDelta: 0.02,
            },
            500,
          );

          return;
        }
      }
    } catch {
      // Si no se puede obtener la ubicación, usamos el respaldo.
    }

    if (fallbackInitialCoordinate) {
      mapRef.current.animateToRegion(
        {
          latitude: fallbackInitialCoordinate.latitude,
          longitude: fallbackInitialCoordinate.longitude,
          latitudeDelta: 0.02,
          longitudeDelta: 0.02,
        },
        500,
      );

      return;
    }

    if (groups.length > 0) {
      mapRef.current.fitToCoordinates(
        groups.map((group) => group.coordinate),
        {
          edgePadding: {
            top: 100,
            right: 50,
            bottom: 150,
            left: 50,
          },
          animated: false,
        },
      );
    }
  };

  const handleSelectPlate = (plate: string | null) => {
    setSelectedPlate(plate);
    setSearchQuery(plate ?? "");
    setShowSuggestions(false);

    requestAnimationFrame(() => {
      if (!mapRef.current) {
        return;
      }

      const nextRecords = plate
        ? records.filter((record) => record.plate === plate)
        : records;

      const nextCoordinates = nextRecords.map((record) => record.coordinate);

      if (nextCoordinates.length > 0) {
        mapRef.current.fitToCoordinates(nextCoordinates, {
          edgePadding: {
            top: 100,
            right: 50,
            bottom: 150,
            left: 50,
          },
          animated: true,
        });
      }
    });
  };

  const handleMarkerPress = (group: CoordinateGroup) => {
    // D9: el grupo ya trae los registros cercanos (mismo radio que el
    // useMemo); no hace falta recalcularlos desde filteredRecords.
    if (group.records.length === 1) {
      startEditing(group.records[0]);
      return;
    }

    setSelectionGroup(group);
  };

  const startEditing = (record: CsvRecord) => {
    setSelectionGroup(null);

    const recordKey = getDetectionRecordKey(record);

    if (newRecordKeys.has(recordKey)) {
      const nextKeys = new Set(newRecordKeys);
      nextKeys.delete(recordKey);
      setNewRecordKeys(nextKeys);

      void AsyncStorage.setItem(
        NEW_RECORD_KEYS_STORAGE_KEY,
        JSON.stringify(Array.from(nextKeys)),
      ).catch((error) => {
        console.warn(
          "No se pudo actualizar el estado de registro nuevo del mapa:",
          error,
        );
      });
    }

    mapTypeBeforeEditingRef.current = mapType;
    setMapType("satellite");
    setSelectedRecord(record);
    setEditingCoordinate(record.coordinate);

    requestAnimationFrame(() => {
      mapRef.current?.animateToRegion(
        {
          latitude: record.coordinate.latitude,
          longitude: record.coordinate.longitude,
          latitudeDelta: Math.min(
            mapLatitudeDelta,
            EDITING_MAX_LATITUDE_DELTA,
          ),
          longitudeDelta: Math.min(
            mapLongitudeDelta,
            EDITING_MAX_LONGITUDE_DELTA,
          ),
        },
        350,
      );
    });
  };

  const cancelEditing = () => {
    setSelectedRecord(null);
    setEditingCoordinate(null);
    setMapType(mapTypeBeforeEditingRef.current);

    requestAnimationFrame(() => {
      if (mapRef.current && groups.length > 0) {
        mapRef.current.fitToCoordinates(
          groups.map((group) => group.coordinate),
          {
            edgePadding: {
              top: 100,
              right: 50,
              bottom: 150,
              left: 50,
            },
            animated: true,
          }
        );
      }
    });
  };

  const handleDragEnd = (event: MarkerDragStartEndEvent) => {
    const coordinate = event.nativeEvent.coordinate;

    setEditingCoordinate({
      latitude: coordinate.latitude,
      longitude: coordinate.longitude,
    });
  };

  const saveEditing = async () => {
    if (!selectedRecord || !editingCoordinate || saving) {
      return;
    }

    setSaving(true);

    try {
      const csvFile = getCsvFile();
      const info = await csvFile.info();

      if (!info.exists) {
        throw new Error("El archivo CSV ya no existe.");
      }

      const content = await csvFile.text();
      const lines = content
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "");

      if (
        selectedRecord.rowIndex <= 0 ||
        selectedRecord.rowIndex >= lines.length
      ) {
        throw new Error("La fila seleccionada ya no existe.");
      }

      const currentLine = lines[selectedRecord.rowIndex];

      if (currentLine !== selectedRecord.originalLine) {
        throw new Error(
          "El registro cambió desde que se abrió el mapa. Recarga los registros antes de editarlo."
        );
      }

      lines[selectedRecord.rowIndex] = buildUpdatedLine(
        selectedRecord,
        editingCoordinate
      );

      const output = `${lines.join("\n")}\n`;

      await csvFile.write(output);

      setSelectedRecord(null);
      setEditingCoordinate(null);
      setMapType(mapTypeBeforeEditingRef.current);

      await loadRecords();

      showDialog({
        title: "Mapa",
        message: "Ubicación guardada correctamente.",
        type: "success",
      });
    } catch (error) {
      console.error("Error guardando ubicación:", error);

      showDialog({
        title: "Mapa",
        message: error instanceof Error
          ? error.message
          : "No se pudo guardar la ubicación.",
        type: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSearchChange = (text: string) => {
    setSearchQuery(text);
    setShowSuggestions(text.trim().length > 0);

    if (selectedPlate && text.trim().toUpperCase() !== selectedPlate) {
      setSelectedPlate(null);
    }
  };

  const handleClearSearch = () => {
    handleSelectPlate(null);
    setSearchQuery("");
    setShowSuggestions(false);
  };

  const currentCoordinate = editingCoordinate ?? selectedRecord?.coordinate;

  return (
    <ScreenContainer className="flex-1 p-4">
      <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>Mapa</Text>

        {!selectedRecord ? (
          <Text style={styles.subtitle}>
            {selectedPlate
              ? `${filteredRecords.length} registro${
                  filteredRecords.length === 1 ? "" : "s"
                }`
              : `${records.length} registros`}
          </Text>
        ) : (
          <Text style={styles.subtitle}>
            Ajusta la ubicación y guarda el registro
          </Text>
        )}
      </View>

      {!selectedRecord && (
        <View style={styles.searchContainer}>
          <View style={styles.searchRow}>
            <TextInput
              value={searchQuery}
              onChangeText={handleSearchChange}
              onFocus={() => {
                if (searchQuery.trim()) {
                  setShowSuggestions(true);
                }
              }}
              placeholder="Buscar matrícula..."
              placeholderTextColor={colors.muted}
              autoCapitalize="characters"
              autoCorrect={false}
              style={styles.searchInput}
            />

            {(searchQuery.length > 0 || selectedPlate) && (
              <Pressable
                onPress={handleClearSearch}
                style={styles.clearButton}
              >
                <Text style={styles.clearButtonText}>×</Text>
              </Pressable>
            )}
          </View>

          {showSuggestions && plateSuggestions.length > 0 && (
            <View style={styles.suggestions}>
              <FlatList
                keyboardShouldPersistTaps="handled"
                data={plateSuggestions}
                keyExtractor={(item) => item}
                renderItem={({ item }) => (
                  <Pressable
                    onPress={() => handleSelectPlate(item)}
                    style={styles.suggestion}
                  >
                    <Text style={styles.suggestionText}>{item}</Text>
                  </Pressable>
                )}
              />
            </View>
          )}

          {!selectedPlate && searchQuery.trim() === "" && (
            <Pressable
              onPress={() => handleSelectPlate(null)}
              style={styles.allButton}
            >
              <Text style={styles.allButtonText}>Todas</Text>
            </Pressable>
          )}
        </View>
      )}

      {selectedRecord && currentCoordinate && (
        <View style={styles.editBar}>
          <View style={styles.editInfo}>
            <Text style={styles.editTitle}>
              Editando {selectedRecord.plate}
            </Text>
            <Text style={styles.editCoordinates}>
              {currentCoordinate.latitude.toFixed(6)},{" "}
              {currentCoordinate.longitude.toFixed(6)}
            </Text>
          </View>

          <View style={styles.editActions}>
            <Pressable
              onPress={cancelEditing}
              disabled={saving}
              style={[styles.actionButton, styles.cancelButton]}
            >
              <Text style={styles.cancelButtonText}>Cancelar</Text>
            </Pressable>

            <Pressable
              onPress={saveEditing}
              disabled={saving}
              style={[styles.actionButton, styles.saveButton]}
            >
              <Text style={styles.saveButtonText}>
                {saving ? "Guardando..." : "Guardar"}
              </Text>
            </Pressable>
          </View>
        </View>
      )}

      <View style={styles.mapContainer}>
        {!loaded ? (
          <View style={styles.emptyState}>
            <Text style={styles.emptyText}>Cargando registros...</Text>
          </View>
        ) : groups.length === 0 && !selectedRecord ? (
          <View style={styles.emptyState}>
            <Text style={styles.emptyTitle}>Sin ubicaciones</Text>
            <Text style={styles.emptyText}>
              No hay registros con coordenadas válidas para mostrar.
            </Text>
          </View>
        ) : (
          <MapView
            ref={mapRef}
            style={StyleSheet.absoluteFill}
            mapType={mapType}
            initialRegion={initialRegion ?? undefined}
            provider={PROVIDER_GOOGLE}
            showsUserLocation
            showsMyLocationButton={false}
            moveOnMarkerPress={false}
            onMapReady={handleMapLoaded}
            onRegionChangeComplete={(region) => {
              setMapLatitudeDelta(region.latitudeDelta);
              setMapLongitudeDelta(region.longitudeDelta);
            }}
          >
            {!selectedRecord &&
              groups.map((group) => (
                <Marker
                  key={group.key}
                  coordinate={group.coordinate}
                  anchor={
                    mapLatitudeDelta <= MARKER_CLOSE_ZOOM_LATITUDE_DELTA
                      ? { x: 0.5, y: 1 }
                      : { x: 0.5, y: 0.5 }
                  }
                  image={
                    mapLatitudeDelta <= MARKER_CLOSE_ZOOM_LATITUDE_DELTA
                      ? require("../../assets/images/map-marker-pin.png")
                      : group.records.some((record) =>
                          newRecordKeys.has(getDetectionRecordKey(record)),
                        )
                        ? require("../../assets/images/map-marker-bullet-last.png")
                        : require("../../assets/images/map-marker-bullet.png")
                  }
                  title={
                    group.records.length === 1
                      ? group.records[0].plate
                      : `${group.records.length} registros`
                  }
                  description={
                    group.records.length === 1
                      ? `${group.records[0].date} ${group.records[0].time}`
                      : "Pulsa para seleccionar un registro"
                  }
                  onPress={() => handleMarkerPress(group)}
                />
              ))}

            {selectedRecord && currentCoordinate && (
              <Marker
                coordinate={currentCoordinate}
                draggable
                anchor={{ x: 0.5, y: 1 }}
                image={require("../../assets/images/map-marker-pin.png")}
                title={selectedRecord.plate}
                description="Arrastra el marcador para ajustar la ubicación"
                onDragEnd={handleDragEnd}
              />
            )}
          </MapView>
        )}

        {!selectedRecord && loaded && groups.length > 0 && (
          <Pressable
            onPress={() =>
              setMapType((current) =>
                current === "standard" ? "satellite" : "standard"
              )
            }
            accessibilityRole="button"
            accessibilityLabel={
              mapType === "standard"
                ? "Cambiar a mapa satélite"
                : "Cambiar a mapa estándar"
            }
            style={styles.mapTypeButton}
          >
            <MaterialIcons name="layers" size={24} color={colors.foreground} />
          </Pressable>
        )}
      </View>

      {selectionGroup && (
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Seleccionar registro</Text>

            <Text style={styles.modalSubtitle}>
              {selectionGroup.records.length} registros en esta ubicación
            </Text>

            <FlatList
              data={selectionGroup.records}
              keyExtractor={(item) => `${item.rowIndex}-${item.originalLine}`}
              renderItem={({ item }) => {
                const isTappedRecord =
                  selectionGroup.key === `${item.rowIndex}`;

                return (
                  <Pressable
                    onPress={() => startEditing(item)}
                    style={[
                      styles.recordItem,
                      isTappedRecord && styles.recordItemSelected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.recordPlate,
                        isTappedRecord && styles.recordPlateSelected,
                      ]}
                    >
                      {isTappedRecord ? "➤ " : ""}
                      {item.plate}
                    </Text>
                    <Text style={styles.recordDetails}>
                      {item.date} · {item.time}
                    </Text>
                  </Pressable>
                );
              }}
            />

            <Pressable
              onPress={() => setSelectionGroup(null)}
              style={styles.modalClose}
            >
              <Text style={styles.modalCloseText}>Cerrar</Text>
            </Pressable>
          </View>
        </View>
      )}
      </View>
    </ScreenContainer>
  );
}

const createStyles = (colors: ThemeColorPalette) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.surface,
    borderRadius: 12,
    overflow: "hidden",
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  title: {
    fontSize: 24,
    fontWeight: "700",
    color: colors.foreground,
  },
  subtitle: {
    marginTop: 2,
    fontSize: 13,
    color: colors.muted,
  },
  searchContainer: {
    zIndex: 10,
    paddingHorizontal: 12,
    paddingBottom: 8,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    backgroundColor: colors.background,
  },
  searchInput: {
    flex: 1,
    height: 44,
    paddingHorizontal: 12,
    color: "#007AFF",
    fontSize: 16,
  },
  clearButton: {
    width: 40,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  clearButtonText: {
    fontSize: 28,
    lineHeight: 30,
    color: colors.muted,
  },
  suggestions: {
    position: "absolute",
    left: 12,
    right: 12,
    top: 53,
    maxHeight: 220,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    overflow: "hidden",
    elevation: 6,
    shadowColor: "#000",
    shadowOpacity: 0.15,
    shadowRadius: 8,
    shadowOffset: {
      width: 0,
      height: 3,
    },
  },
  suggestion: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  suggestionText: {
    fontSize: 16,
    fontWeight: "600",
    color: colors.foreground,
  },
  allButton: {
    alignSelf: "flex-start",
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: colors.border,
  },
  allButtonText: {
    fontSize: 13,
    color: colors.foreground,
    fontWeight: "600",
  },
  editBar: {
    zIndex: 10,
    paddingHorizontal: 12,
    paddingBottom: 8,
    backgroundColor: colors.background,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  editInfo: {
    marginBottom: 8,
  },
  editTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.foreground,
  },
  editCoordinates: {
    marginTop: 2,
    fontSize: 13,
    color: colors.muted,
  },
  editActions: {
    flexDirection: "row",
    gap: 8,
  },
  actionButton: {
    flex: 1,
    minHeight: 42,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelButton: {
    backgroundColor: colors.border,
  },
  cancelButtonText: {
    color: colors.foreground,
    fontWeight: "600",
  },
  saveButton: {
    backgroundColor: "#007AFF",
  },
  saveButtonText: {
    color: "#fff",
    fontWeight: "700",
  },
  mapContainer: {
    flex: 1,
    position: "relative",
  },
  mapTypeButton: {
    position: "absolute",
    top: 12,
    right: 12,
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: colors.background,
    alignItems: "center",
    justifyContent: "center",
    elevation: 4,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 4,
    shadowOffset: {
      width: 0,
      height: 2,
    },
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 30,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: colors.foreground,
    marginBottom: 6,
  },
  emptyText: {
    textAlign: "center",
    color: colors.muted,
    fontSize: 14,
  },
  modalBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "flex-end",
    zIndex: 20,
  },
  modalCard: {
    maxHeight: "75%",
    backgroundColor: colors.background,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    padding: 18,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: "700",
    color: colors.foreground,
  },
  modalSubtitle: {
    marginTop: 4,
    marginBottom: 12,
    color: colors.muted,
    fontSize: 13,
  },
  recordItem: {
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    borderRadius: 8,
  },
  recordItemSelected: {
    backgroundColor: `${colors.error}1A`,
    borderWidth: 1,
    borderColor: colors.error,
  },
  recordPlate: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.foreground,
  },
  recordPlateSelected: {
    color: colors.error,
  },
  recordDetails: {
    marginTop: 3,
    color: colors.muted,
    fontSize: 13,
  },
  modalClose: {
    marginTop: 12,
    marginBottom: 16,
    minHeight: 44,
    borderRadius: 9,
    backgroundColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  modalCloseText: {
    color: colors.foreground,
    fontWeight: "600",
  },
});
