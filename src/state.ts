import { Annotation } from '@langchain/langgraph';
import { z } from 'zod';

// Схема одного кроку змін, яку генерує Архітектор
export const FileTaskSchema = z.object({
    repo: z.enum(['ext', 'api']).describe('Цільовий репозиторій: ext (розширення) або api (бекенд)'),
    filePath: z.string().describe('Відносний шлях до файлу, наприклад api/ai.ts або utils/aiTutor.ts'),
    action: z.enum(['create', 'update']).describe('Створити новий файл чи оновити існуючий'),
    instructions: z.string().describe('Детальне технічне завдання, що саме має бути в цьому файлі, типи, імпорти, логіка'),
});

// Схема всього архітектурного плану
export const PlanSchema = z.object({
    architectureSummary: z.string().describe('Короткий опис архітектурного рішення та контрактів між ext і api'),
    tasks: z.array(FileTaskSchema).describe('Послідовний список файлів, які потрібно створити або оновити (спочатку api, потім ext)'),
});

export type FileTask = z.infer<typeof FileTaskSchema>;
export type ArchitectPlan = z.infer<typeof PlanSchema>;

// Стан графа LangGraph
export const FactoryState = Annotation.Root({
    userGoal: Annotation<string>(),
    plan: Annotation<ArchitectPlan | null>({
        reducer: (_, next) => next,
        default: () => null,
    }),
    completedFiles: Annotation<string[]>({
        reducer: (prev, next) => [...prev, ...next],
        default: () => [],
    }),
    typeCheckErrors: Annotation<string | null>({
        reducer: (_, next) => next,
        default: () => null,
    }),
    retryCount: Annotation<number>({
        reducer: (prev, next) => next,
        default: () => 0,
    }),
    startedAt: Annotation<number>({
        reducer: (_, next) => next,
        default: () => Date.now(),
    }),
    tokenUsage: Annotation<{ input: number; output: number }>({
        reducer: (prev, next) => ({
            input: prev.input + next.input,
            output: prev.output + next.output,
        }),
        default: () => ({ input: 0, output: 0 }),
    }),
});
