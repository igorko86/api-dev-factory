import { StateGraph, START, END, MemorySaver } from '@langchain/langgraph';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { FactoryState } from './state.js';
import { architectNode, developerNode, qaNode } from './agents.js';
import { commitTouchedFiles } from './tools.js';

const MAX_RETRIES = 3;

/**
 * Умовний перехід (Conditional Edge) після перевірки QA:
 * Вирішує, чи повертати код на доопрацювання, чи завершувати роботу.
 */
function shouldContinueAfterQA(
    state: typeof FactoryState.State
): 'developer' | 'commit' | typeof END {
    if (!state.typeCheckErrors) {
        return 'commit';
    }

    if (state.retryCount >= MAX_RETRIES) {
        console.log(`\n⚠️ Досягнуто ліміт спроб (${MAX_RETRIES}). Зупиняю цикл без коміту.`);
        return END;
    }

    return 'developer';
}


async function commitNode(state: typeof FactoryState.State) {
    console.log('\n📦 [Commit] Фіксую зміни в Git...');

    const getTouched = (repo: 'ext' | 'api') =>
        state.completedFiles
            .filter((f) => f.startsWith(`[${repo}] `))
            .map((f) => f.slice(repo.length + 3));

    const message = `feat(factory): ${state.userGoal.replace(/\s+/g, ' ').trim().slice(0, 60)}`;

    for (const repo of ['api', 'ext'] as const) {
        const files = getTouched(repo);
        if (!files.length) continue;

        const res = await commitTouchedFiles(repo, files, message);
        console.log(`  [${repo}] ${res.committed ? '✅' : 'ℹ️'} ${res.output}`);
    }

    return {};
}

// 1. Будуємо граф агентів
const workflow = new StateGraph(FactoryState)
    .addNode('architect', architectNode)
    .addNode('developer', developerNode)
    .addNode('qa', qaNode)
    .addNode('commit', commitNode)
    .addEdge(START, 'architect')
    .addEdge('architect', 'developer')
    .addEdge('developer', 'qa')
    .addConditionalEdges('qa', shouldContinueAfterQA, {
        developer: 'developer',
        commit: 'commit',
        [END]: END,
    })
    .addEdge('commit', END);

// Додаємо MemorySaver, щоб граф міг ставати на паузу (interrupt) і продовжувати роботу
const checkpointer = new MemorySaver();
const app = workflow.compile({
    checkpointer,
    // Зупиняємо виконання ПЕРЕД тим, як developer почне змінювати файли на диску
    interruptBefore: ['developer'],
});

/**
 * Запуск CLI-інтерфейсу фабрики
 */
async function runFactory() {
    const userGoal = process.argv.slice(2).join(' ');

    if (!userGoal) {
        console.log('❌ Будь ласка, вкажіть задачу при запуску.');
        console.log('Приклад: npm run factory "Створити ендпоінт api/ai.ts для генерації уроку та чату"');
        process.exit(1);
    }

    const config = { configurable: { thread_id: `task-${Date.now()}` } };

    console.log(`🚀 Запускаю AI Dev Factory...`);
    console.log(`🎯 Задача: ${userGoal}`);

    // Крок 1: Запускаємо граф (він виконає architectNode і зупиниться перед developerNode)
    await app.invoke({ userGoal }, config);

    // Запитуємо підтвердження у користувача (Human-in-the-loop)
    const rl = readline.createInterface({ input, output });
    const answer = await rl.question(
        '\n❓ Затверджуєте цей план і дозволяєте запис файлів на диск? (y/n): '
    );
    rl.close();

    if (answer.trim().toLowerCase() !== 'y') {
        console.log('🛑 Виконання скасовано користувачем.');
        process.exit(0);
    }

    // Крок 2: Продовжуємо виконання графа з точки зупинки (передаємо null як вхідні дані)
    console.log('\n▶️ Продовжую роботу фабрики...');
    await app.invoke(null, config);

    console.log('\n🏁 Роботу фабрики завершено!');
}

runFactory().catch((err) => {
    console.error('💥 Критична помилка фабрики:', err);
});
