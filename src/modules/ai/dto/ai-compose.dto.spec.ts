import { ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { ComposeDraftDto, ComposeEditDto } from './ai-compose.dto';
import { GLOBAL_VALIDATION_OPTIONS } from '../../../config/app-validation';

/**
 * Regression locks on the compose request DTOs.
 *
 * These classes were originally written as Swagger-only classes with no class-validator decorators.
 * The global ValidationPipe runs `whitelist: true, forbidNonWhitelisted: true`, and a class with no
 * validation metadata has EVERY property stripped — so `POST /ai/compose` answered
 * 400 "property sessionId should not exist" for a perfectly valid body. Unit tests on AiService
 * never caught it because they bypass HTTP entirely; only a live request surfaced the bug.
 *
 * So these assert the exact pipe behaviour, not just that decorators exist.
 */

// Must match src/config/app-validation.ts, or these specs would exercise a different pipe than
// production runs and would pass while the endpoint stayed broken.
const PIPE_TRANSFORM_OPTS = { enableImplicitConversion: true };

function errorsFor<T extends object>(cls: new () => T, obj: object): Promise<ValidationError[]> {
  return validate(plainToInstance(cls, obj, PIPE_TRANSFORM_OPTS));
}

/** What the handler actually receives: the instance after whitelist/reject processing. */
async function accepted<T extends object>(cls: new () => T, obj: object): Promise<T | null> {
  const instance = plainToInstance(cls, obj, PIPE_TRANSFORM_OPTS);
  const errs = await validate(instance, { ...GLOBAL_VALIDATION_OPTIONS });
  return errs.length === 0 ? instance : null;
}

describe('compose request DTOs', () => {
  describe('ComposeDraftDto', () => {
    // What the composer actually sends. There is deliberately no recipient field: the phone number
    // is written into the sentence and AiService.recipientFromInstruction reads it back out, so
    // treating `targetPhone` as required would 400 every request the UI can send.
    const valid = {
      sessionId: '1b32e5c1-e8c1-4b06-b363-3590ccc79dea',
      intent: 'draft a message to 917439163739 that I will not be in tomorrow',
    };

    it("accepts the composer's body, which carries no recipient field", async () => {
      // The regression: with no validators, whitelist stripped all four fields.
      const result = await accepted(ComposeDraftDto, { ...valid, targetName: 'Aryan' });
      expect(result).not.toBeNull();
      expect(result).toMatchObject({ ...valid, targetName: 'Aryan' });
      expect(result?.targetPhone).toBeUndefined();
    });

    it('still accepts an explicit recipient override', async () => {
      // Kept for API callers pinning a recipient, and for the contact-picker path if it returns.
      const result = await accepted(ComposeDraftDto, { ...valid, targetPhone: '+91 97553 75666' });
      expect(result?.targetPhone).toBe('+91 97553 75666');
    });

    it('accepts a refine call carrying an id', async () => {
      const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const result = await accepted(ComposeDraftDto, { ...valid, id });
      expect(result?.id).toBe(id);
    });

    it.each(['sessionId', 'intent'] as const)('rejects a body missing %s', async prop => {
      const body: Record<string, unknown> = { ...valid };
      delete body[prop];
      const errs = await errorsFor(ComposeDraftDto, body);
      expect(errs.some(e => e.property === prop)).toBe(true);
    });

    it('rejects an empty intent', async () => {
      const errs = await errorsFor(ComposeDraftDto, { ...valid, intent: '' });
      expect(errs.some(e => e.property === 'intent')).toBe(true);
    });

    it('passes a whitespace-only intent through to the service, which trims and rejects it', async () => {
      // @IsNotEmpty() only rejects ''. Rejecting '   ' needs a trim, which happens in
      // AiService.composeDraft — see its own spec. Asserted here so the split is deliberate
      // rather than an accident: the DTO stays a shape/presence contract.
      const errs = await errorsFor(ComposeDraftDto, { ...valid, intent: '   ' });
      expect(errs).toHaveLength(0);
    });

    it('rejects a non-uuid refine id rather than trusting it', async () => {
      const errs = await errorsFor(ComposeDraftDto, { ...valid, id: 'not-a-uuid' });
      expect(errs.some(e => e.property === 'id')).toBe(true);
    });

    it('caps intent length so one request cannot carry an unbounded prompt', async () => {
      const errs = await errorsFor(ComposeDraftDto, { ...valid, intent: 'a'.repeat(4001) });
      expect(errs.some(e => e.property === 'intent')).toBe(true);
    });
  });

  describe('ComposeEditDto', () => {
    it('accepts the hand-edited text the composer sends', async () => {
      const result = await accepted(ComposeEditDto, { draft: 'my own words' });
      expect(result?.draft).toBe('my own words');
    });

    it('rejects an empty draft', async () => {
      const errs = await errorsFor(ComposeEditDto, { draft: '' });
      expect(errs.some(e => e.property === 'draft')).toBe(true);
    });

    it('rejects an unknown property instead of silently dropping it', async () => {
      const pipe = new ValidationPipe(GLOBAL_VALIDATION_OPTIONS);
      await expect(
        pipe.transform({ draft: 'x', surprise: 1 }, { type: 'body', metatype: ComposeEditDto }),
      ).rejects.toThrow();
    });
  });
});
