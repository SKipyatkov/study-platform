/** HTML is served only with the opaque-origin sandbox CSP from app.mjs. */
export function javascriptPreview(code) {
  // Escape the HTML raw-text terminator in JS string literals/comments while
  // preserving a real closing tag for the script element we create below.
  const script = code.replace(/<\/script/gi, '<\\/script');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>Результат JavaScript</title>
<style>body{font:15px/1.6 ui-monospace,monospace;margin:24px;color:#1e293b}pre{white-space:pre-wrap;overflow-wrap:anywhere}h1{font:600 18px system-ui}</style></head>
<body><h1>Консоль JavaScript</h1><pre id="console-output" aria-live="polite"></pre>
<script>
(() => {
  const output = document.getElementById('console-output');
  const format = value => {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value) ?? String(value); }
    catch { return String(value); }
  };
  const write = (kind, args) => {
    output.textContent += (kind === 'log' ? '' : kind + ': ') + args.map(format).join(' ') + '\\n';
  };
  for (const kind of ['log', 'info', 'warn', 'error']) {
    const original = console[kind].bind(console);
    console[kind] = (...args) => { write(kind, args); original(...args); };
  }
  window.addEventListener('error', event => write('Ошибка', [event.message]));
  window.addEventListener('unhandledrejection', event => write('Ошибка', [event.reason]));
})();
</script>
<script>
${script}
</script>
</body></html>`;
}
