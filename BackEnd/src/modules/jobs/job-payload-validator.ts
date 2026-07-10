/**
 * Job Payload Validator  (#1136)
 *
 * Validates job payloads against per-type rules **before** they are enqueued.
 * Throwing early prevents invalid jobs from ever reaching the queue and
 * consuming worker capacity.
 *
 * Each rule entry lists the field names that are **required** for that job
 * type.  Optional checks (non-empty string, positive number, etc.) are also
 * applied where the domain warrants it.
 */
import { JobType } from './job.types';

// ---------------------------------------------------------------------------
// Validation rule DSL
// ---------------------------------------------------------------------------

interface FieldRule {
  /** Field must be present and non-null/undefined. */
  required?: boolean;
  /** Field must be a non-empty string (only checked when value is a string). */
  nonEmptyString?: boolean;
  /** Field must be a positive finite number. */
  positiveNumber?: boolean;
  /** Field must be a non-empty array. */
  nonEmptyArray?: boolean;
  /** Field must be one of the listed values. */
  oneOf?: readonly unknown[];
}

type PayloadRules = Record<string, FieldRule>;

/** Validation rules keyed by JobType. */
const PAYLOAD_RULES: Partial<Record<JobType, PayloadRules>> = {
  // -------------------------------------------------------------------------
  // Payout jobs
  // -------------------------------------------------------------------------
  [JobType.PAYOUT_PROCESS]: {
    payoutId: { required: true, nonEmptyString: true },
    organizationId: { required: true, nonEmptyString: true },
    amount: { required: true, positiveNumber: true },
    recipientAddress: { required: true, nonEmptyString: true },
  },
  [JobType.PAYOUT_SETTLE]: {
    payoutId: { required: true, nonEmptyString: true },
  },

  // -------------------------------------------------------------------------
  // Email jobs
  // -------------------------------------------------------------------------
  [JobType.EMAIL_SEND]: {
    messageId: { required: true, nonEmptyString: true },
    recipientEmail: { required: true, nonEmptyString: true },
    templateId: { required: true, nonEmptyString: true },
  },
  [JobType.EMAIL_DIGEST]: {
    organizationId: { required: true, nonEmptyString: true },
    digestType: { required: true, oneOf: ['daily', 'weekly', 'monthly'] },
    recipientEmails: { required: true, nonEmptyArray: true },
  },

  // -------------------------------------------------------------------------
  // Data export / report jobs
  // -------------------------------------------------------------------------
  [JobType.DATA_EXPORT]: {
    organizationId: { required: true, nonEmptyString: true },
    exportType: {
      required: true,
      oneOf: ['users', 'payouts', 'quests', 'analytics'],
    },
    format: { required: true, oneOf: ['csv', 'json', 'xlsx'] },
    userId: { required: true, nonEmptyString: true },
  },
  [JobType.REPORT_GENERATE]: {
    organizationId: { required: true, nonEmptyString: true },
    reportType: {
      required: true,
      oneOf: ['financial', 'activity', 'compliance'],
    },
    startDate: { required: true, nonEmptyString: true },
    endDate: { required: true, nonEmptyString: true },
  },

  // -------------------------------------------------------------------------
  // Cleanup / maintenance jobs
  // -------------------------------------------------------------------------
  [JobType.CLEANUP_EXPIRED_SESSIONS]: {
    olderThanDays: { required: true, positiveNumber: true },
  },
  [JobType.CLEANUP_OLD_LOGS]: {
    olderThanDays: { required: true, positiveNumber: true },
  },
  [JobType.DATABASE_MAINTENANCE]: {
    maintenanceType: {
      required: true,
      oneOf: ['vacuum', 'analyze', 'reindex'],
    },
  },

  // -------------------------------------------------------------------------
  // Webhook jobs
  // -------------------------------------------------------------------------
  [JobType.WEBHOOK_DELIVER]: {
    webhookId: { required: true, nonEmptyString: true },
    event: { required: true, nonEmptyString: true },
    url: { required: true, nonEmptyString: true },
    payload: { required: true },
  },
  [JobType.WEBHOOK_RETRY]: {
    webhookLogId: { required: true, nonEmptyString: true },
    attemptNumber: { required: true, positiveNumber: true },
  },

  // -------------------------------------------------------------------------
  // Analytics / metrics jobs
  // -------------------------------------------------------------------------
  [JobType.ANALYTICS_AGGREGATE]: {
    organizationId: { required: true, nonEmptyString: true },
    aggregationType: {
      required: true,
      oneOf: ['hourly', 'daily', 'weekly', 'monthly'],
    },
    metricsType: { required: true, nonEmptyArray: true },
  },
  [JobType.METRICS_COLLECT]: {
    metricsToCollect: { required: true, nonEmptyArray: true },
  },

  // -------------------------------------------------------------------------
  // Quest jobs
  // -------------------------------------------------------------------------
  [JobType.QUEST_DEADLINE_CHECK]: {
    questId: { required: true, nonEmptyString: true },
    organizationId: { required: true, nonEmptyString: true },
  },
  [JobType.QUEST_COMPLETION_VERIFY]: {
    questId: { required: true, nonEmptyString: true },
    userId: { required: true, nonEmptyString: true },
    submissionId: { required: true, nonEmptyString: true },
  },
  [JobType.QUEST_STATE_RECONCILE]: {
    // no required fields — reconciliation can be triggered without a payload
  },

  // -------------------------------------------------------------------------
  // Dependency freshness
  // -------------------------------------------------------------------------
  [JobType.DEPENDENCY_FRESHNESS_CHECK]: {
    repositoryOwner: { required: true, nonEmptyString: true },
    repositoryName: { required: true, nonEmptyString: true },
  },
};

// ---------------------------------------------------------------------------
// Validation error
// ---------------------------------------------------------------------------

export class JobPayloadValidationError extends Error {
  constructor(
    public readonly jobType: JobType,
    public readonly violations: string[],
  ) {
    super(
      `Invalid payload for job type "${jobType}": ${violations.join('; ')}`,
    );
    this.name = 'JobPayloadValidationError';
  }
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

/**
 * Validates `payload` against the rules registered for `jobType`.
 *
 * - If the job type has no registered rules the payload is accepted as-is
 *   (unknown job types are not rejected here).
 * - Throws {@link JobPayloadValidationError} with all accumulated violations
 *   if one or more rules fail.
 */
export function validateJobPayload(jobType: JobType, payload: unknown): void {
  const rules = PAYLOAD_RULES[jobType];

  // No rules registered → nothing to check.
  if (!rules || Object.keys(rules).length === 0) {
    return;
  }

  if (
    payload === null ||
    payload === undefined ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    throw new JobPayloadValidationError(jobType, [
      'payload must be a plain object',
    ]);
  }

  const data = payload as Record<string, unknown>;
  const violations: string[] = [];

  for (const [field, rule] of Object.entries(rules)) {
    const value = data[field];
    const missing = value === undefined || value === null;

    if (rule.required && missing) {
      violations.push(`"${field}" is required`);
      continue; // skip further checks for this field
    }

    if (missing) continue; // field is optional and absent — fine

    if (
      rule.nonEmptyString &&
      (typeof value !== 'string' || value.trim() === '')
    ) {
      violations.push(`"${field}" must be a non-empty string`);
    }

    if (
      rule.positiveNumber &&
      (typeof value !== 'number' || !isFinite(value) || value <= 0)
    ) {
      violations.push(`"${field}" must be a positive number`);
    }

    if (rule.nonEmptyArray && (!Array.isArray(value) || value.length === 0)) {
      violations.push(`"${field}" must be a non-empty array`);
    }

    if (rule.oneOf && !rule.oneOf.includes(value)) {
      violations.push(
        `"${field}" must be one of [${rule.oneOf.map((v) => JSON.stringify(v)).join(', ')}]`,
      );
    }
  }

  if (violations.length > 0) {
    throw new JobPayloadValidationError(jobType, violations);
  }
}
