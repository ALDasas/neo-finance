import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Writes the backup to the app's cache and opens the system share sheet (Drive, WhatsApp, Files...). */
export async function shareBackup(json: string, now: Date): Promise<string> {
  const uri = `${FileSystem.cacheDirectory}neo-backup-${stamp(now)}.json`;
  await FileSystem.writeAsStringAsync(uri, json, { encoding: FileSystem.EncodingType.UTF8 });
  if (!(await Sharing.isAvailableAsync())) throw new Error('المشاركة مش متاحة على الجهاز ده.');
  await Sharing.shareAsync(uri, { mimeType: 'application/json', dialogTitle: 'حفظ نسخة NEO الاحتياطية' });
  return uri;
}

/** Lets the user pick a backup file; returns its text, or null if they cancelled. */
export async function pickBackupText(): Promise<string | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: ['application/json', 'text/plain', '*/*'], copyToCacheDirectory: true });
  if (res.canceled || !res.assets?.[0]) return null;
  return FileSystem.readAsStringAsync(res.assets[0].uri, { encoding: FileSystem.EncodingType.UTF8 });
}

/** Writes a safety snapshot into the app's private document folder (survives app updates; never shared automatically). */
export async function saveSnapshot(json: string, name: string): Promise<string> {
  const uri = `${FileSystem.documentDirectory}${name}`;
  await FileSystem.writeAsStringAsync(uri, json, { encoding: FileSystem.EncodingType.UTF8 });
  const back = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.UTF8 });
  if (back.length !== json.length) throw new Error('Snapshot verification failed');
  return uri;
}
