import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  claimKnowledgeSnapshot,
  createPrivilegesService,
} from '../src/privileges';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('privileges symlink hardening', () => {
  test('prepareAttachments does not chmod through a symlink swapped after lstat', async () => {
    const dir = makeTempDir('priv-swap-');
    try {
      const workspacesDir = join(dir, 'workspaces');
      const agentStateDir = join(dir, 'agent-state');
      mkdirSync(workspacesDir);
      mkdirSync(agentStateDir);
      const victim = join(dir, 'victim');
      writeFileSync(victim, 'secret');
      chmodSync(victim, 0o600);
      let attachmentsPath = '';
      let swapped = false;
      const privileges = createPrivilegesService({
        agentStateDir,
        workspacesDir,
        isRoot: false,
        beforeOpen: (path) => {
          if (!swapped && path === attachmentsPath) {
            rmSync(path, { recursive: true, force: true });
            symlinkSync(victim, path);
            swapped = true;
          }
        },
      });
      const runtime = await privileges.forUser('U1');
      attachmentsPath = join(runtime.workspaceDir, 'attachments');
      mkdirSync(attachmentsPath);

      await expect(runtime.prepareAttachments('run-1')).rejects.toThrow();
      expect(swapped).toBe(true);
      expect(statSync(victim).mode & 0o777).toBe(0o600);
      expect(readFileSync(victim, 'utf8')).toBe('secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prepareAttachments helper refuses a symlinked attachments directory', async () => {
    const dir = makeTempDir('priv-helper-');
    try {
      const workspacesDir = join(dir, 'workspaces');
      const agentStateDir = join(dir, 'agent-state');
      mkdirSync(workspacesDir);
      mkdirSync(agentStateDir);
      const outside = join(dir, 'outside');
      mkdirSync(outside);
      const privileges = createPrivilegesService({
        agentStateDir,
        workspacesDir,
        isRoot: false,
        forceHelper: true,
      });
      const runtime = await privileges.forUser('U1');
      symlinkSync(outside, join(runtime.workspaceDir, 'attachments'));

      await expect(runtime.prepareAttachments('run-1')).rejects.toThrow();
      expect(existsSync(join(outside, 'run-1'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('claimSnapshot refuses a snapshot file swapped to a symlink after lstat', async () => {
    const dir = makeTempDir('priv-snapshot-');
    try {
      const stateRoot = join(dir, 'state');
      const snapshotRoot = join(stateRoot, 'knowledge-snapshots');
      const snapshotDir = join(snapshotRoot, 'snapshot-1');
      mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
      const file = join(snapshotDir, 'doc.txt');
      writeFileSync(file, 'doc');
      chmodSync(file, 0o600);
      const victim = join(dir, 'victim.txt');
      writeFileSync(victim, 'secret');
      chmodSync(victim, 0o600);
      let swapped = false;
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1;
      const gid = typeof process.getgid === 'function' ? process.getgid() : 1;

      await expect(
        claimKnowledgeSnapshot(
          { dir: snapshotDir, files: [{ name: 'doc.txt', path: file }] },
          stateRoot,
          { uid, gid },
          (path) => {
            if (!swapped && path === file) {
              rmSync(file);
              symlinkSync(victim, file);
              swapped = true;
            }
          },
        ),
      ).rejects.toThrow();
      expect(swapped).toBe(true);
      expect(statSync(victim).mode & 0o777).toBe(0o600);
      expect(readFileSync(victim, 'utf8')).toBe('secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
