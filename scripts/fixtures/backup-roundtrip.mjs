import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { PDFDocument } from 'pdf-lib';
import { openPromise } from 'yauzl';
import { ZipFile } from 'yazl';

const dbPath = (root) => join(root, 'data/openwebprint.sqlite');
const sha = (data) => createHash('sha256').update(data).digest('hex');

async function unpack(path) {
  const zip = await openPromise(path, { autoClose: false });
  try {
    const data = new Map();
    for await (const entry of zip.eachEntry())
      data.set(entry.fileName, await buffer(await zip.openReadStreamPromise(entry)));
    return data;
  } finally {
    zip.close();
  }
}

async function repack(path, data, manifest, links = new Set()) {
  const zip = new ZipFile();
  const output = pipeline(zip.outputStream, createWriteStream(path));
  for (const [name, bytes] of data)
    zip.addBuffer(name === 'manifest.json' ? Buffer.from(JSON.stringify(manifest)) : bytes, name, {
      mode: links.has(name) ? 0o120777 : 0o100600,
      compress: false,
    });
  zip.end();
  await output;
}

export async function testBackup({ run, root, temporary, base }) {
  const credentials = { username: 'Backup Tester', password: 'a disposable test password' };
  const headers = { Origin: base, 'x-openwebprint': '1', 'Content-Type': 'application/json' };
  const post = (path) =>
    fetch(`${base}/api/${path}`, { method: 'POST', headers, body: JSON.stringify(credentials) });
  const account = await post('users');
  assert.equal(account.status, 201, await account.text());
  const login = async () => {
    const response = await post('login');
    assert.equal(response.status, 200, await response.text());
    return response.headers.get('set-cookie').split(';')[0];
  };
  const session = async (Cookie) =>
    (await fetch(`${base}/api/session`, { headers: { Cookie } })).json();
  const oldCookie = await login();
  assert.equal((await session(oldCookie)).authenticated, true);

  const archive = join(temporary, 'Instance backup.zip');
  for (const action of ['backup', 'restore'])
    assert.match(await run(action, ['--archive', archive], false), /Stop openwebprint/);
  await assert.rejects(stat(archive), { code: 'ENOENT' });
  await run('stop');

  const current = join(await realpath(temporary), 'Current scan folder');
  const previous = join(await realpath(temporary), 'Previous scan folder');
  const restored = join(temporary, 'Restored installation');
  const failed = join(temporary, 'Rejected restore');
  const printId = randomUUID();
  const scanId = randomUUID();
  const originalDir = join(previous, `${scanId}.pages`);
  const originalPdf = join(originalDir, 'published/document.pdf');
  const originalPage = join(originalDir, 'published/page.png');
  const recoveryDir = join(originalDir, 'recoverable');
  const recoveryPage = join(recoveryDir, 'recovered.png');
  const workDir = join(originalDir, 'unfinished');
  const printPdf = join(root, 'data/files', `${printId}.pdf`);
  const unrelated = join(previous, 'unrelated.txt');
  const sourceDocument = await PDFDocument.create();
  sourceDocument.addPage();
  const pdf = Buffer.from(await sourceDocument.save());
  for (const directory of [current, dirname(originalPdf), recoveryDir, workDir])
    await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(printPdf, pdf),
    writeFile(originalPdf, pdf),
    writeFile(originalPage, 'retained page fixture'),
    writeFile(recoveryPage, 'recoverable page fixture'),
    writeFile(join(workDir, 'partial'), 'excluded partial acquisition'),
    writeFile(unrelated, 'excluded unrelated file'),
  ]);
  const db = new DatabaseSync(dbPath(root));
  const now = new Date().toISOString();
  const deviceId = randomUUID();
  const jobs = [
    {
      id: printId,
      kind: 'print',
      status: 'processing',
      filePath: printPdf,
      externalId: 'old-queue-17',
    },
    {
      id: scanId,
      kind: 'scan',
      status: 'processing',
      filePath: originalPdf,
      scanDirectory: originalDir,
      scanWorkPath: workDir,
      scanPages: [{ id: randomUUID(), path: originalPage, rotation: 0 }],
      scanRecovery: {
        revision: randomUUID(),
        directory: recoveryDir,
        pages: [{ id: randomUUID(), path: recoveryPage, rotation: 0, number: 2 }],
      },
    },
  ];
  try {
    db.prepare("INSERT OR REPLACE INTO settings VALUES ('scan-root', ?)").run(current);
    db.exec("UPDATE settings SET value='hardware' WHERE key='mode'");
    for (const job of jobs)
      db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?)').run(
        job.id,
        'hardware',
        now,
        JSON.stringify({
          deviceId,
          deviceName: 'Disposable fixture',
          title: 'Backup sample',
          hasFile: true,
          mode: 'hardware',
          createdAt: now,
          updatedAt: now,
          options: {},
          ...job,
        }),
      );
    // Keep committed fixture data in WAL through backup; copying only the
    // main SQLite file would miss these jobs and the current storage setting.
    assert.ok((await stat(dbPath(root) + '-wal')).size > 0);
    const missing = join(temporary, 'Must not exist.zip');
    await rename(originalPage, originalPage + '.absent');
    try {
      assert.match(await run('backup', ['--archive', missing], false), /ENOENT/);
      await assert.rejects(stat(missing), { code: 'ENOENT' });
    } finally {
      await rename(originalPage + '.absent', originalPage);
    }
    const result = await run('backup', ['--archive', archive]);
    assert.ok(result.includes(current) && result.includes(previous));
    assert.match(result, /Excluded: unreferenced files/);
    const livePrint = JSON.parse(db.prepare('SELECT data FROM jobs WHERE id=?').get(printId).data);
    assert.equal(livePrint.externalId, 'old-queue-17', 'Backup must not edit the source');
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
  } finally {
    db.close();
  }

  assert.equal((await stat(archive)).mode & 0o777, 0o600);
  const bytes = await readFile(archive);
  assert.match(await run('backup', ['--archive', archive], false), /EEXIST/);
  assert.deepEqual(await readFile(archive), bytes);
  assert.match(await run('restore', ['--archive', archive], false), /empty installation directory/);

  const entries = await unpack(archive);
  const inventory = JSON.parse(entries.get('manifest.json'));
  assert.deepEqual(new Set(inventory.externalScanRoots), new Set([current, previous]));
  const externalPdf = inventory.files.find(({ name }) => name.endsWith('/document.pdf')).name;
  assert.equal(entries.size, 7); // Manifest, config, SQLite, PDF/page/recovery, internal PDF.
  const failedRestore = async (path, message) => {
    assert.match(await run('restore', ['--root', failed, '--archive', path], false), message);
    assert.deepEqual(await readdir(failed), [], 'A rejected restore must not publish files');
  };
  const broken = join(temporary, 'Rejected backup.zip');
  const reject = async (change, message) => {
    const altered = new Map(entries);
    const manifest = structuredClone(inventory);
    const links = new Set();
    await change(altered, manifest, links);
    await repack(broken, altered, manifest, links);
    await failedRestore(broken, message);
  };
  await writeFile(broken, bytes.subarray(0, -40));
  await failedRestore(broken, /central directory|invalid|end of/i);
  await reject((data) => data.set(externalPdf, Buffer.alloc(pdf.length)), /Checksum mismatch/);
  await reject((data) => data.delete(externalPdf), /inventory mismatch/);
  await reject((data, manifest) => {
    data.delete(externalPdf);
    manifest.files = manifest.files.filter(({ name }) => name !== externalPdf);
  }, /Referenced document missing/);
  await reject((_data, manifest) => {
    manifest.formatVersion++;
  }, /Unsupported backup format/);
  await reject((_data, manifest) => {
    manifest.applicationVersion = '999.0.0';
  }, /Incompatible backup application/);
  await reject(
    (_data, _manifest, links) => links.add(externalPdf),
    /Unsafe or duplicate backup entry/,
  );
  await reject((data) => data.set('data/SAFE/outside.zip', Buffer.alloc(0)), /inventory mismatch/);
  const unsafe = Buffer.from(await readFile(broken));
  // yazl refuses traversal paths; mutate both ZIP headers after packing.
  assert.ok(unsafe.includes('data/SAFE/outside.zip'));
  const pattern = Buffer.from('data/SAFE/outside.zip');
  for (let i = unsafe.indexOf(pattern); i !== -1; i = unsafe.indexOf(pattern, i + pattern.length))
    unsafe.write('../../ABC/outside.zip', i);
  await writeFile(broken, unsafe);
  await failedRestore(broken, /relative path|unsafe/i);
  await assert.rejects(stat(join(dirname(temporary), 'ABC', 'outside.zip')), { code: 'ENOENT' });

  const dbEntry = 'data/openwebprint.sqlite';
  const corruptDb = async (data, manifest, change) => {
    const path = join(temporary, 'altered.sqlite');
    await writeFile(path, entries.get(dbEntry));
    const altered = new DatabaseSync(path);
    try {
      change(altered);
    } finally {
      altered.close();
    }
    const updated = await readFile(path);
    data.set(dbEntry, updated);
    Object.assign(
      manifest.files.find(({ name }) => name === dbEntry),
      {
        size: updated.length,
        sha256: sha(updated),
      },
    );
  };
  await reject(
    (data, manifest) =>
      corruptDb(data, manifest, (db) => {
        db.exec('PRAGMA user_version=999');
      }),
    /Incompatible backup database version/,
  );
  await reject(
    (data, manifest) =>
      corruptDb(data, manifest, (db) => {
        db.prepare("UPDATE jobs SET data=json_set(data,'$.filePath',?) WHERE id=?").run(
          originalPdf,
          scanId,
        );
      }),
    /Unsafe document path/,
  );

  try {
    assert.match(
      await run('restore', ['--root', restored, '--archive', archive]),
      /Restore complete/,
    );
    assert.deepEqual((await readdir(restored)).sort(), ['config.json', 'data']);
    assert.deepEqual(
      await readFile(join(restored, 'config.json')),
      await readFile(join(root, 'config.json')),
    );
    assert.equal((await stat(join(restored, 'data'))).mode & 0o777, 0o700);
    const recovered = new DatabaseSync(dbPath(restored), { readOnly: true });
    try {
      const job = (id) =>
        JSON.parse(recovered.prepare('SELECT data FROM jobs WHERE id=?').get(id).data);
      const print = job(printId);
      assert.equal(print.externalId, undefined);
      assert.equal(print.status, 'unknown');
      assert.deepEqual(await readFile(print.filePath), pdf);
      const scan = job(scanId);
      assert.equal(scan.status, 'completed');
      assert.equal(scan.scanWorkPath, undefined);
      assert.match(relative(restored, scan.filePath), /^data\/restored-scans-/);
      assert.deepEqual(await readFile(scan.filePath), pdf);
      assert.equal(await readFile(scan.scanPages[0].path, 'utf8'), 'retained page fixture');
      assert.equal(
        await readFile(scan.scanRecovery.pages[0].path, 'utf8'),
        'recoverable page fixture',
      );
      const setting = recovered
        .prepare("SELECT value FROM settings WHERE key='scan-root'")
        .get().value;
      assert.match(relative(restored, setting), /^data\/restored-scans-/);
      assert.deepEqual(await readdir(setting), []);
      for (const file of [
        join(restored, 'config.json'),
        dbPath(restored),
        scan.filePath,
        print.filePath,
      ])
        assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal(recovered.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
    } finally {
      recovered.close();
    }

    // Install over the staged recovery without using the original scan path.
    // The real packaged API must accept the old account, not its old cookie.
    await rename(previous, previous + '.offline');
    await run('install', ['--root', restored, '--no-shortcuts', '--no-autostart']);
    assert.equal((await session(oldCookie)).authenticated, false);
    const restoredCookie = await login();
    assert.equal((await session(restoredCookie)).user.username, credentials.username);
    const response = await fetch(`${base}/api/jobs/${scanId}/pdf`, {
      headers: { Cookie: restoredCookie },
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
    assert.equal(
      await readFile(join(previous + '.offline', 'unrelated.txt'), 'utf8'),
      'excluded unrelated file',
    );
  } finally {
    await run('stop', ['--root', restored]);
    await rename(previous + '.offline', previous).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rm(restored, { recursive: true, force: true });
  }
  await run('start');
  console.log(
    'Verified offline backup/restore: WAL, external documents and recovery, validation, private modes, old session invalidation, and a real restored download.',
  );
}
