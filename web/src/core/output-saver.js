function extensionOfFilename(filename) {
  const match = String(filename || '').match(/\.[a-z0-9]{1,8}$/i);
  return match ? match[0] : '.bin';
}

/**
 * Save with the File System Access API when available, otherwise fall back
 * to a Blob URL + anchor download. A user cancel from the picker is rethrown
 * as AbortError so the UI can ignore it.
 */
export async function saveBlob(blob, filename) {
  const ext = extensionOfFilename(filename);
  const mime = blob.type || 'application/octet-stream';

  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{
          description: 'Media file',
          accept: { [mime]: [ext] }
        }]
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { method: 'picker', filename: handle.name || filename };
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      // SecurityError / NotAllowedError: fall back to a Blob URL download.
    }
  }

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { method: 'blob', filename };
}
