const ORDER = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export function createLogger(level = 'info', { stdout = console.log, stderr = console.error } = {}) {
  const threshold = ORDER[level] ?? ORDER.info;

  const write = (levelName, stream, message, extra) => {
    if (ORDER[levelName] < threshold) return;
    let line = `[${new Date().toISOString()}] ${levelName.toUpperCase().padEnd(5)} ${message}`;
    if (extra !== undefined) {
      try {
        line += ` ${extra instanceof Error ? extra.message : JSON.stringify(extra)}`;
      } catch {
        line += ' [extra tidak bisa diserialisasi]';
      }
    }
    stream(line);
  };

  return {
    level,
    debug: (message, extra) => write('debug', stdout, message, extra),
    info: (message, extra) => write('info', stdout, message, extra),
    warn: (message, extra) => write('warn', stderr, message, extra),
    error: (message, extra) => write('error', stderr, message, extra),
  };
}

export function createNullLogger() {
  const noop = () => {};
  return { level: 'silent', debug: noop, info: noop, warn: noop, error: noop };
}
