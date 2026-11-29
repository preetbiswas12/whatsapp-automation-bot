import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../common/services/logger.service';
import { PLUGIN_MESSAGE_PORT, type PluginMessagePort } from '../../core/plugins/plugin-host-ports';
import { findBestMatch } from './ai-matcher';
import { AiLlmService } from './ai-llm.service';
import { AiApprovalItem, AiComposeSession, AiStoreService } from './ai-store.service';

/**
 * AI assistant orchestration — the former standalone ai-bot's processor + actions, running inside
 * OpenWA. `SessionModule` imports the module and `MessageProjector.dispatchInboundMessage` fires
 * {@link evaluateInbound} next to AutomationRulesService.evaluateInbound, so every inbound message
 * rides the same at-most-once dispatch (the projector's DB insert oracle dedupes engine re-fires).
 *
 * Human-in-the-loop by default: when `ai.approval.enabled` is true (the shipped default), NO reply
 * is ever sent without an operator clicking Approve on the dashboard / a store note — neither a
 * pattern match nor a fresh LLM draft bypasses the queue. With approval disabled the old fully
 * automatic behaviour is restored (pattern match → send, no match → send + learn).
 */

interface AiBotSettings {
  replyDelayMs: number;
  ignoreFromMe: boolean;
  ignoreGroups: boolean;
  ignoreNewsletterChats: boolean;
  replyInGroupsOnlyWhenMentioned: boolean;
  maxHistoryPerChat: number;
  cooldownSeconds: number;
  /** Min delay before sending an agent-approved message (ms). Avoids WhatsApp spam flags. */
  agentSendMinMs: number;
  /** Max delay before sending an agent-approved message (ms). Randomized between min and max. */
  agentSendMaxMs: number;
}

interface AiApprovalSettings {
  enabled: boolean;
  matchThreshold: number;
  maxPending: number;
}

// Freshness gate, identical to AutomationRulesService: a message older than this (epoch seconds)
// arrived as backfill/re-fetch after a reconnect, not live traffic, and replying would confuse the
// chat. A missing timestamp counts as fresh — losing one legitimate reply is worse than answering
// an old message once.
const MAX_MESSAGE_AGE_SECONDS = 300;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A subscriber number as it reads inside a natural-language instruction. The composer has no
 * recipient field at all, so `draft a message to 917439163739 that I won't be available tomorrow`
 * is the only place the number appears.
 *
 * `+`, spaces, dashes and parentheses are permitted between digits so `+91 97553 75666` matches as
 * one number rather than three fragments. 9–15 digits once stripped is the window that keeps the
 * obvious false positives out — an 8-digit date such as `2026-10-08` falls below it — while still
 * covering every realistic national and international subscriber number.
 */
const INSTRUCTION_PHONE = /(?<![\d])\+?\d(?:[\s().-]*\d){8,14}(?!\d)/;

/**
 * Persona for {@link AiService.composeDraft}.
 *
 * Compose writes an OUTBOUND message to a named person, not a reply to whoever just wrote in, so
 * the configured assistant persona produces the wrong shape — it opens with apologies and asks how
 * it can help, addressed to someone the operator is messaging cold. The recipient arrives in the
 * user turn as routing information and must stay out of the body: WhatsApp already knows who the
 * message goes to, and text that quotes its own recipient's number reads like a bulk send.
 */
const COMPOSE_SYSTEM_PROMPT = [
  'You write short, natural WhatsApp messages on behalf of an operator.',
  'Return only the message body — no preamble, no subject line, no quotation marks around it.',
  'Never include a phone number in the message text.',
  'Match the requested tone and keep it to a few sentences unless asked for more.',
].join('\n');

/** Ported from ai-bot guards.js: per-chat cooldown so the bot never spams a conversation. */
class Cooldown {
  private readonly seconds: number;
  private readonly times = new Map<string, number>();

  constructor(seconds: number) {
    this.seconds = seconds;
  }

  isActive(key: string): boolean {
    if (!key) return false;
    const last = this.times.get(key);
    if (!last) return false;
    return (Date.now() - last) / 1000 < this.seconds;
  }

  set(key: string): void {
    if (!key) return;
    this.times.set(key, Date.now());
    if (this.times.size > 500) {
      const now = Date.now();
      for (const [k, ts] of this.times) {
        if ((now - ts) / 1000 >= this.seconds) this.times.delete(k);
      }
    }
  }
}

export interface AiModuleStatus {
  enabled: boolean;
  approvalEnabled: boolean;
  matchThreshold: number;
  llmReachable: boolean;
  llmModel: string;
  pendingApprovals: number;
  patternCount: number;
}

@Injectable()
export class AiService {
  private readonly logger = createLogger('AiService');
  private readonly cooldown: Cooldown;
  private messagePort?: PluginMessagePort;

  constructor(
    private readonly store: AiStoreService,
    private readonly llm: AiLlmService,
    private readonly configService: ConfigService,
    // Optional so the service can be constructed standalone in specs. Resolved lazily like
    // AutomationRulesService — a constructor value-import of MessageService would close the
    // module cycle (projector -> automation/ai -> message -> session).
    @Optional()
    private readonly moduleRef?: ModuleRef,
  ) {
    this.cooldown = new Cooldown(this.botSettings().cooldownSeconds);
  }

  private botSettings(): AiBotSettings {
    return this.configService.get<AiBotSettings>('ai.bot')!;
  }

  /** Master switch, defined at `ai.enabled` (not `ai.bot.*`). */
  private enabled(): boolean {
    return this.configService.get<boolean>('ai.enabled') ?? true;
  }

  private approvalSettings(): AiApprovalSettings {
    return this.configService.get<AiApprovalSettings>('ai.approval')!;
  }

  // ─── Inbound pipeline (called by MessageProjector) ─────────────────────────

  /**
   * Evaluate one inbound message. Fire-and-forget from the projector — nothing here may throw to
   * the caller, so every LLM/store error is caught and logged. The signature mirrors
   * AutomationRulesService.evaluateInbound.
   */
  async evaluateInbound(sessionId: string, message: Record<string, unknown>): Promise<void> {
    try {
      await this.evaluateInboundInner(sessionId, message);
    } catch (error) {
      this.logger.warn('AI evaluateInbound failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async evaluateInboundInner(sessionId: string, message: Record<string, unknown>): Promise<void> {
    const bot = this.botSettings();
    if (!this.enabled()) return;
    if (message.fromMe === true && bot.ignoreFromMe) return;

    const chatId = typeof message.chatId === 'string' ? message.chatId : null;
    if (!chatId) return;
    const text = typeof message.body === 'string' && message.body ? message.body : null;
    if (!text) return;

    // Freshness gate (see MAX_MESSAGE_AGE_SECONDS).
    const timestamp = typeof message.timestamp === 'number' ? message.timestamp : null;
    if (timestamp !== null && Date.now() / 1000 - timestamp > MAX_MESSAGE_AGE_SECONDS) return;

    const isGroup = message.isGroup === true || chatId.endsWith('@g.us');
    if (bot.ignoreGroups && isGroup) return;
    if (bot.ignoreNewsletterChats && (chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast'))) {
      this.logger.debug('AI ignoring channel/newsletter message', { sessionId, chatId });
      return;
    }
    if (bot.replyInGroupsOnlyWhenMentioned && isGroup && !this.isMentionedInGroup(message, text)) {
      this.logger.debug('AI not mentioned in group, skipping', { sessionId, chatId });
      return;
    }

    const cooldownKey = `${sessionId}:${chatId}`;
    if (this.cooldown.isActive(cooldownKey)) return;

    const sender = this.resolveSender(message);
    this.logger.log('AI new message', { sessionId, chatId, sender, text: text.slice(0, 80), isGroup });
    await sleep(bot.replyDelayMs);

    const approval = this.approvalSettings();

    // STEP 1 — a learned pattern matches?
    const match = findBestMatch(this.store.listPatterns(), text, approval.matchThreshold);
    if (match) {
      if (approval.enabled) {
        // Human-in-the-loop: even a confident pattern match waits for an Approve click.
        this.store.enqueue(
          {
            sessionId,
            sender,
            chatId,
            originalMessage: text,
            draftReply: match.pattern.reply,
            summary: match.pattern.summary,
            chatSummary: '',
            kind: 'pattern',
            patternId: match.pattern.id,
            confidence: match.confidence,
          },
          approval.maxPending,
        );
      } else {
        await this.sendReplyAndRecord(sessionId, chatId, text, match.pattern.reply, {
          patternMatch: { patternId: match.pattern.id, confidence: match.confidence },
        });
      }
      return;
    }

    // STEP 2 — no pattern match: generate a fresh draft.
    this.logger.log('AI no pattern match, generating draft', { sessionId, chatId });

    const history = this.store.loadHistory(sessionId, chatId).map(t => ({ role: t.role, content: t.content }));

    // Draft + both summaries can run concurrently; the FIFO queue serializes the HTTP calls but the
    // three (successful) calls preserve ordering free-tier friendly.
    const [draft, messageSummary, chatSummary] = await Promise.all([
      this.llm.generateDraft(history, text),
      this.llm.generateMessageSummary(text),
      this.llm.generateChatSummary(history),
    ]);

    // Record the incoming message immediately so context keeps building while the draft is reviewed.
    this.store.addUserMessage(sessionId, chatId, text, bot.maxHistoryPerChat);

    if (approval.enabled) {
      const item = this.store.enqueue(
        {
          sessionId,
          sender,
          chatId,
          originalMessage: text,
          draftReply: draft,
          summary: messageSummary,
          chatSummary,
          kind: 'draft',
        },
        approval.maxPending,
      );
      this.logger.log('AI awaiting approval', { sessionId, id: item.id, sender, draft: draft.slice(0, 100) });
    } else {
      await this.sendReplyAndRecord(sessionId, chatId, text, draft, { summary: messageSummary });
    }
  }

  // ─── Human actions (approvals) ─────────────────────────────────────────────

  /** Send the approved draft (or an operator-edited customReply), save the turn, and learn/refresh the pattern. */
  async approve(id: string): Promise<AiApprovalItem> {
    const item = this.store.getApproval(id);
    if (!item) throw new NotFoundException('Approval not found');
    if (item.status !== 'pending') throw new ConflictException(`Already ${item.status}`);

    // Mark approved instantly — the operator's action registers right away. Agent messages then
    // send on a random 20-40s delay in the background to avoid WhatsApp spam flags.
    this.store.setApprovalStatus(id, 'approved');
    const replyToSend = item.customReply ?? item.draftReply;

    if (item.kind === 'agent') {
      const bot = this.botSettings();
      const delayMs = bot.agentSendMinMs + Math.floor(Math.random() * (bot.agentSendMaxMs - bot.agentSendMinMs));
      this.store.setSendAt(id, new Date(Date.now() + delayMs).toISOString());
      this.logger.log('Agent approval marked approved; will send in background', { id, delayMs });
      // Fire-and-forget: errors are caught inside sendApprovedAgent and logged there.
      void this.sendApprovedAgent(item, replyToSend, delayMs);
    } else {
      try {
        await this.send(item.sessionId, item.chatId, replyToSend);
        const bot = this.botSettings();
        this.store.addAssistantMessage(item.sessionId, item.chatId, replyToSend, bot.maxHistoryPerChat);
        if (item.kind === 'pattern' && item.patternId) {
          this.store.incrementPatternUsage(item.patternId);
        } else {
          // Agent messages never reach this branch — they send via sendApprovedAgent.
          this.store.learnPattern(item.originalMessage, replyToSend, item.summary);
        }
        this.cooldown.set(`${item.sessionId}:${item.chatId}`);
        this.logger.log('AI reply sent & pattern learned', { id, chatId: item.chatId });
      } catch (err) {
        this.logger.warn('AI approval send failed', { id, error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    }
    return this.store.getApproval(id)!;
  }

  /** Wait the agent delay, then send the message, record the turn and set the cooldown. */
  private async sendApprovedAgent(item: AiApprovalItem, replyToSend: string, delayMs: number): Promise<void> {
    try {
      await sleep(delayMs);
      await this.send(item.sessionId, item.chatId, replyToSend);
      const bot = this.botSettings();
      this.store.addAssistantMessage(item.sessionId, item.chatId, replyToSend, bot.maxHistoryPerChat);
      this.cooldown.set(`${item.sessionId}:${item.chatId}`);
      this.store.setSendError(item.id, null);
      this.logger.log('Agent message sent after delay', { id: item.id, chatId: item.chatId, delayMs });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.setSendError(item.id, message);
      this.logger.warn('Agent delayed send failed', { id: item.id, error: message });
    }
  }

  /** Discard the draft without sending or learning. */
  async reject(id: string): Promise<AiApprovalItem> {
    const item = this.store.getApproval(id);
    if (!item) throw new NotFoundException('Approval not found');
    if (item.status !== 'pending') throw new ConflictException(`Already ${item.status}`);
    this.store.setApprovalStatus(id, 'rejected');
    this.logger.log('AI draft rejected', { id });
    return this.store.getApproval(id)!;
  }

  /** Save an operator-edited reply on a pending approval. */
  async editApproval(id: string, customReply: string): Promise<AiApprovalItem> {
    const item = this.store.getApproval(id);
    if (!item) throw new NotFoundException('Approval not found');
    if (item.status !== 'pending') throw new ConflictException(`Already ${item.status}`);
    this.store.setCustomReply(id, customReply);
    this.logger.log('AI draft edited', { id, customReply });
    return this.store.getApproval(id)!;
  }

  // ─── Compose: draft → refine → hand-edit → send ─────────────────────────────
  //
  // The composer is the ChatGPT-style counterpart to the inbound approval queue. Where an approval
  // reacts to somebody who already messaged you, a compose session starts from a plain-language
  // instruction ("draft a message to 917439163739 that I won't be in tomorrow") that carries its own
  // recipient, and produces the message text. Every follow-up instruction revises the SAME draft in
  // place — that is the whole point, and the reason this does not reuse `sendAgentMessage` (which
  // mints a brand-new approval, and a brand-new LLM call, per submit). Hand-edits also write straight
  // through to `draft`, so "edit" never re-enters the LLM.

  /**
   * Create a compose session, or refine an existing one.
   *
   * When `id` is omitted a new session is opened: the recipient is read out of `intent` unless
   * `targetPhone` pins one explicitly. When `id` is supplied the existing draft, its revision
   * history and its recipient are reused, and only the message is revised — so "make it shorter" or
   * "add that it's an emergency" continues the conversation instead of restarting it.
   */
  async composeDraft(params: {
    id?: string;
    sessionId: string;
    targetPhone?: string;
    targetName?: string;
    intent: string;
  }): Promise<AiComposeSession> {
    // Trimmed here rather than in the controller so both entry points (REST and any future caller)
    // are held to the same rule. A whitespace-only instruction is a user error worth reporting
    // before spending an LLM call on it.
    const intent = params.intent?.trim();
    if (!intent) throw new BadRequestException('intent must not be empty');

    const sessionId = params.sessionId.trim();
    if (!sessionId) throw new BadRequestException('sessionId must not be empty');

    const existing = params.id ? this.store.getCompose(params.id) : null;
    if (params.id && !existing) throw new NotFoundException('Compose session not found');

    // Who this goes to, in order of authority:
    //  1. an explicit `targetPhone` — an API caller pinning a recipient;
    //  2. the session being refined — its recipient is settled, so an incidental number in a
    //     refinement instruction ("…and mention order 12345678901") can never re-point the message;
    //  3. the instruction itself — the composer's path, where the operator writes the number into
    //     the sentence and never touches a recipient field.
    const explicit = params.targetPhone?.trim();
    let targetPhone: string;
    if (explicit) targetPhone = this.normalizePhone(explicit);
    else if (existing) targetPhone = existing.targetPhone;
    else targetPhone = this.recipientFromInstruction(intent);
    const chatId = `${targetPhone}@c.us`;

    // Refusals to send on someone else's session are handled by the engine; a session that is not
    // connected yet simply fails at send time with a clear error, which the UI surfaces as-is.
    const now = new Date().toISOString();

    // A refine that changes the recipient starts a new conversation: carrying revisions of a
    // different recipient's message into this one would confuse the model.
    const targetChanged = !!existing && existing.targetPhone !== targetPhone;
    const base: AiComposeSession | null = targetChanged ? null : existing;
    // Kept across a refine (it used to be dropped whenever the caller omitted the field), but
    // cleared with the conversation when the recipient changes, since the name went with them.
    const targetName = params.targetName?.trim() || base?.targetName;
    const revisions = [...(base?.revisions ?? []), { intent, at: now }];

    // Both turns name the recipient as routing information so the model never has to guess who it
    // is writing for, and is told in the same breath to keep the number out of the body.
    const routing = `Recipient: ${targetPhone} (routing only — never print this number in the message)`;
    const draft = base?.draft
      ? await this.llm.generateDraft(
          this.composeHistory(base),
          [routing, '', 'Current message:', '"""', base.draft, '"""', '', `New instruction: ${intent}`].join('\n'),
          COMPOSE_SYSTEM_PROMPT,
        )
      : await this.llm.generateDraft(
          [],
          [routing, '', `Write the message this instruction asks for: ${intent}`].join('\n'),
          COMPOSE_SYSTEM_PROMPT,
        );

    const composed: AiComposeSession = {
      id: base?.id ?? randomUUID(),
      sessionId,
      targetPhone,
      ...(targetName ? { targetName } : {}),
      chatId,
      intent,
      revisions,
      draft: draft.trim(),
      status: 'ready',
      createdAt: base?.createdAt ?? now,
      updatedAt: now,
    };
    const saved = this.store.saveCompose(composed);
    this.logger.log('AI compose draft ready', {
      id: saved.id,
      targetPhone,
      revisions: revisions.length,
      refined: Boolean(base),
    });
    return saved;
  }

  /**
   * Read the recipient out of a natural-language instruction — with no recipient field anywhere in
   * the composer, this is the single step that decides who the message is sent to.
   *
   * Deliberately deterministic rather than an LLM guess. Asked "who is this to?", a model will
   * happily answer with a date, an order id, or a plausible number it invented, and every one of
   * those sends the message to a stranger — a cost the few seconds an extra call would save does
   * not justify. When nothing looks like a number we fail loudly instead and the operator writes
   * the number into the sentence.
   */
  private recipientFromInstruction(intent: string): string {
    const match = intent.match(INSTRUCTION_PHONE);
    if (!match) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message:
          'No phone number found in the instruction. Write the recipient into the message, e.g. ' +
          '"draft a message to 917439163739 that I will not be available tomorrow".',
        code: 'RECIPIENT_NOT_FOUND',
      });
    }
    return this.normalizePhone(match[0]);
  }

  /**
   * Conversation history for a refine call: every prior intent as a `user` turn, the current draft
   * as the trailing `assistant` turn. Keeps the model anchored on what it already produced.
   *
   * Called with the session as it stood BEFORE the new instruction was appended, so ALL of its
   * revisions belong here — the incoming instruction is passed separately as the final user message.
   */
  private composeHistory(session: AiComposeSession): Array<{ role: 'user' | 'assistant'; content: string }> {
    const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const r of session.revisions) turns.push({ role: 'user', content: r.intent });
    if (session.draft) turns.push({ role: 'assistant', content: session.draft });
    return turns;
  }

  /** Overwrite the draft with the operator's hand-edited text. No LLM call. */
  editCompose(id: string, draft: string): AiComposeSession {
    const existing = this.store.getCompose(id);
    if (!existing) throw new NotFoundException('Compose session not found');
    if (existing.status === 'sending' || existing.status === 'sent') {
      throw new ConflictException(`Cannot edit a compose session that is already ${existing.status}`);
    }
    const updated: AiComposeSession = {
      ...existing,
      draft,
      status: 'ready',
      updatedAt: new Date().toISOString(),
    };
    return this.store.saveCompose(updated);
  }

  /**
   * Send the composed message to its recipient.
   *
   * Honors the same randomized 20–40s anti-spam delay the agent path uses, so a hand-composed
   * message is indistinguishable from any other outbound send. The delay is awaited here (the
   * caller is an HTTP request) — `sending` is persisted first so a page refresh mid-wait still shows
   * the real state.
   */
  async sendCompose(id: string): Promise<AiComposeSession> {
    const existing = this.store.getCompose(id);
    if (!existing) throw new NotFoundException('Compose session not found');
    if (existing.status === 'sending') throw new ConflictException('Already sending');
    if (existing.status === 'sent') throw new ConflictException('Already sent');
    if (!existing.draft.trim()) throw new BadRequestException('Draft is empty');

    const bot = this.botSettings();
    const delayMs = bot.agentSendMinMs + Math.floor(Math.random() * (bot.agentSendMaxMs - bot.agentSendMinMs));
    this.store.saveCompose({ ...existing, status: 'sending', sendError: null, updatedAt: new Date().toISOString() });

    try {
      await sleep(delayMs);
      await this.send(existing.sessionId, existing.chatId, existing.draft);
      this.store.addAssistantMessage(existing.sessionId, existing.chatId, existing.draft, bot.maxHistoryPerChat);
      const sent = this.store.saveCompose({
        ...existing,
        status: 'sent',
        sentAt: new Date().toISOString(),
        sendError: null,
        updatedAt: new Date().toISOString(),
      });
      this.logger.log('AI compose sent', { id, chatId: existing.chatId, delayMs });
      return sent;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.store.saveCompose({
        ...existing,
        status: 'failed',
        sendError: message,
        updatedAt: new Date().toISOString(),
      });
      this.logger.warn('AI compose send failed', { id, error: message });
      return failed;
    }
  }

  listComposeSessions(): AiComposeSession[] {
    return this.store.listCompose();
  }

  getComposeSession(id: string): AiComposeSession {
    const found = this.store.getCompose(id);
    if (!found) throw new NotFoundException('Compose session not found');
    return found;
  }

  deleteComposeSession(id: string): boolean {
    return this.store.deleteCompose(id);
  }

  /**
   * Normalize a recipient to bare digits.
   *
   * The dashboard's contact picker hands back jids like `919755375666@c.us`, and humans paste
   * `+91 97553 75666`; both must collapse to the digits the engine addresses. A leading `+` and any
   * non-digit are dropped. Digits are passed through untouched — no country-code guessing, since
   * OpenWA cannot know the operator's default and silently prepending one would send to the wrong
   * person.
   */
  private normalizePhone(raw: string): string {
    const digits = String(raw ?? '').replace(/[^\d]/g, '');
    if (!digits) throw new BadRequestException('targetPhone must contain digits');
    return digits;
  }

  /**
   * AI Agent: generate a draft reply targeting a specific phone number.
   * The prompt describes what to say; the LLM generates a concise message
   * which is queued for operator review (edit + approve).
   *
   * Superseded for new work by {@link composeDraft}, which refines in place instead of queueing a
   * fresh approval per submit. Kept working because the approvals page still links to it.
   */
  async sendAgentMessage(prompt: string, targetPhone: string, sessionId?: string): Promise<AiApprovalItem> {
    const history = this.store
      .listApprovals()
      .filter(a => a.status === 'approved')
      .slice(-10);
    const contextHistory = history.map(a => ({ role: 'assistant' as const, content: a.draftReply }));

    const target = this.normalizePhone(targetPhone);

    // The send needs a real session id. Fall back to the only connected session when the caller
    // does not name one — the old hardcoded 'main' was a session *name*, never a session id, so
    // every agent send failed at the engine with "session not found".
    const resolvedSessionId = sessionId ?? this.resolveDefaultSessionId();
    const systemPrompt = `You are a helpful WhatsApp assistant for OpenWA. Generate a short, friendly message to send to ${target}. The operator will review and approve before sending. Keep it concise (1-3 sentences). Match the tone of the prompt. Do NOT include reasoning or explanations — only the message text.`;

    const draft = await this.llm.generateDraft(contextHistory, prompt, systemPrompt);

    const chatId = `${target}@c.us`;
    const item = this.store.enqueue(
      {
        sessionId: resolvedSessionId,
        sender: 'AI Agent',
        chatId,
        originalMessage: prompt,
        draftReply: draft.trim(),
        summary: `Agent message to ${target}`,
        chatSummary: '',
        kind: 'agent',
        targetPhone: target,
        agentPrompt: prompt,
      },
      this.approvalSettings().maxPending,
    );
    this.logger.log('AI agent draft queued', { id: item.id, targetPhone: target, draft: draft.slice(0, 80) });
    return item;
  }

  /**
   * Best-effort default session for callers that do not name one: the only session that is
   * connected. Returns '' when there is no such session — the send then fails with the engine's own
   * error rather than silently going to the wrong account.
   */
  private resolveDefaultSessionId(): string {
    try {
      const sessions = this.configService.get<Array<{ id: string; status: string }>>('sessions') ?? [];
      const connected = sessions.find(s => s.status === 'ready' || s.status === 'connected');
      return connected?.id ?? '';
    } catch {
      return '';
    }
  }

  // ─── Read surfaces ─────────────────────────────────────────────────────────

  listApprovals(): AiApprovalItem[] {
    return this.store.listApprovals();
  }

  listPendingApprovals(): AiApprovalItem[] {
    return this.store.listPending();
  }

  listResolvedApprovals(): AiApprovalItem[] {
    return this.store.listResolved();
  }

  async listPatterns() {
    return this.store.listPatterns();
  }

  async deletePattern(patternId: string): Promise<boolean> {
    const patterns = this.store.listPatterns();
    const next = patterns.filter(p => p.id !== patternId);
    if (next.length === patterns.length) return false;
    this.store.deletePatterns(next);
    return true;
  }

  /** Status card for the dashboard: gate config + LLM reachability + queue shape. */
  async getStatus(): Promise<AiModuleStatus> {
    const approval = this.approvalSettings();
    const [reachable] = await Promise.all([this.llm.probeReachable()]);
    return {
      enabled: this.enabled(),
      approvalEnabled: approval.enabled,
      matchThreshold: approval.matchThreshold,
      llmReachable: reachable,
      llmModel: this.llm.getModelStatus().model,
      pendingApprovals: this.store.listPending().length,
      patternCount: this.store.listPatterns().length,
    };
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private resolveSender(message: Record<string, unknown>): string {
    const contact = (typeof message.contact === 'object' && message.contact !== null ? message.contact : {}) as {
      pushName?: string;
      name?: string;
    };
    return contact?.pushName || contact?.name || 'Unknown';
  }

  private isMentionedInGroup(message: Record<string, unknown>, text: string): boolean {
    const mentions = Array.isArray(message.mentionedIds) ? (message.mentionedIds as string[]) : [];
    const myNumber = typeof message.to === 'string' ? message.to : '';
    const mentioned = mentions.some(m => m.includes(myNumber));
    if (mentioned) return true;
    // Fallback: any @ mention present at all.
    return Boolean(text.includes('@') && mentions.length > 0);
  }

  private async sendReplyAndRecord(
    sessionId: string,
    chatId: string,
    originalMessage: string,
    reply: string,
    opts: { summary?: string; patternMatch?: { patternId: string; confidence: number } } = {},
  ): Promise<void> {
    try {
      await this.send(sessionId, chatId, reply);
      this.cooldown.set(`${sessionId}:${chatId}`);
      const bot = this.botSettings();
      this.store.addAssistantMessage(sessionId, chatId, reply, bot.maxHistoryPerChat);
      if (opts.patternMatch) {
        this.store.incrementPatternUsage(opts.patternMatch.patternId);
      } else {
        this.store.learnPattern(originalMessage, reply, opts.summary ?? '');
      }
      this.logger.log('AI auto-reply sent', { sessionId, chatId, patternMatch: Boolean(opts.patternMatch) });
    } catch (err) {
      this.logger.warn('AI auto-reply failed', {
        sessionId,
        chatId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async send(sessionId: string, chatId: string, text: string): Promise<void> {
    const messagePort = this.resolveMessagePort();
    if (!messagePort) throw new Error('MessageService is not resolvable; AI replies are disabled');
    await messagePort.sendText(sessionId, { chatId, text });
  }

  private resolveMessagePort(): PluginMessagePort | undefined {
    if (!this.messagePort) {
      try {
        // Resolved lazily, exactly like AutomationRulesService: a value-import of MessageService
        // here would close the module cycle, and by send time every module is loaded.
        this.messagePort = this.moduleRef?.get<typeof PLUGIN_MESSAGE_PORT, PluginMessagePort>(PLUGIN_MESSAGE_PORT, {
          strict: false,
        });
      } catch (error) {
        this.logger.warn('MessageService is not resolvable; AI replies are disabled', {
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    }
    return this.messagePort;
  }
}
