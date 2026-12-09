import { GoogleGenAI, GenerateContentParameters } from '@google/genai';
import * as dotenv from 'dotenv';
import * as path from 'node:path';

dotenv.config();

if (!process.env.GEMINI_API_KEY) {
    throw new Error('Помилка: GEMINI_API_KEY не знайдено у файлі .env');
}

export const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const REPOS = {
    ext: path.resolve(process.cwd(), process.env.EXT_REPO_PATH || '../language-tutor-ext'),
    api: path.resolve(process.cwd(), process.env.API_REPO_PATH || '../language-tutor-api'),
} as const;

export type RepoTarget = keyof typeof REPOS;

// Ланцюжок моделей від найновішої до резервних на випадок 503 / 429
export const MODEL_CHAIN = [
    'gemini-3.5-flash',
    'gemini-3.8-flash',
] as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Надійний виклик Gemini API з автоматичним Retry (Exponential Backoff) та Fallback на інші моделі
 */
export async function generateWithFallback(
    params: Omit<GenerateContentParameters, 'model'>
) {
    let lastError: unknown;

    for (const model of MODEL_CHAIN) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                return await ai.models.generateContent({
                    ...params,
                    model,
                });
            } catch (err: any) {
                lastError = err;
                const status = err?.status;
                // Якщо 503 (перевантаження) або 429 (ліміт запитів) — чекаємо і пробуємо ще раз
                if (status === 503 || status === 429) {
                    const delay = attempt * 3000;
                    console.warn(
                        `  ⚠️ [API ${status}] Модель ${model} перевантажена. Повтор через ${delay / 1000}с (спроба ${attempt}/2)...`
                    );
                    await sleep(delay);
                } else {
                    // Якщо 404 (модель недоступна) — одразу переходимо до наступної моделі в ланцюжку
                    console.warn(`  ⚠️ Модель ${model} недоступна (${status}), перемикаюсь на наступну...`);
                    break;
                }
            }
        }
    }

    throw lastError;
}
