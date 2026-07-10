import { JobsService } from '#src/modules/jobs/jobs.service';
import {
  validateJobPayload,
  JobPayloadValidationError,
} from '#src/modules/jobs/job-payload-validator';
import { JobType } from '#src/modules/jobs/job.types';

// ---------------------------------------------------------------------------
// Existing JobsService unit tests (unchanged)
// ---------------------------------------------------------------------------

describe('JobsService (unit)', () => {
  let service: JobsService;

  beforeEach(() => {
    service = new JobsService();
  });

  it('should expose getQueue and return undefined for unknown before init', () => {
    expect(service.getQueue('nonexistent')).toBeUndefined();
  });

  it('addJob should throw when queue not found', async () => {
    await expect(service.addJob('nope', {})).rejects.toThrow();
  });

  describe('onModuleDestroy', () => {
    it('should pause workers, close workers, and then close queues sequentially', async () => {
      const callOrder: string[] = [];
      const mockWorker = {
        name: 'test-worker',
        pause: jest.fn().mockImplementation(async () => {
          callOrder.push('worker.pause');
        }),
        close: jest.fn().mockImplementation(async () => {
          callOrder.push('worker.close');
        }),
      };
      const mockQueue = {
        close: jest.fn().mockImplementation(async () => {
          callOrder.push('queue.close');
        }),
      };

      service['workers'] = [mockWorker as any];
      service['queues'] = { 'test-queue': mockQueue as any };

      await service.onModuleDestroy();

      expect(mockWorker.pause).toHaveBeenCalledWith(true);
      expect(mockWorker.close).toHaveBeenCalled();
      expect(mockQueue.close).toHaveBeenCalled();
      expect(callOrder).toEqual([
        'worker.pause',
        'worker.close',
        'queue.close',
      ]);
    });

    it('should force close worker on drain timeout', async () => {
      process.env.WORKER_SHUTDOWN_TIMEOUT_MS = '10';
      let timer: NodeJS.Timeout | undefined = undefined;
      const mockWorker = {
        name: 'slow-worker',
        pause: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              timer = setTimeout(resolve, 50);
            }),
        ),
      };

      service['workers'] = [mockWorker as any];
      service['queues'] = {};

      await service.onModuleDestroy();

      // Should have been force closed (i.e. called close with true)
      expect(mockWorker.close).toHaveBeenCalledWith(true);
      clearTimeout(timer);
      delete process.env.WORKER_SHUTDOWN_TIMEOUT_MS;
    });
  });

  // -------------------------------------------------------------------------
  // addJob: payload validation integration
  // -------------------------------------------------------------------------

  describe('addJob – payload validation', () => {
    /**
     * Helper: inject a mock queue so addJob reaches the validation step
     * without needing a real Redis connection.
     * Also stubs the tracing service so "happy path" tests don't fail on
     * missing DI dependencies.
     */
    function injectMockQueue(svc: JobsService, queueName: string) {
      const mockQueue = {
        add: jest.fn().mockResolvedValue({ id: 'mock-job-id' }),
      };
      svc['queues'] = { [queueName]: mockQueue as any };

      // Stub tracing so tests that pass validation can reach queue.add()
      svc['tracing'] = {
        getCurrentContext: jest.fn().mockReturnValue(undefined),
        trace: jest
          .fn()
          .mockImplementation((_name: string, fn: () => any) =>
            fn({ attributes: {} }),
          ),
      } as any;

      return mockQueue;
    }

    it('rejects a PAYOUT_PROCESS job with a missing required field', async () => {
      injectMockQueue(service, 'payouts');
      const badPayload = {
        // payoutId missing
        organizationId: 'org-1',
        amount: 100,
        recipientAddress: 'GABC...',
      };
      await expect(
        service.addJob('payouts', badPayload, {}, JobType.PAYOUT_PROCESS),
      ).rejects.toThrow(JobPayloadValidationError);
    });

    it('rejects a PAYOUT_PROCESS job when amount is not a positive number', async () => {
      injectMockQueue(service, 'payouts');
      const badPayload = {
        payoutId: 'p-1',
        organizationId: 'org-1',
        amount: -50,
        recipientAddress: 'GABC...',
      };
      await expect(
        service.addJob('payouts', badPayload, {}, JobType.PAYOUT_PROCESS),
      ).rejects.toThrow(JobPayloadValidationError);
    });

    it('accepts a valid PAYOUT_PROCESS payload and enqueues the job', async () => {
      const mockQueue = injectMockQueue(service, 'payouts');
      const goodPayload = {
        payoutId: 'p-1',
        organizationId: 'org-1',
        amount: 250,
        recipientAddress: 'GABC...',
      };
      await expect(
        service.addJob('payouts', goodPayload, {}, JobType.PAYOUT_PROCESS),
      ).resolves.toBeDefined();
      expect(mockQueue.add).toHaveBeenCalledTimes(1);
    });

    it('rejects an EMAIL_SEND job when templateId is an empty string', async () => {
      injectMockQueue(service, 'email');
      const badPayload = {
        messageId: 'msg-1',
        recipientEmail: 'user@example.com',
        templateId: '   ', // whitespace-only → non-empty string violation
      };
      await expect(
        service.addJob('email', badPayload, {}, JobType.EMAIL_SEND),
      ).rejects.toThrow(JobPayloadValidationError);
    });

    it('rejects an EMAIL_DIGEST job with an invalid digestType', async () => {
      injectMockQueue(service, 'email');
      const badPayload = {
        organizationId: 'org-1',
        digestType: 'quarterly', // not in the allowed set
        recipientEmails: ['a@b.com'],
      };
      await expect(
        service.addJob('email', badPayload, {}, JobType.EMAIL_DIGEST),
      ).rejects.toThrow(JobPayloadValidationError);
    });

    it('rejects a DATA_EXPORT job with an invalid format', async () => {
      injectMockQueue(service, 'exports');
      const badPayload = {
        organizationId: 'org-1',
        exportType: 'users',
        format: 'xml', // not in ['csv', 'json', 'xlsx']
        userId: 'u-1',
      };
      await expect(
        service.addJob('exports', badPayload, {}, JobType.DATA_EXPORT),
      ).rejects.toThrow(JobPayloadValidationError);
    });

    it('rejects an ANALYTICS_AGGREGATE job with an empty metricsType array', async () => {
      injectMockQueue(service, 'analytics');
      const badPayload = {
        organizationId: 'org-1',
        aggregationType: 'daily',
        metricsType: [], // must be non-empty
      };
      await expect(
        service.addJob(
          'analytics',
          badPayload,
          {},
          JobType.ANALYTICS_AGGREGATE,
        ),
      ).rejects.toThrow(JobPayloadValidationError);
    });

    it('accepts a job without a jobType without validation (backward-compat)', async () => {
      const mockQueue = injectMockQueue(service, 'notifications');
      // No jobType supplied → validation is skipped entirely
      await expect(
        service.addJob('notifications', { anything: true }),
      ).resolves.toBeDefined();
      expect(mockQueue.add).toHaveBeenCalledTimes(1);
    });

    it('accepts a WEBHOOK_DELIVER job with a valid payload', async () => {
      const mockQueue = injectMockQueue(service, 'webhooks');
      const goodPayload = {
        webhookId: 'wh-1',
        event: 'quest.completed',
        url: 'https://example.com/hook',
        payload: { questId: 'q-1' },
      };
      await expect(
        service.addJob('webhooks', goodPayload, {}, JobType.WEBHOOK_DELIVER),
      ).resolves.toBeDefined();
      expect(mockQueue.add).toHaveBeenCalledTimes(1);
    });

    it('validation error message lists all violations', async () => {
      injectMockQueue(service, 'payouts');
      const badPayload = {
        // payoutId, organizationId, amount, recipientAddress all missing
      };
      try {
        await service.addJob('payouts', badPayload, {}, JobType.PAYOUT_PROCESS);
        fail('Expected JobPayloadValidationError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(JobPayloadValidationError);
        const validationErr = err as JobPayloadValidationError;
        expect(validationErr.jobType).toBe(JobType.PAYOUT_PROCESS);
        expect(validationErr.violations).toHaveLength(4);
        expect(validationErr.message).toContain('"payoutId" is required');
        expect(validationErr.message).toContain('"organizationId" is required');
        expect(validationErr.message).toContain('"amount" is required');
        expect(validationErr.message).toContain(
          '"recipientAddress" is required',
        );
      }
    });

    it('does not enqueue the job when validation fails', async () => {
      const mockQueue = injectMockQueue(service, 'payouts');
      try {
        await service.addJob(
          'payouts',
          {
            /* missing all required fields */
          },
          {},
          JobType.PAYOUT_PROCESS,
        );
      } catch {
        // expected
      }
      expect(mockQueue.add).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// validateJobPayload unit tests (pure function — no service needed)
// ---------------------------------------------------------------------------

describe('validateJobPayload', () => {
  it('passes when all required fields are present and valid', () => {
    expect(() =>
      validateJobPayload(JobType.PAYOUT_PROCESS, {
        payoutId: 'p-1',
        organizationId: 'org-1',
        amount: 100,
        recipientAddress: 'GABC...',
      }),
    ).not.toThrow();
  });

  it('throws JobPayloadValidationError for missing required field', () => {
    expect(() => validateJobPayload(JobType.PAYOUT_SETTLE, {})).toThrow(
      JobPayloadValidationError,
    );
  });

  it('throws when payload is not an object', () => {
    expect(() =>
      validateJobPayload(JobType.PAYOUT_PROCESS, 'string-payload'),
    ).toThrow(JobPayloadValidationError);

    expect(() => validateJobPayload(JobType.PAYOUT_PROCESS, null)).toThrow(
      JobPayloadValidationError,
    );

    expect(() => validateJobPayload(JobType.PAYOUT_PROCESS, ['array'])).toThrow(
      JobPayloadValidationError,
    );
  });

  it('does not throw for a job type with no registered rules', () => {
    // QUEST_STATE_RECONCILE has an empty rule set
    expect(() =>
      validateJobPayload(JobType.QUEST_STATE_RECONCILE, {}),
    ).not.toThrow();

    expect(() =>
      validateJobPayload(JobType.QUEST_STATE_RECONCILE, { anything: true }),
    ).not.toThrow();
  });

  it('validates oneOf constraint', () => {
    expect(() =>
      validateJobPayload(JobType.EMAIL_DIGEST, {
        organizationId: 'org-1',
        digestType: 'invalid',
        recipientEmails: ['a@b.com'],
      }),
    ).toThrow(JobPayloadValidationError);

    expect(() =>
      validateJobPayload(JobType.EMAIL_DIGEST, {
        organizationId: 'org-1',
        digestType: 'weekly',
        recipientEmails: ['a@b.com'],
      }),
    ).not.toThrow();
  });

  it('validates nonEmptyArray constraint', () => {
    expect(() =>
      validateJobPayload(JobType.METRICS_COLLECT, {
        metricsToCollect: [],
      }),
    ).toThrow(JobPayloadValidationError);

    expect(() =>
      validateJobPayload(JobType.METRICS_COLLECT, {
        metricsToCollect: ['cpu'],
      }),
    ).not.toThrow();
  });

  it('validates positiveNumber constraint — zero is rejected', () => {
    expect(() =>
      validateJobPayload(JobType.CLEANUP_EXPIRED_SESSIONS, {
        olderThanDays: 0,
      }),
    ).toThrow(JobPayloadValidationError);
  });

  it('validates nonEmptyString — whitespace-only is rejected', () => {
    expect(() =>
      validateJobPayload(JobType.EMAIL_SEND, {
        messageId: '',
        recipientEmail: 'u@e.com',
        templateId: 'tmpl-1',
      }),
    ).toThrow(JobPayloadValidationError);
  });

  it('accumulates multiple violations into a single error', () => {
    try {
      validateJobPayload(JobType.PAYOUT_PROCESS, {});
    } catch (err) {
      expect(err).toBeInstanceOf(JobPayloadValidationError);
      expect(
        (err as JobPayloadValidationError).violations.length,
      ).toBeGreaterThan(1);
    }
  });

  it('allows optional fields to be absent without error', () => {
    // transactionHash is optional on PAYOUT_SETTLE
    expect(() =>
      validateJobPayload(JobType.PAYOUT_SETTLE, { payoutId: 'p-1' }),
    ).not.toThrow();
  });

  it('validates QUEST_DEADLINE_CHECK requires questId and organizationId', () => {
    expect(() =>
      validateJobPayload(JobType.QUEST_DEADLINE_CHECK, { questId: 'q-1' }),
    ).toThrow(JobPayloadValidationError);

    expect(() =>
      validateJobPayload(JobType.QUEST_DEADLINE_CHECK, {
        questId: 'q-1',
        organizationId: 'org-1',
      }),
    ).not.toThrow();
  });
});
