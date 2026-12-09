import { generateWithFallback } from './config.js';
import { FactoryState, PlanSchema, ArchitectPlan } from './state.js';
import { getRepoTree, readRepoFile, writeRepoFile, runTypeCheck } from './tools.js';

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

/**
 * 1. АГЕНТ-АРХІТЕКТОР: Аналізує репозиторії та створює JSON-план змін
 */
export async function architectNode(state: typeof FactoryState.State) {
    console.log('\n🧠 [Architect] Аналізую кодову базу та проєктую рішення...');

    const extTree = await getRepoTree('ext');
    const apiTree = await getRepoTree('api');

    // Читаємо ключові файли, щоб Архітектор знав поточні типи, залежності та логіку
    const currentAiTutor = await readRepoFile('ext', 'utils/aiTutor.ts');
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

Поточний код [ext] utils/aiTutor.ts:
${currentAiTutor}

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

    return { plan: validatedPlan };
}

/**
 * 2. АГЕНТ-РОЗРОБНИК: Пише або виправляє код по кожному файлу з плану
 */
export async function developerNode(state: typeof FactoryState.State) {
    if (!state.plan) throw new Error('План архітектора відсутній');

    // Якщо це цикл виправлення помилок від QA
    if (state.typeCheckErrors) {
        console.log(`\n🛠️ [Developer] Виправляю помилки типізації (Спроба ${state.retryCount})...`);

        const fixPrompt = `
${SYSTEM_CONTEXT}
Під час перевірки TypeScript виникли помилки:
${state.typeCheckErrors}

Ось список файлів, які були змінені:
${state.completedFiles.join('\n')}

Виправ помилки. Поверни JSON масив об'єктів з оновленим кодом файлів.
`;
        // Для першого MVP повернемо помилку в консоль, а повний автофікс підключимо на наступному кроці
        // або реалізуємо через ту саму схему файлів:
        const fixResponse = await generateWithFallback({
            contents: `${fixPrompt}\nПрочитай поточні версії файлів та поверни виправлені версії.`,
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

        return { typeCheckErrors: null };
    }

    // Звичайне виконання плану по кроках
    console.log('\n👨‍💻 [Developer] Починаю генерацію коду...');
    const writtenFiles: string[] = [];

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

        // Очищаємо від випадкових markdown-бектіків, якщо модель їх додала
        const cleanCode = (response.text || '')
            .replace(/^```[a-z]*\n/i, '')
            .replace(/\n```$/i, '')
            .trim();

        const writeResult = await writeRepoFile(task.repo, task.filePath, cleanCode);
        console.log(`  ✅ ${writeResult}`);
        writtenFiles.push(`[${task.repo}] ${task.filePath}`);
    }

    return { completedFiles: writtenFiles };
}

/**
 * 3. АГЕНТ-QA: Запускає tsc --noEmit в обох проєктах
 */
export async function qaNode(state: typeof FactoryState.State) {
    console.log('\n🔍 [QA] Перевіряю типізацію (tsc --noEmit) в обох проєктах...');

    const apiCheck = await runTypeCheck('api');
    const extCheck = await runTypeCheck('ext');

    if (apiCheck.success && extCheck.success) {
        console.log('🎉 [QA] Перевірка пройдена успішно! Помилок типізації немає.');
        return { typeCheckErrors: null };
    }

    const errors = [
        !apiCheck.success ? `--- API Errors ---\n${apiCheck.output}` : '',
        !extCheck.success ? `--- EXT Errors ---\n${extCheck.output}` : '',
    ]
        .filter(Boolean)
        .join('\n\n');

    console.log(`❌ [QA] Знайдено помилки компіляції:\n${errors}`);

    return {
        typeCheckErrors: errors,
        retryCount: state.retryCount + 1,
    };
}
