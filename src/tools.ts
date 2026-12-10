import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { REPOS, RepoTarget } from './config.js';

const execAsync = promisify(exec);

const IGNORED_DIRS = new Set([
    'node_modules',
    '.git',
    '.wxt',
    '.output',
    'dist',
    '.vercel',
    '.next',
    '.idea',
    '.vscode'
]);

/**
 * Безпечно резолвить шлях всередині обраного репозиторію (ext або api)
 */
function resolveSafePath(target: RepoTarget, relativePath: string): string {
    const baseDir = REPOS[target];
    const fullPath = path.resolve(baseDir, relativePath);
    if (!fullPath.startsWith(baseDir)) {
        throw new Error(`Security error: Спроба доступу поза межі репозиторію ${target}`);
    }
    return fullPath;
}

/**
 * 1. Отримує список усіх файлів у репозиторії (щоб Архітектор бачив структуру)
 */
export async function getRepoTree(target: RepoTarget): Promise<string[]> {
    const baseDir = REPOS[target];
    const results: string[] = [];

    async function walk(currentDir: string) {
        const entries = await fs.readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (IGNORED_DIRS.has(entry.name)) continue;

            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else {
                results.push(path.relative(baseDir, fullPath));
            }
        }
    }

    try {
        await walk(baseDir);
        return results;
    } catch (error) {
        return [`Помилка читання директорії ${baseDir}: ${(error as Error).message}`];
    }
}

/**
 * 2. Читає вміст конкретного файлу
 */
export async function readRepoFile(target: RepoTarget, relativePath: string): Promise<string> {
    try {
        const fullPath = resolveSafePath(target, relativePath);
        return await fs.readFile(fullPath, 'utf-8');
    } catch (error) {
        return `Помилка читання файлу ${relativePath}: ${(error as Error).message}`;
    }
}

/**
 * 3. Створює або перезаписує файл (автоматично створює вкладені папки)
 */
export async function writeRepoFile(
    target: RepoTarget,
    relativePath: string,
    content: string
): Promise<string> {
    try {
        const fullPath = resolveSafePath(target, relativePath);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, content, 'utf-8');
        return `Успішно записано: [${target}] ${relativePath}`;
    } catch (error) {
        return `Помилка запису файлу ${relativePath}: ${(error as Error).message}`;
    }
}

/**
 * 4. Запускає перевірку типів TypeScript (tsc --noEmit) у вказаному репозиторії
 */
export async function runTypeCheck(target: RepoTarget): Promise<{ success: boolean; output: string }> {
    const baseDir = REPOS[target];
    try {
        const { stdout, stderr } = await execAsync('npx tsc --noEmit', { cwd: baseDir });
        return {
            success: true,
            output: stdout || stderr || 'TypeScript check passed with 0 errors.',
        };
    } catch (error: any) {
        return {
            success: false,
            output: `${error.stdout || ''}\n${error.stderr || ''}`.trim(),
        };
    }
}

export async function runNpmInstall(target: RepoTarget): Promise<{ success: boolean; output: string }> {
    const baseDir = REPOS[target];
    try {
        const { stdout, stderr } = await execAsync('npm install', { cwd: baseDir });
        return {
            success: true,
            output: stdout || stderr || 'npm install completed.',
        };
    } catch (error: any) {
        return {
            success: false,
            output: `${error.stdout || ''}\n${error.stderr || ''}`.trim(),
        };
    }
}

export function filterTypeCheckErrors(output: string, touchedFiles: string[]): string {
    if (!touchedFiles.length) return output;

    const normalized = touchedFiles.map((f) => f.replaceAll('\\', '/'));
    const lines = output.split(/\r?\n/);

    const matched = lines.filter((line) => {
        const cleanLine = line.replaceAll('\\', '/');
        return normalized.some((file) => cleanLine.startsWith(`${file}(`) || cleanLine.startsWith(`${file}:`));
    });

    return matched.join('\n').trim();
}

const CONTEXT_EXTENSIONS = new Set(['.ts', '.tsx', '.json']);
const SKIP_CONTEXT_FILES = new Set(['package-lock.json', 'tsconfig.json']);

export async function pickRelevantFiles(
    target: RepoTarget,
    tree: string[],
    userGoal: string,
    limit = 4
): Promise<Array<{ filePath: string; content: string }>> {
    const tokens = userGoal
        .toLowerCase()
        .split(/[^a-z0-9_./-]+/i)
        .filter((t) => t.length >= 3);

    const candidates = tree
        .map((p) => p.replaceAll('\\', '/'))
        .filter((p) => {
            const ext = path.extname(p);
            const base = path.basename(p);
            return CONTEXT_EXTENSIONS.has(ext) && !SKIP_CONTEXT_FILES.has(base);
        });

    const scored = candidates
        .map((filePath) => {
            const lower = filePath.toLowerCase();
            let score = 0;

            for (const token of tokens) {
                if (lower.includes(token)) score += 3;
            }

            if (lower.startsWith('api/')) score += 2;
            if (lower.startsWith('utils/')) score += 2;
            if (lower.endsWith('app.tsx')) score += 1;

            return { filePath, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

    const loaded = await Promise.all(
        scored.map(async ({ filePath }) => {
            const raw = await readRepoFile(target, filePath);
            return {
                filePath,
                content: raw.slice(0, 4000),
            };
        })
    );

    return loaded;
}

import { execFile } from 'node:child_process';

const execFileAsync = promisify(execFile);

export async function commitTouchedFiles(
    target: RepoTarget,
    touchedFiles: string[],
    message: string
): Promise<{ committed: boolean; output: string }> {
    if (!touchedFiles.length) {
        return { committed: false, output: 'Немає файлів для коміту.' };
    }

    const baseDir = REPOS[target];
    const uniquePaths = [...new Set(touchedFiles.map((f) => f.replaceAll('\\', '/')))];

    try {
        await execFileAsync('git', ['add', '--', ...uniquePaths], { cwd: baseDir });

        const { stdout: staged } = await execFileAsync(
            'git',
            ['diff', '--cached', '--name-only'],
            { cwd: baseDir }
        );

        if (!staged.trim()) {
            return { committed: false, output: 'Змін для коміту немає.' };
        }

        const { stdout } = await execFileAsync('git', ['commit', '-m', message], { cwd: baseDir });
        return { committed: true, output: stdout.trim() };
    } catch (error: any) {
        return {
            committed: false,
            output: `${error.stdout || ''}\n${error.stderr || error.message || ''}`.trim(),
        };
    }
}

export interface RunLogEntry {
    timestamp: string;
    goal: string;
    durationMs: number;
    plannedFiles: string[];
    completedFiles: string[];
    retries: number;
    outcome: 'committed' | 'qa_failed' | 'cancelled';
    tokenUsage: { input: number; output: number };
}

export async function appendRunLog(entry: RunLogEntry): Promise<void> {
    const logPath = path.resolve(process.cwd(), 'runs.jsonl');
    await fs.appendFile(logPath, `${JSON.stringify(entry)}\n`, 'utf-8');
}