import 'dotenv/config';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { Queue } from 'bullmq';
import { Client } from 'pg';
import { AGENT_RUNS_QUEUE } from '../../src/queue/queue.constants';

const API = process.env.CHAOS_API_URL ?? 'http://localhost:3000';
const FLAKY = Number(process.env.RETRY_FLAKY_RUNS ?? 5);
const DEAD = Number(process.env.RETRY_DEAD_RUNS ?? 5);
const CONTROL = Number(process.env.RETRY_CONTROL_RUNS ?? 3);
const TIMEOUT_MS = Number(process.env.CHAOS_TIMEOUT_MS ?? 5 * 60_000);
const QUIET_MS = 12_000; // after the last run finishes, wait to confirm no further attempts happen
// BullMQ backoff is 2000 ms, then 4000 ms. Allow 250 ms of polling error on each.
const MIN_GAP_BEFORE_ATTEMPT_2 = 1750;
const MIN_GAP_BEFORE_ATTEMPT_3 = 3750;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WORKER_ENTRY = ['dist/worker.js', 'dist/src/worker.js'].find((p) => existsSync(p));

type Kind = 'flaky' | 'dead' | 'control';
interface Check {
    name: string;
    ok: boolean;
    detail: string;
}

async function main() {
    if (!WORKER_ENTRY) throw new Error('worker build not found; run `npm run build` first');

    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const queue = new Queue(AGENT_RUNS_QUEUE, {
        connection: { host: process.env.REDIS_HOST ?? 'localhost', port: Number(process.env.REDIS_PORT ?? 6379) },
    });

    // ---- two workers with failure injection on, nothing else random ----
    const workerEnv = {
        ...process.env,
        LLM_PROVIDER: 'scripted',
        SCRIPTED_LLM_DELAY_MS: '100',
        CHAOS_FAILURE_INJECTION: '1',
        CHAOS_CRASH_RATE: '0',
        CHAOS_FREEZE_RATE: '0',
        CHAOS_KILL_AFTER_STEP: '',
        CHAOS_NAIVE_EFFECTS: '',
        CHAOS_DISABLE_FENCING: '',
    };
    const children: ChildProcess[] = [];
    for (let i = 0; i < 2; i++) {
        children.push(spawn(process.execPath, [WORKER_ENTRY], { env: workerEnv, stdio: 'ignore' }));
    }
    const stopWorkers = () => children.forEach((c) => c.kill('SIGKILL'));

    // ---- submit runs through the real API ----
    const batch = Date.now();
    const plan: Kind[] = [
        ...Array<Kind>(FLAKY).fill('flaky'),
        ...Array<Kind>(DEAD).fill('dead'),
        ...Array<Kind>(CONTROL).fill('control'),
    ];
    const runs: { id: string; kind: Kind }[] = [];
    try {
        for (const [i, kind] of plan.entries()) {
            const marker = kind === 'flaky' ? ' [flaky:2]' : kind === 'dead' ? ' [fail]' : '';
            const res = await fetch(`${API}/runs`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `retry-${batch}-${kind}-${i}` },
                body: JSON.stringify({ agent: 'retry', input: { task: `retry ${kind} [effect]${marker} #${i}` } }),
            });
            if (!res.ok) throw new Error(`POST /runs failed: ${res.status} ${await res.text()}`);
            runs.push({ id: ((await res.json()) as { id: string }).id, kind });
        }
    } catch (e) {
        stopWorkers();
        await queue.close();
        await db.end();
        throw new Error(`could not submit runs (is the API running on ${API}?): ${String(e)}`);
    }
    console.log(`submitted ${runs.length} runs: ${FLAKY} flaky, ${DEAD} always failing, ${CONTROL} control`);

    // ---- watch the runs; remember when each attempt number was first seen ----
    const ids = runs.map((r) => r.id);
    const seen = new Map<string, Map<number, number>>();
    const isFinal = (s: string) => ['succeeded', 'dead', 'failed', 'cancelled'].includes(s);
    const deadline = Date.now() + TIMEOUT_MS;
    let allFinalAt = 0;
    while (Date.now() < deadline) {
        const { rows } = await db.query('SELECT id, attempt, status FROM runs WHERE id = ANY($1::uuid[])', [ids]);
        const now = Date.now();
        for (const r of rows) {
            const m = seen.get(r.id) ?? new Map<number, number>();
            if (!m.has(r.attempt)) m.set(r.attempt, now);
            seen.set(r.id, m);
        }
        if (allFinalAt === 0 && rows.every((r) => isFinal(r.status))) {
            allFinalAt = now;
            console.log('  all runs reached a final state; waiting to confirm no further attempts...');
        }
        if (allFinalAt !== 0 && now - allFinalAt >= QUIET_MS) break;
        await sleep(250);
    }
    stopWorkers();

    // ---- verify ----
    const idsOf = (k: Kind) => runs.filter((r) => r.kind === k).map((r) => r.id);
    const rowsOf = async (k: Kind) =>
        (await db.query('SELECT status, attempt, error FROM runs WHERE id = ANY($1::uuid[])', [idsOf(k)])).rows as {
            status: string;
            attempt: number;
            error: string | null;
        }[];
    const count = async (sql: string, params: unknown[]) => Number((await db.query(sql, params)).rows[0].bad);

    const checks: Check[] = [];

    const flaky = await rowsOf('flaky');
    checks.push({
        name: 'flaky runs (LLM fails twice) were retried and succeeded on attempt 3',
        ok: flaky.length === FLAKY && flaky.every((r) => r.status === 'succeeded' && r.attempt === 3),
        detail: flaky.map((r) => `${r.status}/${r.attempt}`).join(' '),
    });

    const control = await rowsOf('control');
    checks.push({
        name: 'control runs succeeded on attempt 1 (no retries when nothing fails)',
        ok: control.length === CONTROL && control.every((r) => r.status === 'succeeded' && r.attempt === 1),
        detail: control.map((r) => `${r.status}/${r.attempt}`).join(' '),
    });

    const deadRows = await rowsOf('dead');
    checks.push({
        name: 'always-failing runs ended dead after exactly 3 attempts, error recorded',
        ok:
            deadRows.length === DEAD &&
            deadRows.every((r) => r.status === 'dead' && r.attempt === 3 && (r.error ?? '').includes('INJECTED')),
        detail: deadRows.map((r) => `${r.status}/${r.attempt}`).join(' '),
    });

    const badSucceeded = await count(
        `SELECT count(*)::int AS bad FROM runs r WHERE r.id = ANY($1::uuid[]) AND (
       (SELECT count(*) FROM steps s WHERE s.run_id = r.id) <> 7
       OR (SELECT coalesce(max(step_index), -1) FROM steps s WHERE s.run_id = r.id) <> 6
       OR r.tokens_used <> coalesce((SELECT sum(coalesce(tokens_in, 0) + coalesce(tokens_out, 0))
                                     FROM steps s WHERE s.run_id = r.id), 0)
       OR (SELECT count(*) FROM effects e WHERE e.run_id = r.id) <> 1
       OR (SELECT count(*) FROM tool_calls t WHERE t.run_id = r.id AND t.status = 'done') <> 3)`,
        [[...idsOf('flaky'), ...idsOf('control')]],
    );
    checks.push({
        name: 'retried runs have complete, consistent data (7 steps, exact tokens, 1 effect, 3 tool calls)',
        ok: badSucceeded === 0,
        detail: `${badSucceeded} runs with a problem`,
    });

    const badDead = await count(
        `SELECT count(*)::int AS bad FROM runs r WHERE r.id = ANY($1::uuid[]) AND (
       (SELECT count(*) FROM steps s WHERE s.run_id = r.id) <> 2
       OR r.tokens_used <> coalesce((SELECT sum(coalesce(tokens_in, 0) + coalesce(tokens_out, 0))
                                     FROM steps s WHERE s.run_id = r.id), 0)
       OR (SELECT count(*) FROM effects e WHERE e.run_id = r.id) <> 0)`,
        [idsOf('dead')],
    );
    checks.push({
        name: 'dead runs kept their 2 checkpointed steps, exact tokens, and caused no side effects',
        ok: badDead === 0,
        detail: `${badDead} runs with a problem`,
    });

    let inFailedSet = 0;
    for (const id of idsOf('dead')) {
        const job = await queue.getJob(id);
        if (job && (await job.getState()) === 'failed' && (job.failedReason ?? '').includes('INJECTED')) inFailedSet++;
    }
    checks.push({
        name: 'dead runs sit in the BullMQ failed set (the dead-letter queue)',
        ok: inFailedSet === DEAD,
        detail: `${inFailedSet}/${DEAD} found with state failed`,
    });

    const gap1: number[] = [];
    const gap2: number[] = [];
    for (const id of [...idsOf('flaky'), ...idsOf('dead')]) {
        const m = seen.get(id);
        const [t1, t2, t3] = [m?.get(1), m?.get(2), m?.get(3)];
        if (t1 && t2) gap1.push(t2 - t1);
        if (t2 && t3) gap2.push(t3 - t2);
    }
    const min = (a: number[]) => (a.length ? Math.min(...a) : 0);
    checks.push({
        name: 'backoff grows between attempts (about 2 s, then about 4 s)',
        ok:
            gap1.length === FLAKY + DEAD &&
            gap2.length === FLAKY + DEAD &&
            min(gap1) >= MIN_GAP_BEFORE_ATTEMPT_2 &&
            min(gap2) >= MIN_GAP_BEFORE_ATTEMPT_3,
        detail: `shortest wait before attempt 2: ${min(gap1)} ms, before attempt 3: ${min(gap2)} ms`,
    });

    const statusCounts = (
        await db.query('SELECT status, count(*)::int AS n FROM runs WHERE id = ANY($1::uuid[]) GROUP BY status', [ids])
    ).rows;
    console.log('\n=== RETRY / DEAD-LETTER TEST RESULT ===');
    console.log(`runs: ${runs.length}   final statuses: ${JSON.stringify(Object.fromEntries(statusCounts.map((r) => [r.status, r.n])))}`);
    console.log('');
    for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}  [${c.detail}]`);

    await queue.close();
    await db.end();
    process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});