import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Send,
  Sparkles,
  Loader2,
  AlertCircle,
  MessageSquare,
  Plus,
  Trash2,
  User,
  Bot,
  Pencil,
  Check,
  X,
} from 'lucide-react';
import type { AiComposeSession } from '../services/api';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRole } from '../hooks/useRole';
import { useToast } from '../hooks/useToast';
import {
  useAiComposeQuery,
  useAiComposeDraftMutation,
  useAiComposeEditMutation,
  useAiComposeSendMutation,
  useAiComposeDeleteMutation,
  useSessionsQuery,
} from '../hooks/queries';
import { PageHeader } from '../components/PageHeader';
import './AiCompose.css';

const formatWhen = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
};

/** Machine code the service answers with when an instruction names no phone number. */
const RECIPIENT_NOT_FOUND = 'RECIPIENT_NOT_FOUND';

export function AiCompose() {
  const { t } = useTranslation();
  useDocumentTitle(t('compose.title'));
  const { canWrite } = useRole();
  const toast = useToast();

  const draftMutation = useAiComposeDraftMutation();
  const editMutation = useAiComposeEditMutation();
  const sendMutation = useAiComposeSendMutation();
  const deleteMutation = useAiComposeDeleteMutation();

  const { data: sessions = [] } = useAiComposeQuery();
  const { data: allSessions = [] } = useSessionsQuery();
  // Only a connected account can send, so the composer is scoped to ready sessions.
  const readySessions = allSessions.filter(s => s.status === 'ready');

  // The conversation in progress. Null means "new message" — the list on the left is the history.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState('');
  const [intent, setIntent] = useState('');
  const [draftText, setDraftText] = useState('');
  const [editingDraft, setEditingDraft] = useState(false);
  // An instruction that named no phone number. Kept inline rather than as a toast: the fix is to
  // edit the sentence right there, and a toast that disappears cannot be acted on. Cleared as soon
  // as the text changes, so it never sits there contradicting what the operator has since typed.
  const [recipientError, setRecipientError] = useState(false);

  const active: AiComposeSession | null = activeId ? (sessions.find(s => s.id === activeId) ?? null) : null;

  const resetForm = () => {
    setActiveId(null);
    setIntent('');
    setDraftText('');
    setEditingDraft(false);
    setRecipientError(false);
  };

  const openSession = (s: AiComposeSession) => {
    setActiveId(s.id);
    setSessionId(s.sessionId);
    setIntent('');
    setDraftText(s.draft);
    setEditingDraft(false);
    setRecipientError(false);
  };

  // Refine when a conversation is open, start fresh otherwise. This is the whole point of the
  // composer: each instruction revises the SAME draft instead of producing a new one. The recipient
  // is never sent: a new session reads it out of the sentence, a refine keeps the one it has.
  const handleDraft = async () => {
    if (!sessionId || !intent.trim()) return;
    setRecipientError(false);
    try {
      const result = await draftMutation.mutateAsync({
        ...(activeId ? { id: activeId } : {}),
        sessionId,
        intent: intent.trim(),
      });
      setActiveId(result.id);
      setDraftText(result.draft);
      setIntent('');
      setEditingDraft(false);
      toast.success(t('compose.toasts.drafted'));
    } catch (err) {
      if ((err as { code?: string }).code === RECIPIENT_NOT_FOUND) {
        setRecipientError(true);
        return;
      }
      toast.error(t('compose.toasts.draftFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }));
    }
  };

  const handleSaveEdit = async () => {
    if (!activeId || !draftText.trim()) return;
    try {
      await editMutation.mutateAsync({ id: activeId, draft: draftText.trim() });
      setEditingDraft(false);
      toast.success(t('compose.toasts.editSaved'));
    } catch (err) {
      toast.error(t('compose.toasts.editFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }));
    }
  };

  const handleSend = async () => {
    if (!activeId || !active) return;
    // An unsaved hand-edit would otherwise be silently dropped — the server holds the old text.
    if (editingDraft && draftText.trim() !== active.draft) {
      try {
        await editMutation.mutateAsync({ id: activeId, draft: draftText.trim() });
      } catch (err) {
        toast.error(t('compose.toasts.editFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }));
        return;
      }
    }
    try {
      const result = await sendMutation.mutateAsync(activeId);
      if (result.status === 'failed') {
        toast.error(t('compose.toasts.sendFailed', { message: result.sendError ?? t('common.unknownError') }));
      } else {
        toast.success(t('compose.toasts.sent'));
      }
    } catch (err) {
      toast.error(t('compose.toasts.sendFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteMutation.mutateAsync(id);
      if (activeId === id) resetForm();
      toast.success(t('compose.toasts.deleted'));
    } catch (err) {
      toast.error(t('compose.toasts.deleteFailed', { message: err instanceof Error ? err.message : t('common.unknownError') }));
    }
  };

  const sending = sendMutation.isPending;
  const busy = draftMutation.isPending || sending;
  const hasDraft = Boolean(draftText.trim());
  // Sending is a real send: it waits out the anti-spam delay, so the button must not be re-clickable.
  const canSend = Boolean(activeId) && hasDraft && canWrite && !busy && active?.status !== 'sent' && active?.status !== 'sending';

  return (
    <div className="ai-compose-page">
      <PageHeader title={t('compose.title')} subtitle={t('compose.subtitle')} />

      {readySessions.length === 0 ? (
        <div className="empty-table-state">
          <AlertCircle size={48} strokeWidth={1} />
          <h3>{t('compose.noSession.title')}</h3>
          <p>{t('compose.noSession.description')}</p>
        </div>
      ) : (
        <div className="compose-layout">
          {/* ── History rail ── */}
          <aside className="compose-sidebar">
            <button className="compose-new-btn" onClick={resetForm} disabled={busy}>
              <Plus size={16} />
              {t('compose.newMessage')}
            </button>
            <div className="compose-history">
              {sessions.length === 0 ? (
                <p className="compose-history-empty">{t('compose.emptyHistory')}</p>
              ) : (
                sessions.map(s => (
                  <button
                    key={s.id}
                    className={`compose-history-item ${activeId === s.id ? 'active' : ''}`}
                    onClick={() => openSession(s)}
                  >
                    <span className="compose-history-to">
                      <User size={13} />
                      {s.targetName || s.targetPhone}
                    </span>
                    <span className="compose-history-snippet">{s.draft.slice(0, 60)}</span>
                    <span className={`compose-history-status ${s.status}`}>{t(`compose.status.${s.status}`)}</span>
                    <span
                      className="compose-history-delete"
                      role="button"
                      tabIndex={0}
                      aria-label={t('compose.actions.delete')}
                      onClick={e => {
                        e.stopPropagation();
                        if (canWrite) void handleDelete(s.id);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.stopPropagation();
                          if (canWrite) void handleDelete(s.id);
                        }
                      }}
                    >
                      <Trash2 size={13} />
                    </span>
                  </button>
                ))
              )}
            </div>
          </aside>

          {/* ── Conversation ── */}
          <section className="compose-main">
            {/* Step 1 — from which account */}
            <div className="compose-field">
              <label className="compose-label" htmlFor="compose-session">
                {t('compose.fields.session')}
              </label>
              <select
                id="compose-session"
                className="compose-input"
                value={sessionId}
                onChange={e => setSessionId(e.target.value)}
                disabled={busy}
              >
                <option value="">{t('compose.fields.sessionPlaceholder')}</option>
                {readySessions.map(s => (
                  <option key={s.id} value={s.id}>
                    {s.name || s.id}
                  </option>
                ))}
              </select>
            </div>

            {/* Step 2 — what to say. There is no recipient field: the number lives inside the
                sentence, and the service reads it back out of there (AiService.recipientFromInstruction).
                An instruction that names no number is refused before any LLM call, and the note
                below is what the operator sees when that happens. */}
            <div className="compose-field">
              <label className="compose-label" htmlFor="compose-intent">
                {activeId ? t('compose.fields.refine') : t('compose.fields.intent')}
              </label>
              <textarea
                id="compose-intent"
                className="compose-input compose-textarea"
                value={intent}
                onChange={e => {
                  setIntent(e.target.value);
                  if (recipientError) setRecipientError(false);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void handleDraft();
                }}
                placeholder={t('compose.fields.intentPlaceholder')}
                rows={3}
                aria-invalid={recipientError || undefined}
                disabled={busy}
              />
              {recipientError && (
                <p className="compose-field-error" role="alert">
                  <AlertCircle size={14} />
                  {t('compose.errors.recipientMissing')}
                </p>
              )}
              <button
                className="btn-primary compose-generate"
                onClick={handleDraft}
                disabled={busy || !sessionId || !intent.trim()}
              >
                {draftMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                {activeId ? t('compose.actions.refine') : t('compose.actions.generate')}
              </button>
            </div>

            {/* Step 3 — the draft, editable, then send */}
            {hasDraft && (
              <div className="compose-draft-block">
                <div className="compose-draft-header">
                  <span className="compose-label">
                    <Bot size={14} />
                    {t('compose.fields.draft')}
                  </span>
                  {active?.status === 'sent' && <span className="compose-sent-badge">{t('compose.status.sent')}</span>}
                  {active?.status === 'failed' && (
                    <span className="compose-failed-badge" title={active.sendError ?? ''}>
                      {t('compose.status.failed')}
                    </span>
                  )}
                </div>

                {/* The recipient was read out of the sentence, so it is shown back here for
                    confirmation before the operator approves the send. */}
                {active && (
                  <p className="compose-recipient">
                    <User size={13} />
                    <span className="compose-recipient-label">{t('compose.fields.to')}</span>
                    <span className="compose-recipient-number">
                      {active.targetName ? `${active.targetName} · ` : ''}
                      {active.targetPhone}
                    </span>
                  </p>
                )}

                {editingDraft ? (
                  <>
                    <textarea
                      className="compose-input compose-textarea compose-draft-editor"
                      // The caption above is a <span>, so it names the field only via aria-label.
                      aria-label={t('compose.fields.draft')}
                      value={draftText}
                      onChange={e => setDraftText(e.target.value)}
                      rows={4}
                      disabled={busy}
                    />
                    <div className="compose-draft-actions">
                      <button className="btn-primary" onClick={handleSaveEdit} disabled={editMutation.isPending || busy}>
                        {editMutation.isPending ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
                        {t('compose.actions.save')}
                      </button>
                      <button
                        className="btn-secondary"
                        onClick={() => {
                          setDraftText(active?.draft ?? '');
                          setEditingDraft(false);
                        }}
                        disabled={busy}
                      >
                        <X size={16} />
                        {t('compose.actions.cancel')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="compose-draft-text">{draftText}</p>
                    <div className="compose-draft-actions">
                      {canWrite && (
                        <button className="btn-secondary" onClick={() => setEditingDraft(true)} disabled={busy}>
                          <Pencil size={16} />
                          {t('compose.actions.edit')}
                        </button>
                      )}
                      <button className="btn-primary" onClick={handleSend} disabled={!canSend}>
                        {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                        {sending ? t('compose.actions.sending') : t('compose.actions.send')}
                      </button>
                    </div>
                  </>
                )}

                {/* The delay is real and visible, so it is never a surprise. */}
                {sending && <p className="compose-delay-note">{t('compose.delayNote')}</p>}
                {active?.status === 'sent' && active.sentAt && (
                  <p className="compose-sent-note">{t('compose.sentAt', { when: formatWhen(active.sentAt) })}</p>
                )}
                {active?.status === 'failed' && active.sendError && (
                  <p className="compose-error-note">{active.sendError}</p>
                )}
              </div>
            )}

            {/* The conversation so far — every instruction that shaped this draft. */}
            {active && active.revisions.length > 0 && (
              <div className="compose-revisions">
                <span className="compose-label">
                  <MessageSquare size={14} />
                  {t('compose.fields.revisions')}
                </span>
                {active.revisions.map((r, i) => (
                  <p key={`${r.at}-${i}`} className="compose-revision">
                    {r.intent}
                  </p>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
