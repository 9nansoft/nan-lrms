// Agent config path & parsing — ensures packaged binaries (pkg / bun) look
// beside process.execPath instead of inside their virtual snapshot filesystem.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, scriptDir } from '../../../agent/src/config';

describe('scriptDir', () => {
  it('uses process.execPath when argv[1] is a pkg Windows snapshot path', () => {
    expect(scriptDir('C:\\snapshot\\agent\\dist\\agent.cjs', '/tmp/nn-lrms/nn-lrms-agent.exe')).toBe(
      resolve('/tmp/nn-lrms'),
    );
  });

  it('uses process.execPath when argv[1] is a pkg POSIX snapshot path', () => {
    expect(scriptDir('/snapshot/agent/dist/agent.cjs', '/opt/nn-lrms/nn-lrms-agent')).toBe(
      resolve('/opt/nn-lrms'),
    );
  });

  it('uses process.execPath when argv[1] is a Bun virtual path', () => {
    expect(scriptDir('/$bunfs/root/agent', '/opt/nn-lrms/agent')).toBe(resolve('/opt/nn-lrms'));
  });

  it('uses process.execPath whenever process.pkg is defined', () => {
    (process as { pkg?: unknown }).pkg = { entrypoint: '/snapshot/agent.cjs' };
    try {
      expect(scriptDir('/some/virtual/path.cjs', '/opt/nn-lrms/nn-lrms-agent')).toBe(
        resolve('/opt/nn-lrms'),
      );
    } finally {
      delete (process as { pkg?: unknown }).pkg;
    }
  });

  it('uses argv[1] directory for a plain Node script', () => {
    expect(scriptDir('/opt/nn-lrms-agent/dist/agent.mjs', '/usr/bin/node')).toBe(
      resolve('/opt/nn-lrms-agent/dist'),
    );
  });
});

describe('loadConfig', () => {
  let work: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'nn-lrms-agent-cfg-'));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('parses valid config and strips trailing slashes', () => {
    const file = join(work, 'agent.config.json');
    writeFileSync(
      file,
      JSON.stringify({
        serverUrl: 'https://lrms.example.th/',
        apiKey: 'kklrms_abc',
        intervalMinutes: 5,
        localGateway: 'http://127.0.0.1:45012/',
        gatewayToken: 'gw-secret',
        marketplaceToken: 'mkt-123',
      }),
    );

    expect(loadConfig(file)).toEqual({
      serverUrl: 'https://lrms.example.th',
      apiKey: 'kklrms_abc',
      intervalMinutes: 5,
      source: 'gateway',
      localGateway: 'http://127.0.0.1:45012',
      gatewayToken: 'gw-secret',
      marketplaceToken: 'mkt-123',
    });
  });

  it('rejects config missing gatewayToken', () => {
    const file = join(work, 'agent.config.json');
    writeFileSync(
      file,
      JSON.stringify({
        serverUrl: 'https://lrms.example.th',
        apiKey: 'kklrms_abc',
      }),
    );

    expect(() => loadConfig(file)).toThrow(/gatewayToken/);
  });

  describe('source: database', () => {
    const base = { serverUrl: 'https://lrms.example.th', apiKey: 'kklrms_abc', source: 'database' };
    const database = {
      type: 'mysql',
      host: '192.168.1.10',
      user: 'nnlrms',
      password: 'pw',
      database: 'hos',
    };
    const write = (value: unknown): string => {
      const file = join(work, 'agent.config.json');
      writeFileSync(file, JSON.stringify(value));
      return file;
    };

    it('needs no gateway token and fills the defaults', () => {
      expect(loadConfig(write({ ...base, database }))).toEqual({
        serverUrl: 'https://lrms.example.th',
        apiKey: 'kklrms_abc',
        intervalMinutes: 5,
        source: 'database',
        database: {
          ...database,
          port: 3306,
          ssl: false,
          maxConnections: 2,
          queryTimeoutSeconds: 60,
        },
      });
    });

    it('defaults the port by database type', () => {
      const config = loadConfig(write({ ...base, database: { ...database, type: 'postgresql' } }));
      expect(config.source === 'database' && config.database.port).toBe(5432);
    });

    it('caps the connections so a typo cannot flood the HOSxP database', () => {
      const config = loadConfig(write({ ...base, database: { ...database, maxConnections: 50 } }));
      expect(config.source === 'database' && config.database.maxConnections).toBe(5);
    });

    it('accepts the three TLS settings and nothing else', () => {
      const ssl = (value: unknown) => {
        const config = loadConfig(write({ ...base, database: { ...database, ssl: value } }));
        return config.source === 'database' && config.database.ssl;
      };
      expect(ssl(true)).toBe(true);
      expect(ssl('skip-verify')).toBe('skip-verify');
      expect(() => ssl('yes')).toThrow(/database\.ssl/);
    });

    it('names the field that is missing', () => {
      expect(() => loadConfig(write(base))).toThrow(/"database"/);
      expect(() => loadConfig(write({ ...base, database: { ...database, host: '' } }))).toThrow(
        /database\.host/,
      );
      expect(() =>
        loadConfig(write({ ...base, database: { ...database, type: 'oracle' } })),
      ).toThrow(/database\.type/);
    });

    it('rejects an unknown source', () => {
      expect(() => loadConfig(write({ ...base, source: 'db' }))).toThrow(/"source"/);
    });
  });
});

describe('the shipped config templates', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nn-lrms-template-'));
    path = join(dir, 'agent.config.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(['agent/package/agent.example.json', 'agent/config.example.json'])(
    '%s shows both sources, and only "source" has to change to switch',
    (template) => {
      const sample = JSON.parse(readFileSync(resolve(__dirname, '../../..', template), 'utf8'));
      const load = (changes: Record<string, unknown>) => {
        writeFileSync(path, JSON.stringify({ ...sample, ...changes }));
        return loadConfig(path);
      };
      const database = { ...sample.database, password: 'pw' };

      // The unused half may stay a sample; the used half may not.
      expect(load({ gatewayToken: 'g' }).source).toBe('gateway');
      expect(load({ source: 'database', database }).source).toBe('database');
      expect(() => load({})).toThrow(/gatewayToken.*ค่าตัวอย่าง/);
      expect(() => load({ source: 'database' })).toThrow(/password.*ค่าตัวอย่าง/);
    },
  );
});
