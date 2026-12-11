import React, { memo } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';

export interface ScannedPlateItem {
  plate: string;
  isInRegistry: boolean;
  // Instante de la detección: clave estable (matrícula+timestamp) de la
  // FlatList. Las entradas antiguas sin timestamp usan el índice.
  timestamp?: number;
}

// B4: la píldora "ESCANEANDO" y la lista de matrículas se re-renderizaban
// enteras con cada flash y con cada tick de GPS porque vivían dentro del
// render de HomeScreen. Extraídas a componentes memoizados: la píldora
// solo depende de `flashing` y la lista solo de `items`/`onClear`, así un
// cambio de GPS o de flash ya no vuelve a renderizar la otra. Sin cambios
// de aspecto, flash, marco ni lógica: mismos estilos y mismos textos.
// C7: movidos aquí desde app/(tabs)/index.tsx sin tocar su contenido.
export const ScanningPill = memo(function ScanningPill({ flashing }: { flashing: boolean }) {
  return (
    <View
      style={[
        styles.videoScanningStatus,
        flashing && { backgroundColor: 'rgba(255, 255, 255, 0.95)' },
      ]}
    >
      <View style={[styles.videoDot, flashing && { backgroundColor: '#FF3B30' }]} />
      <Text style={[styles.videoScanningText, flashing && { color: '#FF3B30' }]}>ESCANEANDO</Text>
    </View>
  );
});

const ScannedPlateRow = memo(function ScannedPlateRow({ item }: { item: ScannedPlateItem }) {
  return (
    <Text style={[styles.plateText, item.isInRegistry && styles.plateTextInRegistry]}>
      {item.plate}
    </Text>
  );
});

export const ScannedPlatesList = memo(function ScannedPlatesList({ items, onClear }: { items: ScannedPlateItem[]; onClear: () => void }) {
  return (
    <View style={styles.platesContainer} pointerEvents="box-none">
      <View style={styles.platesHeader}>
        <Text style={styles.platesTitle}>Matrículas Detectadas:</Text>
        {items.length > 0 && (
          <TouchableOpacity onPress={onClear} style={styles.clearCircleButton}>
            <MaterialIcons name="close" size={16} color="white" />
          </TouchableOpacity>
        )}
      </View>
      <FlatList
        style={styles.platesScrollView}
        data={items}
        keyExtractor={(item, index) => `${item.plate}-${item.timestamp ?? index}`}
        renderItem={({ item }) => <ScannedPlateRow item={item} />}
        ListEmptyComponent={<Text style={styles.plateText}>Ninguna matrícula detectada aún.</Text>}
        initialNumToRender={20}
        maxToRenderPerBatch={20}
        windowSize={5}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  videoScanningStatus: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 15, paddingHorizontal: 23, borderRadius: 30, backgroundColor: 'rgba(255, 59, 48, 0.9)' },
  videoDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: 'white' },
  videoScanningText: { color: 'white', fontSize: 15, fontWeight: '800', letterSpacing: 0.5 },
  platesContainer: { backgroundColor: 'rgba(0,0,0,0.7)', width: '90%', maxHeight: 120, borderRadius: 10, padding: 10 },
  platesHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 },
  platesTitle: { color: 'white', fontSize: 16, fontWeight: 'bold' },
  clearCircleButton: { width: 26, height: 26, borderRadius: 13, backgroundColor: 'rgba(255,255,255,0.3)', justifyContent: 'center', alignItems: 'center' },
  platesScrollView: { maxHeight: 80 },
  plateText: { color: 'white', fontSize: 16, marginVertical: 2 },
  plateTextInRegistry: { color: '#FF3B30', fontWeight: 'bold' },
});
