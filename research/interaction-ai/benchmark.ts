import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { env } from '../../src/config/env';
import {
    type Attempt,
    type Complete,
    generateAttempt,
    generationMessages,
    PROMPT_VERSION,
    proposeInteraction,
    repairMessages,
} from '../../src/modules/interaction-ai/generation';
import { completeInteraction } from '../../src/modules/interaction-ai/provider';
import { type BenchmarkCase, cases } from './cases';
import { challengeCases } from './challenge-cases';
import { editorCases } from './editor-cases';
import { editorHeldoutCases } from './editor-heldout-cases';
import { evaluateBehavior } from './evaluate.mjs';

export async function compareCase(testCase: BenchmarkCase, complete: Complete) {
    const messages = generationMessages(testCase.instruction, testCase.context);
    const first = await generateAttempt(complete, messages, testCase.context);
    const retry = first.check.ok
        ? first
        : await generateAttempt(complete, messages, testCase.context);
    const repair = first.check.ok
        ? first
        : await generateAttempt(complete, repairMessages(messages, first), testCase.context);
    const configurations = await Promise.all(
        (
            [
                ['A', first],
                ['B', retry],
                ['C', repair],
            ] as const
        ).map(async ([name, last]) => {
            const attempts = last === first ? [first] : [first, last];
            const tokens = (field: 'inputTokens' | 'outputTokens') =>
                attempts.some((attempt) => attempt.completion[field] === null)
                    ? null
                    : attempts.reduce((sum, attempt) => sum + (attempt.completion[field] ?? 0), 0);
            return {
                name,
                schemaAndCapabilityValid: last.check.ok,
                proposal: last.check.ok && last.check.output.status === 'proposal',
                behavior: await evaluateBehavior(testCase, last.check),
                calls: attempts.length,
                inputTokens: tokens('inputTokens'),
                outputTokens: tokens('outputTokens'),
                latencyMs: attempts.reduce((sum, attempt) => sum + attempt.latencyMs, 0),
            };
        }),
    );
    const uniqueAttempts: Attempt[] = [
        first,
        ...(retry === first ? [] : [retry]),
        ...(repair === first ? [] : [repair]),
    ];
    return {
        id: testCase.id,
        group: testCase.group,
        split: testCase.split,
        instruction: testCase.instruction,
        messages,
        first,
        retry: retry === first ? null : retry,
        repair: repair === first ? null : repair,
        configurations,
        uniqueCalls: uniqueAttempts.length,
    };
}

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

async function runEditorSuite(args: string[], limit: number, suiteName = 'editor') {
    const selected = (suiteName === 'editor-heldout' ? editorHeldoutCases : editorCases).slice(
        0,
        limit,
    );
    const caseFile = suiteName === 'editor-heldout' ? 'editor-heldout-cases.ts' : 'editor-cases.ts';
    const caseSha256 = hash(await readFile(new URL(caseFile, import.meta.url)));
    if (!args.includes('--run')) {
        console.log(
            JSON.stringify(
                {
                    mode: 'dry-run',
                    suite: suiteName,
                    promptVersion: 'bookaria-editor-v13',
                    selected: selected.length,
                    maximumProviderCalls: selected.length * 2,
                    model: env.AI_MODEL || 'not-configured',
                    sendsRequests: false,
                },
                null,
                2,
            ),
        );
        return;
    }
    const output = args.find((arg) => arg.startsWith('--out='))?.slice(6);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(env.AI_BASE_URL).hostname);
    if (!output || !env.AI_MODEL || (!local && !env.AI_API_KEY))
        throw new Error(
            'Set AI_MODEL and AI_API_KEY on backend, and supply --out=<new-file.jsonl>.',
        );
    await writeFile(
        output,
        `${JSON.stringify({ type: 'manifest', suite: suiteName, caseFile, caseSha256, model: env.AI_MODEL, endpoint: new URL(env.AI_BASE_URL).origin, promptVersion: 'bookaria-editor-v13', checks: selected.length, startedAt: new Date().toISOString() })}\n`,
        { flag: 'wx' },
    );
    let passed = 0;
    let firstAttemptPassed = 0;
    const latencies: number[] = [];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let hasUnknownTokens = false;
    const byCategory: Record<string, { passed: number; total: number }> = {};

    for (const [index, item] of selected.entries()) {
        const categoryStats = byCategory[item.category] ?? { passed: 0, total: 0 };
        byCategory[item.category] = categoryStats;
        categoryStats.total++;
        try {
            const response = await proposeInteraction(
                completeInteraction,
                item.instruction,
                item.context,
            );
            latencies.push(Math.round(response.usage.latencyMs));
            if (response.usage.inputTokens === null || response.usage.outputTokens === null) {
                hasUnknownTokens = true;
            } else {
                totalInputTokens += response.usage.inputTokens;
                totalOutputTokens += response.usage.outputTokens;
            }
            const expectedStatus = item.fixture.status;
            let ok = response.output.status === expectedStatus;
            let reason: string | undefined = ok
                ? undefined
                : `expected ${String(expectedStatus)}, got ${response.output.status}`;
            if (ok && response.output.status === 'edit_plan' && item.assertPlan) {
                try {
                    item.assertPlan(response.output.plan, item.context);
                } catch (error) {
                    ok = false;
                    reason = error instanceof Error ? error.message : 'assertion failed';
                }
            }
            if (ok && item.assertOutput) {
                try {
                    item.assertOutput(response.output as Record<string, unknown>, item.context);
                } catch (error) {
                    ok = false;
                    reason = error instanceof Error ? error.message : 'output assertion failed';
                }
            }
            if (ok) {
                passed++;
                categoryStats.passed++;
                if (response.usage.attempts === 1) firstAttemptPassed++;
            }
            await appendFile(
                output,
                `${JSON.stringify({ type: 'case', id: item.id, category: item.category, passed: ok, ...(reason ? { reason } : {}), output: response.output, usage: response.usage })}\n`,
            );
            console.log(
                `${index + 1}/${selected.length}: ${item.id} -> ${ok ? 'PASS' : `FAIL (${reason})`} [${Math.round(response.usage.latencyMs)}ms, attempts=${response.usage.attempts}, in=${response.usage.inputTokens ?? '?'}, out=${response.usage.outputTokens ?? '?'}]`,
            );
        } catch (error) {
            const reason = error instanceof Error ? error.message : 'provider error';
            await appendFile(
                output,
                `${JSON.stringify({ type: 'case', id: item.id, category: item.category, passed: false, error: reason })}\n`,
            );
            console.log(`${index + 1}/${selected.length}: ${item.id} -> ERROR (${reason})`);
        }
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    const percentile = (p: number) =>
        sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
    const summary = {
        type: 'summary',
        model: env.AI_MODEL,
        promptVersion: 'bookaria-editor-v13',
        passed,
        total: selected.length,
        firstAttemptPassed,
        byCategory,
        latencyMs: {
            avg: latencies.length
                ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
                : null,
            p50: percentile(0.5),
            p95: percentile(0.95),
            min: sorted[0] ?? null,
            max: sorted.at(-1) ?? null,
        },
        tokens: hasUnknownTokens
            ? null
            : {
                  totalInput: totalInputTokens,
                  totalOutput: totalOutputTokens,
                  avgInput: Math.round(totalInputTokens / selected.length),
                  avgOutput: Math.round(totalOutputTokens / selected.length),
              },
    };
    await appendFile(output, `${JSON.stringify(summary)}\n`);
    console.log(JSON.stringify(summary, null, 2));
}

export async function main(args: string[]) {
    const suite = args.find((arg) => arg.startsWith('--suite='))?.split('=')[1];
    const split = args.find((arg) => arg.startsWith('--split='))?.split('=')[1] ?? 'dev';
    const repeats = Number(args.find((arg) => arg.startsWith('--repeats='))?.split('=')[1] ?? '1');
    const limit = Number(args.find((arg) => arg.startsWith('--limit='))?.split('=')[1] ?? '120');
    if (suite === 'editor' || suite === 'editor-heldout') return runEditorSuite(args, limit, suite);
    if (
        !['dev', 'test', 'challenge'].includes(split) ||
        !Number.isInteger(repeats) ||
        repeats < 1 ||
        repeats > 3 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 120
    )
        throw new Error('Use --split=dev|test|challenge --repeats=1..3 --limit=1..120');
    const corpus = split === 'challenge' ? challengeCases : cases;
    const selected = corpus.filter((item) => item.split === split).slice(0, limit);
    if (!args.includes('--run')) {
        console.log(
            JSON.stringify(
                {
                    mode: 'dry-run',
                    datasetStatus: 'draft-needs-human-review',
                    total: corpus.length,
                    selected: selected.length,
                    repeats,
                    maximumProviderCalls: selected.length * repeats * 3,
                    model: env.AI_MODEL || 'not-configured',
                    sendsRequests: false,
                },
                null,
                2,
            ),
        );
        return;
    }
    const output = args.find((arg) => arg.startsWith('--out='))?.slice(6);
    if (!output || !env.AI_MODEL || !env.AI_API_KEY)
        throw new Error(
            'Set AI_MODEL and AI_API_KEY on backend, and supply --out=<new-file.jsonl>.',
        );
    const files = [
        split === 'challenge' ? 'challenge-cases.ts' : 'cases.ts',
        'evaluate.mjs',
        '../../src/modules/interaction-ai/generation.ts',
        '../../src/modules/interaction-ai/provider.ts',
        '../../src/schema/api/interaction-ai.schema.ts',
        '../../../bookaria-viewer/src/scene-core/InteractionRunner.ts',
    ];
    const hashes = Object.fromEntries(
        await Promise.all(
            files.map(async (file) => [file, hash(await readFile(new URL(file, import.meta.url)))]),
        ),
    );
    const manifest = {
        type: 'manifest',
        startedAt: new Date().toISOString(),
        split,
        repeats,
        selected: selected.map((item) => item.id),
        datasetStatus: 'draft-needs-human-review',
        model: env.AI_MODEL,
        endpoint: new URL(env.AI_BASE_URL).origin,
        promptVersion: PROMPT_VERSION,
        hashes,
        parameters: {
            max_completion_tokens: 4096,
            response_format: { type: 'json_object' },
            timeoutMs: env.AI_TIMEOUT_MS,
        },
        node: process.version,
    };
    await writeFile(output, `${JSON.stringify(manifest)}\n`, { flag: 'wx' });
    let completed = 0,
        uniqueCalls = 0;
    const totals = {
        A: { passed: 0, valid: 0 },
        B: { passed: 0, valid: 0 },
        C: { passed: 0, valid: 0 },
    };
    for (let repeat = 1; repeat <= repeats; repeat++)
        for (const item of selected) {
            try {
                const result = await compareCase(item, completeInteraction);
                await appendFile(
                    output,
                    `${JSON.stringify({ type: 'case', repeat, ...result })}\n`,
                );
                completed++;
                uniqueCalls += result.uniqueCalls;
                for (const configuration of result.configurations) {
                    if (configuration.behavior.passed) totals[configuration.name].passed++;
                    if (configuration.schemaAndCapabilityValid) totals[configuration.name].valid++;
                }
                console.log(`${completed}/${selected.length * repeats}: ${item.id}`);
            } catch {
                // A provider failure is a failed run, not an invalid model answer. Preserve partial evidence.
                await appendFile(
                    output,
                    `${JSON.stringify({ type: 'run_error', id: item.id, repeat, completed, planned: selected.length * repeats, message: 'Provider or evaluation failed; run incomplete. Token usage of interrupted calls is unknown.' })}\n`,
                );
                throw new Error(
                    'Benchmark stopped; partial evidence saved. Check provider/configuration. Do not treat this as a completed comparison.',
                );
            }
        }
    const summary = {
        type: 'summary',
        completed,
        planned: selected.length * repeats,
        uniqueCalls,
        totals,
        note: 'Group paraphrases/repeats for statistical analysis. Token cost is not an invoice; review raw usage and current pricing. Negative-response wording requires human review.',
    };
    await appendFile(output, `${JSON.stringify(summary)}\n`);
    console.log(JSON.stringify(summary, null, 2));
}
