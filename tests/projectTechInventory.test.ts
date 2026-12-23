import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  analyzeProjectTechInventory,
  invalidateProjectTechInventory,
} from '../server/capabilities/projectTechInventory.ts';
import { StudioStore } from '../server/studioStore.ts';
import { createWorkspaceRouter } from '../server/routes/workspace.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import type { ProjectTechInventory } from '../src/types.ts';

function writeTree(baseDir: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('Project Tech Inventory Analyzer (unit)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      invalidateProjectTechInventory(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('analyzes React + TypeScript + Vite + Tailwind + Express with exact classification, installation verification, resources, and secret exclusions', () => {
    const root = makeTempDir('minato-inv-react-');
    writeTree(root, {
      'package.json': JSON.stringify(
        {
          name: 'studio-sample',
          version: '1.0.0',
          scripts: { dev: 'vite', build: 'vite build' },
          dependencies: {
            react: '^19.0.0',
            'react-dom': '^19.0.0',
            'lucide-react': '^0.475.0',
            express: '^4.21.2',
            zod: '^3.24.0',
          },
          devDependencies: {
            typescript: '^5.7.3',
            vite: '^6.0.0',
            tailwindcss: '^4.0.0',
            eslint: '^9.18.0',
          },
        },
        null,
        2
      ),
      'package-lock.json': JSON.stringify(
        {
          name: 'studio-sample',
          lockfileVersion: 3,
          packages: {
            '': { name: 'studio-sample', version: '1.0.0' },
            'node_modules/react': { version: '19.0.2' },
            'node_modules/express': { version: '4.21.2' },
            'node_modules/zod': { version: '3.24.2' },
          },
        },
        null,
        2
      ),
      'node_modules/react/package.json': JSON.stringify({ name: 'react', version: '19.0.2' }),
      'node_modules/lucide-react/package.json': JSON.stringify({
        name: 'lucide-react',
        version: '0.475.0',
      }),
      'node_modules/express/index.js': 'module.exports = {};',
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'vite.config.ts': 'import { defineConfig } from "vite"; export default defineConfig({});',
      'eslint.config.mjs': 'export default [];',
      'postcss.config.js': 'export default { plugins: {} };',
      'tailwind.config.js': 'export default { content: ["./src/**/*.{ts,tsx}"] };',
      'Dockerfile': 'FROM node:20-alpine\nWORKDIR /app\n',
      'index.html': '<!doctype html><html><body><div id="root"></div></body></html>',
      'src/App.tsx': [
        'import React from "react";',
        'import { Boxes } from "lucide-react";',
        'export function App() { return <main><Boxes /></main>; }',
      ].join('\n'),
      'src/styles.css': '@import "tailwindcss";\nbody { color: white; }',
      'server/app.ts': 'import express from "express"; export const app = express();',
      'data/catalog.json': JSON.stringify([{ id: 1, title: 'Item A' }]),
      'db/schema.sql': 'CREATE TABLE projects (id TEXT PRIMARY KEY);',
      'scripts/deploy.sh': '#!/usr/bin/env bash\necho ok\n',
      'README.md': '# Sample App\n',
      'public/logo.svg': '<svg viewBox="0 0 10 10"></svg>',
      'public/banner.png': 'fake-png-bytes',
      'public/fonts/inter.woff2': 'fake-font-bytes',
      // Excluded directories & sensitive files (must NEVER be read or leaked)
      '.git/HEAD': 'ref: refs/heads/main\n',
      'dist/bundle.js': 'console.log("built");',
      '.env': 'API_KEY=super_secret_should_never_appear',
      '.env.local': 'TOKEN=secret_local_token',
      'secrets.json': '{"secret":"top-secret-value"}',
      'credentials.json': '{"private_key":"secret"}',
      'providers.json': '{"openai":"sk-secret"}',
      'certs/server.key': 'PRIVATE KEY',
      'certs/cert.pem': 'CERT DATA',
    });

    const inv = analyzeProjectTechInventory('proj-react-1', root, { forceRefresh: true });

    // Category A: Lenguajes y formatos
    const langMap = new Map(inv.languagesAndFormats.map((l) => [l.id, l]));
    expect(langMap.get('typescript')?.kind).toBe('language');
    expect(langMap.get('typescript')?.fileCount).toBe(3); // vite.config.ts, src/App.tsx, server/app.ts
    expect(langMap.get('javascript')?.kind).toBe('language');
    expect(langMap.get('html')?.kind).toBe('markup');
    expect(langMap.get('css')?.kind).toBe('stylesheet');
    expect(langMap.get('json')?.kind).toBe('data_format');
    expect(langMap.get('markdown')?.kind).toBe('documentation');
    expect(langMap.get('sql')?.kind).toBe('language');
    expect(langMap.get('shell')?.kind).toBe('script');

    // Category B: Frameworks y tecnologías
    const fwMap = new Map(inv.frameworksAndTechnologies.map((f) => [f.id, f]));
    expect(fwMap.get('react')?.status).toBe('verified');
    expect(fwMap.get('react')?.category).toBe('library');
    expect(fwMap.get('react')?.categoryLabel).toBe('Biblioteca UI');
    expect(fwMap.get('react')?.evidenceDetails).toEqual({
      declaredInManifest: true,
      importedInCode: true,
      configuredInProject: false,
      runtimeVerified: true,
    });
    expect(fwMap.get('vite')?.status).toBe('verified');
    expect(fwMap.get('vite')?.category).toBe('build_tool');
    expect(fwMap.get('tailwind')?.status).toBe('verified');
    expect(fwMap.get('express')?.status).toBe('verified');
    expect(fwMap.get('nodejs')?.name).toBe('Node.js');
    expect(fwMap.get('nodejs')?.category).toBe('runtime');

    // Category C: Librerías y dependencias (installed_verified vs lockfile_resolved vs declared_only)
    const depMap = new Map(inv.librariesAndDependencies.items.map((d) => [d.name, d]));
    expect(depMap.get('react')?.installationStatus).toBe('installed_verified');
    expect(depMap.get('react')?.usedInCode).toBe(true);
    expect(depMap.get('lucide-react')?.installationStatus).toBe('installed_verified');
    expect(depMap.get('lucide-react')?.usedInCode).toBe(true);
    expect(depMap.get('express')?.installationStatus).toBe('installed_verified');
    expect(depMap.get('zod')?.installationStatus).toBe('lockfile_resolved');
    expect(depMap.get('zod')?.usedInCode).toBe(false);
    expect(depMap.get('vite')?.installationStatus).toBe('declared_only');
    expect(depMap.get('vite')?.dependencyType).toBe('development');
    expect(inv.librariesAndDependencies.lockfilesDetected).toContain('package-lock.json');

    // Category D: Herramientas y configuración
    const toolPaths = inv.toolsAndConfig.map((t) => t.path);
    expect(toolPaths).toEqual(
      expect.arrayContaining([
        'package.json',
        'tsconfig.json',
        'vite.config.ts',
        'eslint.config.mjs',
        'postcss.config.js',
        'tailwind.config.js',
        'Dockerfile',
      ])
    );
    const viteTool = inv.toolsAndConfig.find((t) => t.path === 'vite.config.ts');
    expect(viteTool?.role.toLowerCase()).toContain('vite');

    // Category E: Documentación y recursos (data/catalog.json must be in data-json, NOT package.json)
    const resMap = new Map(inv.documentationAndResources.items.map((r) => [r.id, r]));
    expect(resMap.get('markdown-docs')?.fileCount).toBe(1);
    expect(resMap.get('svg-vectors')?.fileCount).toBe(1);
    expect(resMap.get('raster-images')?.fileCount).toBe(1);
    expect(resMap.get('fonts')?.fileCount).toBe(1);
    expect(resMap.get('data-json')?.fileCount).toBe(1);
    expect(resMap.get('data-json')?.sampleFiles).toContain('data/catalog.json');
    expect(resMap.get('data-json')?.sampleFiles).not.toContain('package.json');

    // Category F: Estructura y exclusiones de seguridad
    expect(inv.structure.excludedDirectoriesCount).toBe(3); // node_modules, .git, dist
    expect(inv.structure.excludedSensitiveFilesCount).toBe(7);
    const serialized = JSON.stringify(inv);
    expect(serialized).not.toContain('super_secret_should_never_appear');
    expect(serialized).not.toContain('secret_local_token');
    expect(serialized).not.toContain('secrets.json');
    expect(serialized).not.toContain('credentials.json');
    expect(serialized).not.toContain('providers.json');
    expect(serialized).not.toContain('server.key');
    expect(serialized).not.toContain('cert.pem');
  });

  it('never infers frameworks from the project directory name when files do not use them', () => {
    const root = makeTempDir('ReactDjangoThreeAngularApp-');
    writeTree(root, {
      'index.html': '<!doctype html><html><body><h1>Hola</h1></body></html>',
      'styles.css': 'h1 { color: #a78bfa; }',
      'main.js': 'console.log("vanilla");',
      'custom.zig': 'pub fn main() void {}',
    });

    const inv = analyzeProjectTechInventory('proj-vanilla-1', root, { forceRefresh: true });
    expect(inv.frameworksAndTechnologies).toHaveLength(0);
    const langIds = inv.languagesAndFormats.map((l) => l.id);
    expect(langIds).toEqual(expect.arrayContaining(['html', 'css', 'javascript', 'ext-zig']));
  });

  it('reports unverifiable_env instead of fabricated non-installation when node_modules is absent, and never marks manifest-only tech as verified', () => {
    const root = makeTempDir('minato-inv-no-nm-');
    writeTree(root, {
      'package.json': JSON.stringify({
        name: 'sandbox-react-app',
        dependencies: {
          react: '^19.0.0',
          axios: '^1.7.0', // Declared ONLY, never imported!
        },
        devDependencies: {
          vite: '^6.0.0',
          vitest: '^3.0.0',
        },
      }),
      'src/App.tsx': 'import React from "react"; export default function App(){ return <div/>; }',
      'vite.config.ts': 'import { defineConfig } from "vite"; export default defineConfig({});',
      'data/feed.xml': '<feed><entry/></feed>',
      'tmp/scratch.ts': 'const ignored = true;',
      '.minato-worktrees/wt1/main.ts': 'const ignoredWorktree = true;',
      '.env.production': 'PROD_SECRET=never-read',
      'tokens.json': '{"access_token":"never-read"}',
      'auth.json': '{"password":"never-read"}',
    });

    const inv = analyzeProjectTechInventory('proj-no-nm', root, { forceRefresh: true });

    // Environment verification honesty
    expect(inv.librariesAndDependencies.environmentVerification?.nodeModulesPresent).toBe(false);
    expect(inv.librariesAndDependencies.environmentVerification?.note).toContain('node_modules');
    expect(inv.librariesAndDependencies.installedVerifiedCount).toBe(0);
    expect(inv.librariesAndDependencies.declaredOnlyCount).toBe(0);
    expect(inv.librariesAndDependencies.unverifiableCount).toBe(4);
    for (const dep of inv.librariesAndDependencies.items) {
      expect(dep.installationStatus).toBe('unverifiable_env');
    }

    // Classification & evidence details
    const fwMap = new Map(inv.frameworksAndTechnologies.map((f) => [f.id, f]));
    expect(fwMap.get('react')?.status).toBe('verified');
    expect(fwMap.get('react')?.category).toBe('library');
    expect(fwMap.get('vite')?.status).toBe('verified');
    expect(fwMap.get('vite')?.category).toBe('build_tool');
    expect(fwMap.get('vitest')?.category).toBe('testing');
    expect(fwMap.get('vitest')?.status).toBe('declared');
    expect(fwMap.get('vitest')?.evidenceDetails).toEqual({
      declaredInManifest: true,
      importedInCode: false,
      configuredInProject: false,
      runtimeVerified: false,
    });

    // XML classified as markup, not data_format
    const xmlEntry = inv.languagesAndFormats.find((l) => l.id === 'xml');
    expect(xmlEntry?.kind).toBe('markup');

    // Extended exclusions (tmp, .minato-worktrees, .env.production, tokens.json, auth.json)
    expect(inv.structure.excludedDirectories).toEqual(
      expect.arrayContaining(['tmp', '.minato-worktrees'])
    );
    expect(inv.structure.excludedSensitiveFilesCount).toBe(3);
    const serialized = JSON.stringify(inv);
    expect(serialized).not.toContain('PROD_SECRET');
    expect(serialized).not.toContain('tokens.json');
    expect(serialized).not.toContain('auth.json');
  });

  it('parses yarn.lock, pnpm-lock.yaml, and npm-shrinkwrap.json accurately', () => {
    const yarnRoot = makeTempDir('minato-inv-yarn-');
    writeTree(yarnRoot, {
      'package.json': JSON.stringify({ dependencies: { react: '^19.0.0', '@tanstack/react-query': '^5.0.0' } }),
      'yarn.lock': [
        '# yarn lockfile v1',
        'react@^19.0.0:',
        '  version "19.1.0"',
        '',
        '"@tanstack/react-query@^5.0.0":',
        '  version "5.62.0"',
      ].join('\n'),
    });
    const yarnInv = analyzeProjectTechInventory('proj-yarn', yarnRoot, { forceRefresh: true });
    const yarnDeps = new Map(yarnInv.librariesAndDependencies.items.map((d) => [d.name, d]));
    expect(yarnDeps.get('react')?.installationStatus).toBe('lockfile_resolved');
    expect(yarnDeps.get('react')?.lockfileVersion).toBe('19.1.0');
    expect(yarnDeps.get('@tanstack/react-query')?.lockfileVersion).toBe('5.62.0');
    expect(yarnInv.librariesAndDependencies.packageManagers).toContain('Yarn');

    const pnpmRoot = makeTempDir('minato-inv-pnpm-');
    writeTree(pnpmRoot, {
      'package.json': JSON.stringify({ dependencies: { zod: '^3.24.0' } }),
      'pnpm-lock.yaml': [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      zod:',
        '        specifier: ^3.24.0',
        '        version: 3.24.2',
      ].join('\n'),
    });
    const pnpmInv = analyzeProjectTechInventory('proj-pnpm', pnpmRoot, { forceRefresh: true });
    const pnpmZod = pnpmInv.librariesAndDependencies.items.find((d) => d.name === 'zod');
    expect(pnpmZod?.installationStatus).toBe('lockfile_resolved');
    expect(pnpmZod?.lockfileVersion).toBe('3.24.2');
    expect(pnpmInv.librariesAndDependencies.packageManagers).toContain('pnpm');

    const shrinkRoot = makeTempDir('minato-inv-shrink-');
    writeTree(shrinkRoot, {
      'package.json': JSON.stringify({ dependencies: { express: '^4.21.0' } }),
      'npm-shrinkwrap.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          'node_modules/express': { version: '4.21.2' },
        },
      }),
    });
    const shrinkInv = analyzeProjectTechInventory('proj-shrink', shrinkRoot, { forceRefresh: true });
    const shrinkExp = shrinkInv.librariesAndDependencies.items.find((d) => d.name === 'express');
    expect(shrinkExp?.installationStatus).toBe('lockfile_resolved');
    expect(shrinkExp?.lockfileVersion).toBe('4.21.2');
    expect(shrinkInv.librariesAndDependencies.lockfilesDetected).toContain('npm-shrinkwrap.json');
  });

  it('validates real LlamadoNexus workspace strictly read-only when present on disk', () => {
    const llamadoPath =
      '/home/appuser/.minato/minato-workspaces/u-KGGEQdpyI3YdVwJYdq-9b4d0d66d3c7/llamadonexus';
    if (!fs.existsSync(llamadoPath)) return;

    const inv = analyzeProjectTechInventory('proj-33d42a21-b4b', llamadoPath, {
      forceRefresh: true,
    });
    expect(inv.librariesAndDependencies.totalCount).toBe(16);
    expect(inv.librariesAndDependencies.environmentVerification?.nodeModulesPresent).toBe(false);
    expect(inv.librariesAndDependencies.unverifiableCount).toBe(16);
    expect(inv.librariesAndDependencies.installedVerifiedCount).toBe(0);
    expect(inv.librariesAndDependencies.declaredOnlyCount).toBe(0);

    const fwMap = new Map(inv.frameworksAndTechnologies.map((f) => [f.id, f]));
    expect(fwMap.get('react')?.category).toBe('library');
    expect(fwMap.get('vite')?.category).toBe('build_tool');
    expect(fwMap.get('vitest')?.category).toBe('testing');
    expect(fwMap.get('nodejs')?.category).toBe('runtime');
  });

  it('detects Python projects with .venv verification vs declared-only dependencies, plus Java/C# files', () => {
    const root = makeTempDir('minato-inv-py-');
    writeTree(root, {
      'requirements.txt': 'fastapi==0.115.0\nuvicorn>=0.30.0\nsqlalchemy==2.0.35\n',
      'pyproject.toml': '[project]\nname = "py-api"\ndependencies = ["pydantic>=2.0"]\n',
      '.venv/lib/python3.12/site-packages/fastapi/__init__.py': '__version__ = "0.115.0"',
      'app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
      'config/settings.yaml': 'debug: true\n',
      'java/Main.java': 'public class Main {}',
      'dotnet/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
      'dotnet/Program.cs': 'Console.WriteLine("hi");',
    });

    const inv = analyzeProjectTechInventory('proj-py-1', root, { forceRefresh: true });
    const fwMap = new Map(inv.frameworksAndTechnologies.map((f) => [f.id, f]));
    expect(fwMap.get('fastapi')?.status).toBe('verified');

    const depMap = new Map(inv.librariesAndDependencies.items.map((d) => [d.name, d]));
    expect(depMap.get('fastapi')?.ecosystem).toBe('python');
    expect(depMap.get('fastapi')?.installationStatus).toBe('installed_verified');
    expect(depMap.get('fastapi')?.usedInCode).toBe(true);
    expect(depMap.get('uvicorn')?.installationStatus).toBe('declared_only');
    expect(depMap.get('pydantic')?.sourceFile).toBe('pyproject.toml');

    const langIds = inv.languagesAndFormats.map((l) => l.id);
    expect(langIds).toEqual(expect.arrayContaining(['python', 'java', 'csharp', 'yaml', 'toml']));
    expect(inv.librariesAndDependencies.packageManagers).toContain('pip (Python)');
  });
});

describe('WorkspaceManager & HTTP Tech Inventory Endpoints (integration)', () => {
  const createdProjectIds: string[] = [];
  const tempDirs: string[] = [];
  let workspace: WorkspaceManager;
  let studioStore: StudioStore;
  let app: express.Express;
  const ownerUid = 'uid-tech-inv-test';

  beforeEach(() => {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-inv-store-'));
    tempDirs.push(storeDir);
    workspace = new WorkspaceManager();
    studioStore = new StudioStore(storeDir);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { minatoSession?: { uid: string; role: string } }).minatoSession = {
        uid: ownerUid,
        role: 'workspace',
      };
      next();
    });
    app.use('/api', createWorkspaceRouter(workspace, studioStore));
  });

  afterEach(() => {
    for (const pid of createdProjectIds.splice(0)) {
      try {
        workspace.permanentlyDeleteProject(pid, ownerUid, { confirmed: true });
      } catch {
        // ignore if already removed
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function reqJson(
    method: string,
    urlPath: string,
    body?: unknown
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json()) as Record<string, unknown>;
      return { status: res.status, data };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('auto-updates tech inventory on file create, edit, rename, duplicate, rollback, and serves HTTP routes', async () => {
    const proj = workspace.createStructuredProject(
      {
        name: 'Dynamic Inventory Project',
        projectType: 'web',
        techStack: ['DeclaredFakeTag'],
        initialFiles: [
          { path: 'index.html', content: '<!doctype html><html><body>Init</body></html>' },
          { path: 'README.md', content: '# Init' },
        ],
      },
      ownerUid
    );
    createdProjectIds.push(proj.projectId);

    // 1. Initial GET via HTTP: ignores fake techStack, analyzes real files
    const res1 = await reqJson(
      'GET',
      `/api/workspace/projects/${encodeURIComponent(proj.projectId)}/tech-inventory`
    );
    expect(res1.status).toBe(200);
    const inv1 = res1.data.inventory as ProjectTechInventory;
    expect(inv1.frameworksAndTechnologies).toHaveLength(0);
    expect(inv1.languagesAndFormats.map((l) => l.id)).toEqual(
      expect.arrayContaining(['html', 'markdown'])
    );

    // 2. Add React + TS + package.json via WorkspaceManager
    workspace.createFile(
      'package.json',
      JSON.stringify({
        name: 'dynamic-inv',
        dependencies: { react: '^19.0.0' },
        devDependencies: { vite: '^6.0.0' },
      }),
      true,
      proj.path,
      undefined,
      ownerUid
    );
    workspace.createFile(
      'src/App.tsx',
      'import React from "react"; export default function App(){ return <div/>; }',
      true,
      proj.path,
      undefined,
      ownerUid
    );

    const inv2 = workspace.getProjectTechInventory(proj.projectId, ownerUid);
    expect(inv2.fingerprint).not.toBe(inv1.fingerprint);
    expect(inv2.languagesAndFormats.some((l) => l.id === 'typescript')).toBe(true);
    expect(inv2.frameworksAndTechnologies.some((f) => f.id === 'react' && f.status === 'verified')).toBe(true);
    expect(inv2.librariesAndDependencies.items.some((d) => d.name === 'react')).toBe(true);

    // 3. Create version snapshot, add CSS, then rollback to v1 and verify inventory reverts automatically
    const snap = workspace.createProjectVersionSnapshot(
      proj.projectId,
      { label: 'v2 con React', actorName: 'Test', trigger: 'manual' },
      ownerUid
    );
    workspace.createFile(
      'src/theme.css',
      'body { background: #000; }',
      true,
      proj.path,
      undefined,
      ownerUid
    );
    const inv3 = workspace.getProjectTechInventory(proj.projectId, ownerUid);
    expect(inv3.languagesAndFormats.some((l) => l.id === 'css')).toBe(true);

    // Edit package.json via saveFile and verify dependency update reflects automatically
    workspace.saveFile(
      'package.json',
      JSON.stringify({
        name: 'dynamic-inv',
        dependencies: { react: '^19.0.0', zustand: '^5.0.0' },
        devDependencies: { vite: '^6.0.0' },
      }),
      true,
      proj.path,
      undefined,
      ownerUid
    );
    const invEdited = workspace.getProjectTechInventory(proj.projectId, ownerUid);
    expect(invEdited.librariesAndDependencies.items.some((d) => d.name === 'zustand')).toBe(true);

    workspace.rollbackToVersion(proj.projectId, snap.versionId, ownerUid);
    const invAfterRollback = workspace.getProjectTechInventory(proj.projectId, ownerUid);
    expect(invAfterRollback.languagesAndFormats.some((l) => l.id === 'css')).toBe(false);
    expect(invAfterRollback.librariesAndDependencies.items.some((d) => d.name === 'zustand')).toBe(false);

    // 4. Duplicate project and ensure duplicated files are reflected immediately
    const dup = workspace.duplicateProject(proj.projectId, 'Duplicated App', ownerUid);
    createdProjectIds.push(dup.projectId);
    const invDup = workspace.getProjectTechInventory(dup.projectId, ownerUid);
    expect(invDup.languagesAndFormats.some((l) => l.id === 'typescript')).toBe(true);

    // 5. Batch endpoint
    const batchRes = await reqJson('POST', '/api/workspace/projects/tech-inventories', {
      projectIds: [proj.projectId, dup.projectId, 'proj-nonexistent'],
    });
    expect(batchRes.status).toBe(200);
    const inventories = batchRes.data.inventories as Record<string, ProjectTechInventory>;
    expect(Object.keys(inventories)).toEqual(
      expect.arrayContaining([proj.projectId, dup.projectId])
    );
    expect(inventories['proj-nonexistent']).toBeUndefined();

    // 6. Missing local files returns 404
    const missingRes = await reqJson(
      'GET',
      '/api/workspace/projects/proj-missing-local/tech-inventory'
    );
    expect(missingRes.status).toBe(404);
  });
});
