import React, { useMemo } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

import { AppDialogOverlay } from '@/components/app-dialog-overlay';
import type { ThemeColorPalette } from '@/constants/theme';
import { isValidSpanishPlate } from '@/lib/license-plate';

export interface ManualEntryModalProps {
  visible: boolean;
  plate: string;
  coordinates: string;
  date: string;
  time: string;
  /** La matrícula ya está en el registro importado. */
  isPlateInRegistry: boolean;
  onPlateChange: (value: string) => void;
  onCoordinatesChange: (value: string) => void;
  onDateChange: (value: string) => void;
  onTimeChange: (value: string) => void;
  onClose: () => void;
  onSave: () => void;
  colors: ThemeColorPalette;
  dialog: React.ComponentProps<typeof AppDialogOverlay>['dialog'];
  onCloseDialog: () => void;
}

// C7: modal de entrada manual extraído de app/(tabs)/registros.tsx sin
// tocar su contenido: mismos textos, mismas validaciones y mismos
// estilos (que ahora se construyen aquí con los colores del tema).
export function ManualEntryModal({
  visible,
  plate,
  coordinates,
  date,
  time,
  isPlateInRegistry,
  onPlateChange,
  onCoordinatesChange,
  onDateChange,
  onTimeChange,
  onClose,
  onSave,
  colors,
  dialog,
  onCloseDialog,
}: ManualEntryModalProps) {
  const styles = useMemo(() => createStyles(colors), [colors]);
  // A15: el placeholder es "1234 BCD" con espacio; la validación y el
  // borde usan la matrícula sin espacios ("1234BCD", 7 caracteres).
  const normalizedPlate = plate.replace(/\s/g, '').toUpperCase();

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={styles.modalOverlay}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={24}
      >
        <ScrollView
          contentContainerStyle={styles.modalScrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.modalContent}>
            <Text style={styles.modalTitleText}>Añadir registro manual</Text>

            <Text style={styles.inputLabel}>Matrícula:</Text>
            <TextInput
              style={[
                styles.textInput,
                normalizedPlate.length > 0 &&
                !isValidSpanishPlate(normalizedPlate)
                  ? styles.textInputInvalid
                  : normalizedPlate.length > 0 && isPlateInRegistry
                    ? styles.textInputInRegistry
                    : normalizedPlate.length > 0
                      ? styles.textInputValid
                      : null,
              ]}
              value={plate}
              onChangeText={(value) => onPlateChange(value.toUpperCase())}
              placeholder="Ej.: 1234 BCD"
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={8}
            />

            {normalizedPlate.length > 0 &&
              !isValidSpanishPlate(normalizedPlate) && (
                <Text style={styles.validationErrorText}>
                  Introduce 4 números y 3 letras válidas.
                </Text>
              )}

            {isValidSpanishPlate(normalizedPlate) &&
              !isPlateInRegistry && (
                <Text style={styles.validationWarningText}>
                  Esta matrícula no figura en el registro importado. Puedes continuar y guardar la detección manual.
                </Text>
              )}

            <Text style={styles.inputLabel}>Coordenadas GPS (latitud,longitud):</Text>
            <TextInput
              style={styles.textInput}
              value={coordinates}
              onChangeText={onCoordinatesChange}
              placeholder="40.340719,-3.666870"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.modalHelpText}>
              También se admiten comas decimales españolas.
            </Text>

            <Text style={styles.inputLabel}>Fecha (DD/MM/AAAA):</Text>
            <TextInput
              style={styles.textInput}
              value={date}
              onChangeText={onDateChange}
              placeholder="DD/MM/AAAA"
              keyboardType="numbers-and-punctuation"
            />

            <Text style={styles.inputLabel}>Hora (HH:mm:ss):</Text>
            <TextInput
              style={styles.textInput}
              value={time}
              onChangeText={onTimeChange}
              placeholder="HH:mm:ss"
              keyboardType="numbers-and-punctuation"
            />

            <View style={styles.modalButtonsRow}>
              <TouchableOpacity
                style={[styles.modalButton, styles.modalButtonCancel]}
                onPress={onClose}
              >
                <Text style={styles.modalButtonText}>Cancelar</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalButton, styles.modalButtonSave]}
                onPress={onSave}
              >
                <Text style={styles.modalButtonText}>Guardar</Text>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
      <AppDialogOverlay dialog={dialog} onClose={onCloseDialog} />
    </Modal>
  );
}

const createStyles = (colors: ThemeColorPalette) => StyleSheet.create({
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', paddingHorizontal: 20 },
  modalScrollContent: { flexGrow: 1, justifyContent: 'center', paddingVertical: 24 },
  modalContent: { backgroundColor: colors.background, borderRadius: 12, padding: 20, width: '100%', maxWidth: 400, alignSelf: 'center' },
  modalTitleText: { fontSize: 18, fontWeight: 'bold', marginBottom: 16, textAlign: 'center', color: colors.foreground },
  inputLabel: { fontSize: 14, fontWeight: '600', color: colors.foreground, marginBottom: 6 },
  textInput: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10, fontSize: 15, marginBottom: 16, backgroundColor: colors.background, color: '#007AFF' },
  textInputValid: { borderColor: colors.success },
  textInputInvalid: { borderColor: colors.error },
  textInputInRegistry: { borderColor: colors.warning },
  validationErrorText: { color: colors.error, fontSize: 13, marginTop: -10, marginBottom: 12 },
  validationWarningText: { color: colors.warning, fontSize: 13, fontWeight: '600', marginTop: -8, marginBottom: 12 },
  modalHelpText: { color: colors.muted, fontSize: 12, marginTop: -10, marginBottom: 12 },
  modalButtonsRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  modalButton: { flex: 1, paddingVertical: 12, borderRadius: 8, alignItems: 'center', marginHorizontal: 6 },
  modalButtonCancel: { backgroundColor: colors.muted },
  modalButtonSave: { backgroundColor: '#007AFF' },
  modalButtonText: { color: 'white', fontSize: 16, fontWeight: '600' },
});
