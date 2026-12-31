/**
 * Workflow Worker — Polling Outbox Processor
 *
 * Polls the workflow_jobs table every POLL_INTERVAL_MS milliseconds and
 * processes one ready job per tick. Integrates with the bootstrap lifecycle.
 *
 * Call startWorker() once after the server is listening.
 * Call stopWorker() for clean shutdown (tests, SIGTERM).
 */

import { claimNextJob, hasStalledEmail, markJobCompleted, markJobFailed, rescheduleJob } from "./queue";
import { processJob } from "./processor";
import { sendEmail } from "../notifications/mailgun";

const POLL_INTERVAL_MS = 5_000;
const STALL_MS = 10 * 60_000;
const TAG = "[worker]";

let interval: ReturnType<typeof setInterval> | null = null;
let monitor: ReturnType<typeof setInterval> | null = null;
let lastPoll = 0;
let checking = false;
let alertedReason: string | null = null;
let isRunning = false;

export function startWorker(): void {
  if (interval) return;
  lastPoll = Date.now();
  interval = setInterval(tick, POLL_INTERVAL_MS);
  if (process.env.NODE_ENV === "production") {
    monitor = setInterval(checkHealth, 60_000);
  }
  console.log(`${TAG} outbox processor started (${POLL_INTERVAL_MS / 1000}s poll interval)`);
}

export function stopWorker(): void {
  if (monitor) {
    clearInterval(monitor);
    monitor = null;
    alertedReason = null;
  }
  if (interval) {
    clearInterval(interval);
    interval = null;
    console.log(`${TAG} outbox processor stopped`);
  }
}

// Run independently of tick so a hung job or unavailable database can still raise an alert.
async function checkHealth(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const cutoff = new Date(Date.now() - STALL_MS);
    const stalled = lastPoll <= cutoff.getTime();
    if (!stalled && !(await hasStalledEmail(cutoff))) {
      alertedReason = null;
      return;
    }

    const reason = stalled
      ? "The workflow worker has not successfully polled the database for 10 minutes."
      : "An email notification is at least 10 minutes overdue or exhausted its retries in the last day.";
    if (alertedReason === reason) return;
    console.error(`${TAG} ${reason}`);
    const result = await sendEmail(
      process.env.CONTACT_NOTIFICATION_EMAIL || "matt@vivawebdesigns.com",
      "Viva website notification queue needs attention",
      `<p>${reason}</p><p>Check the workflow jobs and Railway logs for VivaWebDesigns.com. Contact form emails may be delayed.</p>`,
      { tags: ["workflow-alert"] },
    );
    if (result.status === "sent") alertedReason = reason;
  } catch (error) {
    console.error(`${TAG} notification health check failed`, error instanceof Error ? error.message : error);
  } finally {
    checking = false;
  }
}

async function tick(): Promise<void> {
  if (isRunning) return;
  isRunning = true;

  try {
    const job = await claimNextJob();
    lastPoll = Date.now();
    if (!job) return;

    console.log(`${TAG} processing job ${job.id} type=${job.type} attempt=${job.attempts}`);

    try {
      const result = await processJob(job);
      if (result.status === "rescheduled") {
        await rescheduleJob(job.id, result.payload, result.nextRunAt, job.attempts);
        console.log(`${TAG} job ${job.id} rescheduled for ${result.nextRunAt.toISOString()}`);
      } else {
        await markJobCompleted(job.id);
        console.log(`${TAG} job ${job.id} completed`);
      }
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      console.error(`${TAG} job ${job.id} failed (attempt ${job.attempts}/${job.maxAttempts}): ${msg}`);
      await markJobFailed(job.id, msg, job.attempts, job.maxAttempts);
    }
  } catch (err: any) {
    console.error(`${TAG} worker tick error: ${err?.message ?? err}`);
  } finally {
    isRunning = false;
  }
}
