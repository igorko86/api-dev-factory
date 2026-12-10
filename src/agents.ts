import { generateWithFallback } from './config.js';
import { FactoryState, PlanSchema, ArchitectPlan } from './state.js';
import { getRepoTree, readRepoFile, writeRepoFile, runTypeCheck,
    runNpmInstall,
    filterTypeCheckErrors, pickRelevantFiles  } from './tools.js';

const SYSTEM_CONTEXT = `
Ти — команда розробки мікро-SaaS проєкту "AI Article Language Tutor".
Проєкт складається з двох репозиторіїв:
1. "ext" (language-tutor-ext): Chrome Extension на WXT (Vite + React + TypeScript, Manifest V3).
2. "api" (language-tutor-api): Backend на Node.js + TypeScript (Vercel Serverless Functions, ендпоінти в папці api/).

Правила коду:
- Суворий TypeScript (без any).
- Принцип KISS: чистий, мінімалістичний код без зайвих абстракцій.
- Для Gemini API використовуємо офіційний SDK "@google/genai".
`;

function extractTokens(response: {
    usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
    };
}) {
    return {
        input: response.usageMetadata?.promptTokenCount ?? 0,
        output: response.usageMetadata?.candidatesTokenCount ?? 0,
    };
}

/**
 * 1. АГЕНТ-АРХІТЕКТОР: Аналізує репозиторії та створює JSON-план змін
 */
export async function architectNode(state: typeof FactoryState.State) {
    console.log('\n🧠 [Architect] Аналізую кодову базу та проєктую рішення...');

    const extTree = await getRepoTree('ext');
    const apiTree = await getRepoTree('api');

    // Читаємо ключові файли, щоб Архітектор знав поточні типи, залежності та логіку
    const [extRelevant, apiRelevant] = await Promise.all([
        pickRelevantFiles('ext', extTree, state.userGoal),
        pickRelevantFiles('api', apiTree, state.userGoal),
    ]);

    const formatContext = (
        repo: 'ext' | 'api',
        files: Array<{ filePath: string; content: string }>
    ) =>
        files.length
            ? files.map((f) => `=== [${repo}] ${f.filePath} ===\n${f.content}`).join('\n\n')
            : '(релевантних файлів не знайдено)';
    const extPackageJson = await readRepoFile('ext', 'package.json');
    const apiPackageJson = await readRepoFile('api', 'package.json');

    const prompt = `
        ${SYSTEM_CONTEXT}
        
        Задача від користувача: "${state.userGoal}"
        
        Структура файлів [ext]:
        ${extTree.join('\n')}
        
        Структура файлів [api]:
        ${apiTree.join('\n')}
        
        Вміст [ext] package.json:
        ${extPackageJson}
        
        Вміст [api] package.json:
        ${apiPackageJson}
        
        Релевантні файли [ext]:
        ${formatContext('ext', extRelevant)}
        
        Релевантні файли [api]:
        ${formatContext('api', apiRelevant)}
        
        Склади детальний покроковий план змін.
        Важливо:
        - Якщо потрібно перенести логіку на бекенд, спочатку створи/онови файли в "api", а потім адаптуй "ext".
        - Чітко опиши в instructions однакові TypeScript-інтерфейси запитів і відповідей, щоб фронт і бек збігалися.
        - Якщо в "api" не вистачає пакетів (наприклад @google/genai чи @vercel/node), вкажи це у плані для package.json.
    `;

    const response = await generateWithFallback({
        contents: prompt,
        config: {
            responseMimeType: 'application/json',
            responseSchema: {
                type: 'OBJECT',
                properties: {
                    architectureSummary: { type: 'STRING' },
                    tasks: {
                        type: 'ARRAY',
                        items: {
                            type: 'OBJECT',
                            properties: {
                                repo: { type: 'STRING', enum: ['ext', 'api'] },
                                filePath: { type: 'STRING' },
                                action: { type: 'STRING', enum: ['create', 'update'] },
                                instructions: { type: 'STRING' },
                            },
                            required: ['repo', 'filePath', 'action', 'instructions'],
                        },
                    },
                },
                required: ['architectureSummary', 'tasks'],
            },
        },
    });

    const rawJson = JSON.parse(response.text || '{}');
    const validatedPlan: ArchitectPlan = PlanSchema.parse(rawJson);

    console.log(`\n📋 План архітектора:\n${validatedPlan.architectureSummary}`);
    validatedPlan.tasks.forEach((t, idx) => {
        console.log(`  ${idx + 1}. [${t.repo.toUpperCase()}] ${t.action.toUpperCase()} -> ${t.filePath}`);
    });

    return { plan: validatedPlan, tokenUsage: extractTokens(response) };
}

/**
 * 2. АГЕНТ-РОЗРОБНИК: Пише або виправляє код по кожному файлу з плану
 */
export async function developerNode(state: typeof FactoryState.State) {
    if (!state.plan) throw new Error('План архітектора відсутній');

    if (state.typeCheckErrors) {
        console.log(`\n🛠️ [Developer] Виправляю помилки типізації (Спроба ${state.retryCount})...`);

        const uniqueFiles = [...new Set(state.completedFiles)];
        const currentSnapshots = await Promise.all(
            uniqueFiles.map(async (entry) => {
                const match = entry.match(/^\[(ext|api)\]\s+(.+)$/);
                if (!match) return '';
                const [, repo, filePath] = match as [string, 'ext' | 'api', string];
                const content = await readRepoFile(repo, filePath);
                return `=== [${repo}] ${filePath} ===\n${content}`;
            })
        );

        const fixPrompt = `
            ${SYSTEM_CONTEXT}
            Під час перевірки TypeScript виникли помилки:
            ${state.typeCheckErrors}
            
            Поточний вміст змінених файлів:
            ${currentSnapshots.filter(Boolean).join('\n\n')}
            
            Виправ помилки. Поверни JSON масив об'єктів з повним оновленим кодом лише тих файлів, які змінював.
        `;

        const fixResponse = await generateWithFallback({
            contents: fixPrompt,
            config: {
                responseMimeType: 'application/json',
                responseSchema: {
                    type: 'ARRAY',
                    items: {
                        type: 'OBJECT',
                        properties: {
                            repo: { type: 'STRING', enum: ['ext', 'api'] },
                            filePath: { type: 'STRING' },
                            code: { type: 'STRING' },
                        },
                        required: ['repo', 'filePath', 'code'],
                    },
                },
            },
        });

        const fixes = JSON.parse(fixResponse.text || '[]') as Array<{
            repo: 'ext' | 'api';
            filePath: string;
            code: string;
        }>;

        for (const fix of fixes) {
            const res = await writeRepoFile(fix.repo, fix.filePath, fix.code);
            console.log(`  ✅ ${res}`);
        }

        const reposToInstall = new Set(
            fixes
                .filter((f) => f.filePath.replaceAll('\\', '/').endsWith('package.json'))
                .map((f) => f.repo)
        );

        for (const repo of reposToInstall) {
            console.log(`  📦 Запускаю npm install у [${repo}]...`);
            const installRes = await runNpmInstall(repo);
            console.log(installRes.success ? `  ✅ [${repo}] залежності оновлено` : `  ⚠️ [${repo}] ${installRes.output}`);
        }

        return { typeCheckErrors: null, tokenUsage: extractTokens(fixResponse) };
    }

    console.log('\n👨‍💻 [Developer] Починаю генерацію коду...');
    const writtenFiles: string[] = [];
    const batchTokens = { input: 0, output: 0 };
    for (const task of state.plan.tasks) {
        console.log(`  ⏳ Працюю над [${task.repo}] ${task.filePath}...`);

        const existingCode =
            task.action === 'update' ? await readRepoFile(task.repo, task.filePath) : '';

        const codePrompt = `
            ${SYSTEM_CONTEXT}
            
            Загальна архітектура фічі:
            ${state.plan.architectureSummary}
            
            Твоє поточне завдання:
            Репозиторій: ${task.repo}
            Файл: ${task.filePath}
            Дія: ${task.action}
            Інструкції: ${task.instructions}
            
            ${existingCode ? `Поточний вміст файлу (який треба оновити):\n\`\`\`typescript\n${existingCode}\n\`\`\`` : ''}
            
            Вимоги:
            - Поверни ТІЛЬКИ повний, готовий до роботи код цього файлу.
            - Не обгортай код у markdown-блоки (\`\`\`typescript ... \`\`\`), поверни чистий текст коду.
            - Переконайся, що всі імпорти та типи валідні.
        `;

        const response = await generateWithFallback({
            contents: codePrompt,
        });
        const used = extractTokens(response);
        batchTokens.input += used.input;
        batchTokens.output += used.output;

        const cleanCode = (response.text || '')
            .replace(/^```[a-z]*\n/i, '')
            .replace(/\n```$/i, '')
            .trim();

        const writeResult = await writeRepoFile(task.repo, task.filePath, cleanCode);
        console.log(`  ✅ ${writeResult}`);
        writtenFiles.push(`[${task.repo}] ${task.filePath}`);
    }

    const reposToInstall = new Set(
        state.plan.tasks
            .filter((t) => t.filePath.replaceAll('\\', '/').endsWith('package.json'))
            .map((t) => t.repo)
    );

    for (const repo of reposToInstall) {
        console.log(`  📦 Запускаю npm install у [${repo}]...`);
        const installRes = await runNpmInstall(repo);
        console.log(installRes.success ? `  ✅ [${repo}] залежності оновлено` : `  ⚠️ [${repo}] ${installRes.output}`);
    }

    return { completedFiles: writtenFiles, tokenUsage: batchTokens, };
}
/**
 * 3. АГЕНТ-QA: Запускає tsc --noEmit і залишає помилки лише по змінених файлах
 */
export async function qaNode(state: typeof FactoryState.State) {
    console.log('\n🔍 [QA] Перевіряю типізацію (tsc --noEmit) у змінених файлах...');

    const getTouched = (repo: 'ext' | 'api') =>
        state.completedFiles
            .filter((f) => f.startsWith(`[${repo}] `))
            .map((f) => f.slice(repo.length + 3));

    const apiTouched = getTouched('api');
    const extTouched = getTouched('ext');

    const [apiCheck, extCheck] = await Promise.all([
        apiTouched.length ? runTypeCheck('api') : Promise.resolve({ success: true, output: '' }),
        extTouched.length ? runTypeCheck('ext') : Promise.resolve({ success: true, output: '' }),
    ]);

    const apiFiltered = apiCheck.success ? '' : filterTypeCheckErrors(apiCheck.output, apiTouched);
    const extFiltered = extCheck.success ? '' : filterTypeCheckErrors(extCheck.output, extTouched);

    if (!apiFiltered && !extFiltered) {
        console.log('🎉 [QA] У змінених файлах помилок типізації немає.');
        return { typeCheckErrors: null };
    }

    const errors = [
        apiFiltered ? `--- API Errors ---\n${apiFiltered}` : '',
        extFiltered ? `--- EXT Errors ---\n${extFiltered}` : '',
    ]
        .filter(Boolean)
        .join('\n\n');

    console.log(`❌ [QA] Помилки у змінених файлах:\n${errors}`);

    return {
        typeCheckErrors: errors,
        retryCount: state.retryCount + 1,
    };
}