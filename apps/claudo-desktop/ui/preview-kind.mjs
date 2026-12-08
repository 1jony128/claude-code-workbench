const types = new Map([
  ['html', ['html', 'text/html']], ['htm', ['html', 'text/html']],
  ['pdf', ['pdf', 'application/pdf']], ['mp4', ['video', 'video/mp4']],
  ['m4v', ['video', 'video/mp4']], ['webm', ['video', 'video/webm']], ['ogv', ['video', 'video/ogg']],
]);

export function previewType(path) {
  const match = /\.([a-z\d]+)$/i.exec(path);
  const type = match && types.get(match[1].toLowerCase());
  return type ? { kind: type[0], mime: type[1] } : null;
}

const imageTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['avif', 'image/avif'], ['bmp', 'image/bmp'],
]);

export function chatMediaType(path) {
  const mime = imageTypes.get(/\.([a-z\d]+)$/i.exec(path)?.[1].toLowerCase());
  if (mime) return { kind: 'image', mime };
  const type = previewType(path);
  return type?.kind === 'video' ? type : null;
}
