import React, {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";

export type AppDialogButtonStyle =
  | "default"
  | "cancel"
  | "destructive";

export type AppDialogType =
  | "info"
  | "success"
  | "warning"
  | "error"
  | "confirm";

export interface AppDialogButton {
  text: string;
  style?: AppDialogButtonStyle;
  onPress?: () => void | Promise<void>;
}

export interface AppDialogConfig {
  title: string;
  message: string;
  type?: AppDialogType;
  icon?: string;
  buttons?: AppDialogButton[];
  /**
   * Si es false, el boton atras de Android no cierra el dialogo
   * (equivale a { cancelable: false } de Alert.alert).
   * Por defecto el dialogo si se puede cerrar con atras.
   */
  cancelable?: boolean;
}

interface AppDialogContextValue {
  dialog: AppDialogConfig | null;
  showDialog: (config: AppDialogConfig) => void;
  closeDialog: () => void;
}

const AppDialogContext =
  createContext<AppDialogContextValue | null>(null);

export function AppDialogProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [dialog, setDialog] =
    useState<AppDialogConfig | null>(null);
  // A16: cola FIFO de diálogos. Solo hay un diálogo visible a la vez:
  // si ya hay uno abierto, el nuevo espera en cola y se muestra al
  // cerrarse el anterior. Antes el segundo showDialog sustituía al
  // primero (p. ej. el diálogo de resultado de importar CSV pisaba el
  // de confirmación, o un error de intent se perdía). Los refs espejan
  // el estado para que showDialog/closeDialog no dependan de cierres
  // obsoletos.
  const dialogRef = useRef<AppDialogConfig | null>(null);
  const queueRef = useRef<AppDialogConfig[]>([]);

  const showDialog = useCallback(
    (config: AppDialogConfig) => {
      const normalized: AppDialogConfig = {
        ...config,
        buttons: config.buttons?.length
          ? config.buttons
          : [{ text: "Aceptar" }],
      };
      if (dialogRef.current) {
        queueRef.current.push(normalized);
        return;
      }
      dialogRef.current = normalized;
      setDialog(normalized);
    },
    []
  );

  const closeDialog = useCallback(() => {
    const next = queueRef.current.shift() ?? null;
    dialogRef.current = next;
    setDialog(next);
  }, []);

  return (
    <AppDialogContext.Provider
      value={{ dialog, showDialog, closeDialog }}
    >
      {children}
    </AppDialogContext.Provider>
  );
}

export function useAppDialog() {
  const context = useContext(AppDialogContext);

  if (!context) {
    throw new Error(
      "useAppDialog debe utilizarse dentro de AppDialogProvider"
    );
  }

  return context;
}
