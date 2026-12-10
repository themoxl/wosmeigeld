import { Clipboard } from "react-native";

/**
 * Text in die Zwischenablage legen. Liefert false, wenn das nicht ging.
 *
 * Bewusst die Zwischenablage aus dem React-Native-Kern und keine neue
 * Bibliothek: das native Modul (ClipboardModule, ein Turbo-Modul) steckt in
 * jeder bereits ausgelieferten APK, ein `expo-clipboard` braeuchte dagegen
 * einen neuen nativen Build. Der Kern-Weg ist als "deprecated" markiert, weil
 * er irgendwann aus react-native herausfaellt - genau dann wird nur diese
 * Datei auf `expo-clipboard` umgestellt (Abhaengigkeit + neuer Build).
 *
 * Wo diese Funktion benutzt wird, bleibt der Wert zusaetzlich `selectable`:
 * langes Tippen ist der Rueckweg, falls die Zwischenablage einmal fehlt
 * (siehe die Begruendung in app/versicherung/[id].tsx).
 */
export function copyToClipboard(value: string): boolean {
  try {
    Clipboard.setString(value);
    return true;
  } catch {
    return false;
  }
}
