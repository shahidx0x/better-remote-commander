import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('creates an isolated worktree from the requested base inside allowed directories', async () => {
    const scratch = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'brc-worktrees-'));
    const workspace = path.join(scratch, 'allowed');
    const repo = path.join(workspace, 'repo');
    const destination = path.join(workspace, 'review workspace');
    await fs.mkdir(repo, { recursive: true });
    process.env.BRC_HOME = path.join(scratch, 'agent');
    process.env.BRC_LOG_LEVEL = 'silent';
    let configManager;
    try {
        ({ configManager } = await import('../dist/core/config-manager.js'));
        await configManager.setValue('allowedDirectories', [workspace]);
        const { handleWorktrees } = await import('../dist/tools/worktrees.js');
        git(repo, 'init', '-b', 'main');
        await fs.writeFile(path.join(repo, 'file.txt'), 'base\n');
        await fs.writeFile(path.join(repo, '.gitattributes'), 'file.txt text eol=lf filter=checkout-test\n');
        git(repo, 'add', '.gitattributes', 'file.txt');
        git(repo, '-c', 'user.email=test@example.com', '-c', 'user.name=Worktree Test', 'commit', '-m', 'Initial');
        const base = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'config', 'filter.checkout-test.required', 'true');
        git(repo, 'config', 'filter.checkout-test.process', 'git brc-nonexistent-test-filter');
        await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nprintf ran > hook.marker\n', { mode: 0o755 });
        await fs.writeFile(path.join(repo, 'file.txt'), 'local changes\n');

        await assert.rejects(
            handleWorktrees({ action: 'create', path: repo, destination: path.join(scratch, 'outside'), branch: 'review' }),
            /Path not allowed/,
        );
        const created = await handleWorktrees({ action: 'create', path: repo, destination, branch: 'review', base });
        assert.equal(created.isError, false);
        assert.equal(git(destination, 'branch', '--show-current'), 'review');
        assert.equal(await fs.readFile(path.join(destination, 'file.txt'), 'utf8'), 'base\n');
        assert.equal(await fs.readFile(path.join(repo, 'file.txt'), 'utf8'), 'local changes\n');

        await assert.rejects(fs.stat(path.join(destination, 'hook.marker')), { code: 'ENOENT' });
        const listed = await handleWorktrees({ action: 'list', path: destination });
        assert.deepEqual(listed.structuredContent.worktrees.map(item => item.branch), ['main', 'review']);
    } finally {
        await configManager?.close();
        await fs.rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});
