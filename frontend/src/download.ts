/**
 * Hand a file the API produced to the browser's downloads. The access token travels in a
 * header, so a plain link cannot fetch the file; the page fetches it and saves the bytes.
 */
export function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoke once the click has been handled, so the memory is released.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
