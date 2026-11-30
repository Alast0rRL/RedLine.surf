/** Буфер обмена принимает картинки только как PNG: JPEG/WebP перегоняем через canvas. */
async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas');
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('png'))), 'image/png'),
    );
  } finally {
    bitmap.close();
  }
}

export function canCopyImage(): boolean {
  return typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function';
}

/**
 * Копирует картинку по ссылке (обычно blob: расшифрованного вложения).
 * ClipboardItem получает обещание сразу — Safari пускает запись только синхронно из нажатия.
 */
export async function copyImage(url: string | Promise<string>): Promise<void> {
  const png = Promise.resolve(url)
    .then((u) => fetch(u))
    .then((r) => {
      if (!r.ok) throw new Error('fetch');
      return r.blob();
    })
    .then(asPng);
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}
