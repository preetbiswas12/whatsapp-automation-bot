import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiService } from './ai.service';
import { AiStoreService, type AiComposeSession } from './ai-store.service';
import { AiLlmService } from './ai-llm.service';
import { PLUGIN_MESSAGE_PORT } from '../../core/plugins/plugin-host-ports';

/**
 * Composer behaviour, with the emphasis on the two things that were wrong before:
 *  1. refining an instruction edits the SAME draft instead of minting a new one, and
 *  2. a hand-edit never round-trips through the LLM.
 *
 * The send path is exercised with the anti-spam delay pinned to 0 so the suite does not idle for
 * 20-40 seconds; the delay arithmetic itself is covered by the assertion that sendText is reached.
 */

const SESSION_ID = '11111111-2222-3333-4444-555555555555';
const TARGET = '919755375666';

const delayZero = { agentSendMinMs: 0, agentSendMaxMs: 0 };

/**
 * Args `AiLlmService.generateDraft` is called with: conversation so far, the user's instruction,
 * and (since the recipient moved into the instruction) the outbound-message persona.
 */
type DraftArgs = [history: unknown, userMessage: string, systemPrompt?: string];

function makeService(opts: { sendText?: jest.Mock } = {}) {
  const sendText = opts.sendText ?? jest.fn().mockResolvedValue({ id: 'wa-1' });

  // The mocks are returned typed rather than only being cast at the constructor call. Tests read
  // `.mock.calls` off these, and an untyped `jest.Mock` cast at every call site reads as `any`
  // (and trips `unbound-method` when the mock is referenced through the service class instead).
  const store = {
    listCompose: jest.fn<AiComposeSession[], []>().mockReturnValue([]),
    getCompose: jest.fn<AiComposeSession | null, [string]>().mockReturnValue(null),
    saveCompose: jest.fn((s: AiComposeSession) => s),
    deleteCompose: jest.fn<boolean, [string]>().mockReturnValue(false),
    addAssistantMessage: jest.fn<void, [string, string]>(),
    listApprovals: jest.fn<unknown[], []>().mockReturnValue([]),
    enqueue: jest.fn((entry: Record<string, unknown>) => ({ id: 'queued-id', ...entry })),
  };

  const generateDraft = jest.fn<Promise<string>, DraftArgs>().mockResolvedValue('draft text');
  const llm = { generateDraft } as unknown as AiLlmService;

  const config = {
    get: jest.fn((key: string) => {
      if (key === 'ai.bot') {
        return {
          replyDelayMs: 0,
          ignoreFromMe: true,
          ignoreGroups: true,
          ignoreNewsletterChats: true,
          replyInGroupsOnlyWhenMentioned: true,
          maxHistoryPerChat: 20,
          cooldownSeconds: 0,
          ...delayZero,
        };
      }
      if (key === 'ai.approval') return { enabled: true, matchThreshold: 0.6, maxPending: 50 };
      if (key === 'ai.enabled') return true;
      if (key === 'sessions') return [{ id: SESSION_ID, status: 'ready' }];
      return undefined;
    }),
  } as unknown as ConfigService;

  const moduleRef = {
    get: jest.fn((token: unknown) => (token === PLUGIN_MESSAGE_PORT ? { sendText } : undefined)),
  };

  const service = new AiService(store as unknown as AiStoreService, llm, config, moduleRef as never);
  return { service, store, generateDraft, sendText, config };
}

describe('AiService compose', () => {
  describe('composeDraft', () => {
    it('creates a session and derives the chatId from the recipient digits', async () => {
      const { service, generateDraft } = makeService();

      const result = await service.composeDraft({
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        intent: 'tell them I will not be in tomorrow',
      });

      expect(result.targetPhone).toBe(TARGET);
      expect(result.chatId).toBe(`${TARGET}@c.us`);
      expect(result.draft).toBe('draft text');
      expect(result.status).toBe('ready');
      // A brand-new session gets one revision: the intent that created it.
      expect(result.revisions).toHaveLength(1);
      expect(result.revisions[0].intent).toBe('tell them I will not be in tomorrow');
      expect(generateDraft).toHaveBeenCalledTimes(1);
    });

    it('strips formatting from a pasted number or a contact jid', async () => {
      const { service } = makeService();

      for (const raw of ['+91 97553 75666', '919755375666@c.us', '(919) 75537-5666']) {
        const result = await service.composeDraft({ sessionId: SESSION_ID, targetPhone: raw, intent: 'hi' });
        expect(result.targetPhone).toBe(TARGET);
        expect(result.chatId).toBe(`${TARGET}@c.us`);
      }
    });

    it('rejects a recipient with no digits', async () => {
      const { service } = makeService();
      await expect(
        service.composeDraft({ sessionId: SESSION_ID, targetPhone: 'abc', intent: 'hi' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // ── The recipient lives in the sentence ──
    // The composer has no recipient field, so for a NEW session this is the only thing that
    // decides who the message goes to.

    it('reads the recipient out of a natural-language instruction', async () => {
      const { service, generateDraft, store } = makeService();

      const result = await service.composeDraft({
        sessionId: SESSION_ID,
        intent: "draft a message to 917439163739 that I won't be available tomorrow",
      });

      expect(result.targetPhone).toBe('917439163739');
      expect(result.chatId).toBe('917439163739@c.us');
      // Extraction is a local regex on purpose: no second LLM round-trip just to find the number.
      expect(generateDraft).toHaveBeenCalledTimes(1);
      expect(store.saveCompose).toHaveBeenCalledTimes(1);

      // The model is told who it is writing for, and told in the same breath to keep the number
      // out of the body — WhatsApp already knows the destination.
      const [, userMessage, systemPrompt] = generateDraft.mock.calls[0];
      expect(userMessage).toContain('917439163739');
      expect(userMessage).toContain("won't be available tomorrow");
      expect(systemPrompt).toContain('Never include a phone number');
    });

    it('matches a number however it is punctuated', async () => {
      const { service } = makeService();

      const cases: Array<[string, string]> = [
        ['send to +91 97553 75666 the update', TARGET],
        ['send to +91-97553-75666 the update', TARGET],
        ['send to (919) 75537-5666 the update', TARGET],
        ['send to 919755375666 now', TARGET],
      ];
      for (const [intent, expected] of cases) {
        const result = await service.composeDraft({ sessionId: SESSION_ID, intent });
        expect(result.targetPhone).toBe(expected);
      }
    });

    it('refuses an instruction naming no number, before any LLM call or save', async () => {
      const { service, generateDraft, store } = makeService();

      // `unknown` rather than the service's union return, so the assertions below are the only
      // thing that decides what kind of value came back.
      const refusal: unknown = await service
        .composeDraft({ sessionId: SESSION_ID, intent: 'tell them I will not be in tomorrow' })
        .catch((e: unknown) => e);

      expect(refusal).toBeInstanceOf(BadRequestException);
      // A machine code, not just prose, so the UI can put the error under the box being fixed
      // instead of in a toast that has vanished by the time they look.
      expect((refusal as BadRequestException).getResponse()).toMatchObject({
        code: 'RECIPIENT_NOT_FOUND',
      });
      expect(generateDraft).not.toHaveBeenCalled();
      expect(store.saveCompose).not.toHaveBeenCalled();
    });

    it('keeps the session recipient when a refinement mentions some other number', async () => {
      const { service, store } = makeService();
      const first: AiComposeSession = {
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        chatId: `${TARGET}@c.us`,
        intent: 'say hi',
        revisions: [{ intent: 'say hi', at: '2026-01-01T00:00:00.000Z' }],
        draft: 'first draft',
        status: 'ready',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      store.getCompose.mockReturnValue(first);

      // The composer no longer sends a recipient at all on a refine, and an incidental number in
      // the instruction ("…and mention order 919876543210") must not re-point the message.
      const result = await service.composeDraft({
        id: first.id,
        sessionId: SESSION_ID,
        intent: 'make it shorter and mention order 919876543210',
      });

      expect(result.targetPhone).toBe(TARGET);
      expect(result.id).toBe(first.id);
      expect(result.revisions).toHaveLength(2);
    });

    it.each([
      ['whitespace-only intent', { sessionId: SESSION_ID, targetPhone: TARGET, intent: '   ' }],
      ['empty intent', { sessionId: SESSION_ID, targetPhone: TARGET, intent: '' }],
      ['blank session', { sessionId: '  ', targetPhone: TARGET, intent: 'hi' }],
    ])('rejects %s before spending an LLM call', async (_label, params) => {
      const { service, generateDraft } = makeService();
      await expect(service.composeDraft(params)).rejects.toBeInstanceOf(BadRequestException);
      expect(generateDraft).not.toHaveBeenCalled();
    });

    it('trims the intent before recording it as a revision', async () => {
      const { service } = makeService();
      const result = await service.composeDraft({
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        intent: '  say hi  ',
      });
      expect(result.revisions[0].intent).toBe('say hi');
      expect(result.intent).toBe('say hi');
    });

    it('refines the EXISTING draft in place, keeping the same id and revision history', async () => {
      const { service, store, generateDraft } = makeService();
      const first: AiComposeSession = {
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        chatId: `${TARGET}@c.us`,
        intent: 'tell them I will not be in tomorrow',
        revisions: [{ intent: 'tell them I will not be in tomorrow', at: '2026-01-01T00:00:00.000Z' }],
        draft: 'first draft',
        status: 'ready',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      store.getCompose.mockReturnValue(first);

      generateDraft.mockResolvedValue('shorter draft');
      const result = await service.composeDraft({
        id: first.id,
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        intent: 'make it shorter',
      });

      // Same conversation, not a new one.
      expect(result.id).toBe(first.id);
      expect(result.createdAt).toBe(first.createdAt);
      expect(result.draft).toBe('shorter draft');
      expect(result.revisions).toHaveLength(2);
      expect(result.revisions[1].intent).toBe('make it shorter');

      // The refine call is told what the current message is, and is anchored on it as the
      // trailing assistant turn — that is what makes "make it shorter" mean anything.
      const [history, instruction] = generateDraft.mock.calls[0];
      expect(history).toEqual([
        { role: 'user', content: 'tell them I will not be in tomorrow' },
        { role: 'assistant', content: 'first draft' },
      ]);
      expect(instruction).toContain('first draft');
      expect(instruction).toContain('make it shorter');
    });

    it('starts a fresh conversation when the recipient changes', async () => {
      const { service, store, generateDraft } = makeService();
      const first: AiComposeSession = {
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        chatId: `${TARGET}@c.us`,
        intent: 'say hi',
        revisions: [{ intent: 'say hi', at: '2026-01-01T00:00:00.000Z' }],
        draft: 'draft for the old recipient',
        status: 'ready',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      store.getCompose.mockReturnValue(first);

      await service.composeDraft({
        id: first.id,
        sessionId: SESSION_ID,
        targetPhone: '919876543210',
        intent: 'say hi',
      });

      const saved = store.saveCompose.mock.calls.at(-1)![0];
      expect(saved.targetPhone).toBe('919876543210');
      // Revisions of the previous recipient must not leak into this one.
      expect(saved.revisions).toHaveLength(1);
      expect(generateDraft.mock.calls[0][0]).toEqual([]);
    });

    it('404s on an unknown compose id', async () => {
      const { service } = makeService();
      await expect(
        service.composeDraft({ id: 'nope', sessionId: SESSION_ID, targetPhone: TARGET, intent: 'hi' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('editCompose', () => {
    it('overwrites the draft without calling the LLM', () => {
      const { service, store, generateDraft } = makeService();
      store.getCompose.mockReturnValue({
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        chatId: `${TARGET}@c.us`,
        intent: 'say hi',
        revisions: [],
        draft: 'llm draft',
        status: 'ready',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      // Synchronous: a hand-edit is a straight store write, which is the whole point of it.
      const result = service.editCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'my own words');

      expect(result.draft).toBe('my own words');
      expect(result.status).toBe('ready');
      expect(generateDraft).not.toHaveBeenCalled();
    });

    it.each(['sent', 'sending'] as const)('refuses to edit a session that is already %s', status => {
      const { service, store } = makeService();
      store.getCompose.mockReturnValue({
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        sessionId: SESSION_ID,
        targetPhone: TARGET,
        chatId: `${TARGET}@c.us`,
        intent: 'say hi',
        revisions: [],
        draft: 'd',
        status,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      // editCompose is synchronous (a pure store write), so it throws rather than rejecting.
      expect(() => service.editCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'x')).toThrow(ConflictException);
    });
  });

  describe('sendCompose', () => {
    const ready = (over: Partial<AiComposeSession> = {}): AiComposeSession => ({
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      sessionId: SESSION_ID,
      targetPhone: TARGET,
      chatId: `${TARGET}@c.us`,
      intent: 'say hi',
      revisions: [],
      draft: 'the message',
      status: 'ready',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...over,
    });

    it('sends the hand-edited text and marks the session sent', async () => {
      const { service, store, sendText } = makeService();
      store.getCompose.mockReturnValue(ready({ draft: 'edited by hand' }));

      const result = await service.sendCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

      expect(sendText).toHaveBeenCalledWith(SESSION_ID, { chatId: `${TARGET}@c.us`, text: 'edited by hand' });
      expect(result.status).toBe('sent');
      expect(result.sentAt).toBeDefined();
      expect(result.sendError).toBeNull();
      // The turn is recorded so the assistant has context if this chat comes back inbound.
      expect(store.addAssistantMessage).toHaveBeenCalled();
    });

    it('marks the session sending before the wait, so a refresh mid-delay shows the real state', async () => {
      const { service, store } = makeService();
      store.getCompose.mockReturnValue(ready());

      await service.sendCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

      const statuses = store.saveCompose.mock.calls.map(([saved]) => saved.status);
      expect(statuses).toContain('sending');
      expect(statuses.at(-1)).toBe('sent');
    });

    it('records a failed send instead of throwing, keeping the draft for a retry', async () => {
      const sendText = jest.fn().mockRejectedValue(new Error('session not connected'));
      const { service, store } = makeService({ sendText });
      store.getCompose.mockReturnValue(ready());

      const result = await service.sendCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

      expect(result.status).toBe('failed');
      expect(result.sendError).toBe('session not connected');
      // The text survives the failure so the operator can fix the session and hit send again.
      expect(result.draft).toBe('the message');
    });

    it('refuses a double send and an empty draft', async () => {
      const { service, store } = makeService();
      store.getCompose.mockReturnValue(ready({ status: 'sending' }));
      await expect(service.sendCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).rejects.toBeInstanceOf(
        ConflictException,
      );

      store.getCompose.mockReturnValue(ready({ status: 'sent' }));
      await expect(service.sendCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).rejects.toBeInstanceOf(
        ConflictException,
      );

      store.getCompose.mockReturnValue(ready({ draft: '   ' }));
      await expect(service.sendCompose('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('sendAgentMessage', () => {
    it('resolves a real session id instead of the hardcoded "main"', async () => {
      const { service, store, generateDraft } = makeService();

      await service.sendAgentMessage('invite them', TARGET);

      // Enqueued against the connected session, never the literal string 'main'.
      const entry = store.enqueue.mock.calls[0][0];
      expect(entry.sessionId).toBe(SESSION_ID);
      expect(entry.sessionId).not.toBe('main');
      // The recipient is normalized the same way compose does it.
      expect(entry.chatId).toBe(`${TARGET}@c.us`);
      expect(entry.targetPhone).toBe(TARGET);
      expect(generateDraft).toHaveBeenCalled();
    });
  });
});
