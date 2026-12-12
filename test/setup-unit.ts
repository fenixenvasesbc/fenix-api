/**
 * Blindaje de las pruebas (se carga antes de cada archivo de pruebas, ver
 * `jest.setupFiles` en package.json y test/jest-e2e.json).
 *
 * Fenix solo tiene un entorno: producción. Los `.env` de este equipo tienen
 * credenciales reales (base de datos, YCloud/WhatsApp, Meta, OpenAI, Dify,
 * RabbitMQ, Cloudinary). Una prueba nunca debe poder usarlas, ni por error:
 *
 * 1. Credenciales: toda variable sensible (de process.env o de los `.env`)
 *    queda definida como cadena vacía. dotenv/ConfigModule no sobrescriben
 *    una variable ya definida, así que aunque algo cargue el `.env`, el
 *    valor real no llega a la prueba. Las no sensibles se eliminan para que
 *    el código use sus valores por defecto.
 * 2. Base de datos: DATABASE_URL apunta a un puerto local cerrado.
 * 3. Red: cualquier conexión TCP/TLS a un host que no sea esta máquina
 *    falla con un error explícito. Se permite loopback (supertest levanta
 *    un servidor local) y las tuberías locales (IPC).
 *
 * Si una prueba falla con "[pruebas] Conexión bloqueada", está intentando
 * salir a la red: hay que simular esa dependencia, no quitar este bloqueo.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

const SENSITIVE_ENV =
  /(SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|DATABASE|_URL$|_URI$|_DSN$|ACCOUNT_ID|DATASET)/i;

export const BLOCKED_DATABASE_URL =
  'postgresql://pruebas:pruebas@127.0.0.1:1/bloqueada_en_pruebas';

function envFileKeys(file: string): string[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map(
        (line) =>
          /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1],
      )
      .filter((key): key is string => Boolean(key));
  } catch {
    return [];
  }
}

const projectRoot = path.resolve(__dirname, '..');
const envKeys = new Set([
  ...Object.keys(process.env),
  ...envFileKeys(path.join(projectRoot, '.env')),
  ...envFileKeys(path.join(projectRoot, '..', '.env')),
]);
const fromEnvFiles = new Set([
  ...envFileKeys(path.join(projectRoot, '.env')),
  ...envFileKeys(path.join(projectRoot, '..', '.env')),
]);

for (const key of envKeys) {
  if (SENSITIVE_ENV.test(key)) {
    process.env[key] = '';
  } else if (fromEnvFiles.has(key)) {
    delete process.env[key];
  }
}
process.env.DATABASE_URL = BLOCKED_DATABASE_URL;
process.env.NODE_ENV = 'test';

const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  '0.0.0.0',
  '::',
]);

type ConnectTarget = { host?: string; path?: string };

function connectTarget(args: unknown[]): ConnectTarget {
  const [first, second] = args;
  if (typeof first === 'string' && Number.isNaN(Number(first)))
    return { path: first };
  if (Array.isArray(first)) return connectTarget(first);
  if (first && typeof first === 'object') {
    const options = first as { host?: string; path?: string };
    if (options.path) return { path: options.path };
    return { host: options.host ?? 'localhost' };
  }
  return { host: typeof second === 'string' ? second : 'localhost' };
}

// Se guarda para reaplicarla con `.apply(this, args)` en las conexiones permitidas.
// eslint-disable-next-line @typescript-eslint/unbound-method
const originalConnect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function guardedConnect(
  this: net.Socket,
  ...args: unknown[]
) {
  const target = connectTarget(args);
  const host = target.host?.replace(/^\[|\]$/g, '').toLowerCase();

  if (target.path || (host && LOOPBACK_HOSTS.has(host))) {
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(
      this,
      args,
    ) as net.Socket;
  }

  const error = Object.assign(
    new Error(
      `[pruebas] Conexión bloqueada a "${target.host}": las pruebas no pueden salir a la red ` +
        '(solo existe producción). Simula esta dependencia con un mock.',
    ),
    { code: 'ECONNREFUSED' },
  );
  process.nextTick(() => this.destroy(error));
  return this;
} as typeof net.Socket.prototype.connect;
