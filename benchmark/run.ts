import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

interface BenchTask {
    id: string;
    repo: 'ext' | 'api';
    goal: string;
    expectedFiles: string[];
    maxRetries: number;
}

const REPO_DIRS: Record<'ext' | 'api', string> = {
    ext: path.resolve(process.cwd(), '../language-tutor-ext'),
    api: path.resolve(process.cwd(), '../language-tutor-api'),
};

async function resetLastFactoryCommit(repo: 'ext' | 'api') {
    const cwd = REPO_DIRS[repo];
    const { stdout } = await execFileAsync('git', ['log', '-1', '--pretty=%s'], { cwd });
    if (stdout.trim().startsWith('feat(factory):')) {
        await execFileAsync('git', ['reset', '--hard', 'HEAD~1'], { cwd });
    }
}

async function main() {
    const tasksPath = path.resolve(process.cwd(), 'benchmark/tasks.json');
    const tasks = JSON.parse(await fs.readFile(tasksPath, 'utf-8')) as BenchTask[];
    const runsPath = path.resolve(process.cwd(), 'runs.jsonl');

    for (const task of tasks) {
        await execFileAsync('npm', ['run', 'factory', '--', task.goal], {
            cwd: process.cwd(),
            env: { ...process.env, FACTORY_AUTO_APPROVE: '1' },
            shell: process.platform === 'win32',
        });

        const lines = (await fs.readFile(runsPath, 'utf-8')).trim().split('\n');
        const last = JSON.parse(lines[lines.length - 1]);

        const hitExpected = task.expectedFiles.every((f) => last.completedFiles.includes(f));
        const ok = last.outcome === 'committed' && hitExpected && last.retries <= task.maxRetries;

        console.log(`${ok ? 'PASS' : 'FAIL'} [${task.id}]`, {
            outcome: last.outcome,
            retries: last.retries,
            completedFiles: last.completedFiles,
            inputTokens: last.tokenUsage?.input ?? 0,
        });

        await resetLastFactoryCommit(task.repo);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
