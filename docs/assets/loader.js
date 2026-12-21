const parts = ['app-0.txt', 'app-1.txt', 'app-2.txt', 'app-3.txt', 'app-4.txt', 'app-5.txt', 'app-6.txt', 'app-7.txt', 'app-8.txt', 'app-9.txt'];
const base = new URL('./', import.meta.url);

async function fetchText(name) {
  const response = await fetch(new URL(name, base));
  if (!response.ok) throw new Error(`Could not load ${name}: HTTP ${response.status}`);
  return response.text();
}

async function gunzipBase64(text) {
  const binary = atob(text.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function loadApp() {
  const [partTexts, extraText] = await Promise.all([
    Promise.all(parts.map(fetchText)),
    fetchText('extra.txt')
  ]);
  const [{ css, worker }, codeText] = await Promise.all([
    gunzipBase64(extraText).then((text) => JSON.parse(text)),
    gunzipBase64(partTexts.join(''))
  ]);

  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const workerUrl = URL.createObjectURL(new Blob([worker], { type: 'text/javascript' }));
  window.__STREAMDOCK_WORKER_URL__ = workerUrl;

  const code = codeText.split('new URL("segment-worker-CALGe4V9.js",import.meta.url)').join('new URL(window.__STREAMDOCK_WORKER_URL__)');
  const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try {
    await import(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

loadApp().catch((error) => {
  const toast = document.getElementById('toast');
  if (toast) {
    toast.textContent = error?.message || 'Could not load StreamDock.';
    toast.classList.add('toast-error', 'toast-visible');
  }
  throw error;
});
