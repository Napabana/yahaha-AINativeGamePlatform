// WHATWG line endings. A CR ends the line immediately and consumes one following LF.
export function sseFramer(limit, event, fail, metrics = {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '', afterCR = false, data = [], dataBytes = 0;
  const count = (key) => { metrics[key] = (metrics[key] ?? 0) + 1; };
  function dispatch(atEOF) {
    if (!data.length) return;
    metrics.wireFrameBytes = dataBytes - 1;
    metrics.wireFrameAtEOF = Number(atEOF);
    const text = data.join('\n');
    data = [];
    dataBytes = 0;
    event(text, atEOF);
  }
  function line(value) {
    if (!value) return dispatch(false);
    if (value !== 'data' && !value.startsWith('data:')) return;
    const part = value.slice(5).replace(/^ /, '');
    dataBytes += Buffer.byteLength(part) + 1;
    if (dataBytes > limit) throw fail('ROLE_RESPONSE_EVENT_BYTES');
    data.push(part);
  }
  function consume(text, stop) {
    let start = 0;
    for (let i = 0; i < text.length && !stop(); i++) {
      const char = text[i];
      if (afterCR) {
        afterCR = false;
        if (char === '\n') { count('wireCRLF'); start = i + 1; continue; }
        count('wireCR');
      }
      if (char !== '\r' && char !== '\n') continue;
      if (char === '\n') count('wireLF');
      else afterCR = true;
      line(pending + text.slice(start, i));
      pending = '';
      start = i + 1;
    }
    if (!stop()) {
      pending += text.slice(start);
      if (pending.length > limit) throw fail('ROLE_RESPONSE_EVENT_BYTES');
    }
  }
  return {
    push(bytes, stop = () => false) {
      let text;
      try { text = decoder.decode(bytes, { stream: true }); } catch { throw fail('ROLE_WIRE_UTF8'); }
      consume(text, stop);
    },
    end(stop = () => false) {
      let text;
      try { text = decoder.decode(); } catch { throw fail('ROLE_STREAM_CUT'); }
      metrics.wireEOF = 1;
      consume(text, stop);
      if (afterCR) count('wireCR');
      if (stop()) return;
      if (pending) line(pending);
      if (!stop()) dispatch(true);
    },
  };
}
