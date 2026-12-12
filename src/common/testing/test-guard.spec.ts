import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

// Verifica el blindaje de test/setup-unit.ts: si alguien lo rompe, esta
// prueba falla antes de que otra prueba pueda tocar producción.
describe('Blindaje de las pruebas (test/setup-unit.ts)', () => {
  const projectRoot = path.resolve(__dirname, '..', '..', '..');
  const envFiles = [
    path.join(projectRoot, '.env'),
    path.join(projectRoot, '..', '.env'),
  ].filter((file) => fs.existsSync(file));

  function connectOutcome(
    options: net.NetConnectOpts,
  ): Promise<'connected' | Error> {
    return new Promise((resolve) => {
      const socket = net.connect(options);
      socket.once('connect', () => {
        socket.destroy();
        resolve('connected');
      });
      socket.once('error', (error) => resolve(error));
    });
  }

  it('points DATABASE_URL to a closed local port, never to the real database', () => {
    expect(process.env.DATABASE_URL).toBe(
      'postgresql://pruebas:pruebas@127.0.0.1:1/bloqueada_en_pruebas',
    );
    expect(process.env.NODE_ENV).toBe('test');
  });

  it('blocks TCP connections to external hosts with an explicit error', async () => {
    const outcome = await connectOutcome({ host: 'api.ycloud.com', port: 443 });

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain(
      '[pruebas] Conexión bloqueada',
    );
  });

  it('blocks fetch() to external APIs', async () => {
    await expect(fetch('https://api.openai.com/v1/models')).rejects.toThrow();
  });

  it('still allows loopback connections (supertest, local servers)', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as net.AddressInfo;

    try {
      await expect(connectOutcome({ host: '127.0.0.1', port })).resolves.toBe(
        'connected',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps the real credentials out even if the .env file is loaded later', () => {
    // dotenv (lo que usa ConfigModule) no sobrescribe variables ya definidas.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dotenv = require('dotenv') as typeof import('dotenv');

    for (const file of envFiles) {
      dotenv.config({ path: file, quiet: true } as Parameters<
        typeof dotenv.config
      >[0]);
    }

    expect(process.env.DATABASE_URL).toBe(
      'postgresql://pruebas:pruebas@127.0.0.1:1/bloqueada_en_pruebas',
    );
    for (const key of [
      'JWT_ACCESS_SECRET',
      'CREDENTIAL_ENCRYPTION_KEY',
      'META_ADS_ACCESS_TOKEN',
      'RABBITMQ_URL',
    ]) {
      expect(process.env[key] ?? '').toBe('');
    }
  });
});
