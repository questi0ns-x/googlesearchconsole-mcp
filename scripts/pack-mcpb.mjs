// Builds googlesearchconsole-mcp.mcpb from a clean copy that holds only what runs:
// packing the working folder would ship the development dependencies too.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gsc-mcpb-'));
try {
  for (const item of ['dist', 'manifest.json', 'package.json', 'package-lock.json', 'README.md', 'LICENSE']) {
    fs.cpSync(path.join(root, item), path.join(stage, item), { recursive: true });
  }
  execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: stage, stdio: 'inherit' });
  execSync(`npx -y @anthropic-ai/mcpb pack . "${path.join(root, 'googlesearchconsole-mcp.mcpb')}"`, { cwd: stage, stdio: 'inherit' });
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
