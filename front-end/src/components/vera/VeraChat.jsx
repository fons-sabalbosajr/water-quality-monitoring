// VERA, the assistant: a floating launcher and a chat window (a bottom sheet on a
// phone). The mark is the animated dotted flame, and a beam runs round the
// launcher's rounded edge. The flame's state follows what VERA is doing: burning
// at rest, listening while you type, thinking, searching and working while an
// answer is on its way. Colours follow the app's light or dark mode.
//
// Two variants:
//   staff  (default)  signed in. Answers come from /api/vera/chat, with figures
//                     computed from the stored monitoring data. Data changes
//                     arrive as proposals shown as confirmation cards, applied only
//                     through /api/vera/actions/confirm.
//   public            the public pages. A much narrower knowledge base, with no
//                     data and no account lookups. The server refuses those.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Grid, Popover } from 'antd';
import {
  CheckOutlined, CloseOutlined, DeleteOutlined, DownOutlined, EditOutlined, MessageOutlined,
  MinusOutlined, QuestionCircleOutlined, ReloadOutlined, RightOutlined, SendOutlined, WarningOutlined,
} from '@ant-design/icons';
import { animate, utils } from 'animejs';
import api from '../../api/axios';
import encryptedStorage from '../../utils/encryptedStorage';
import { useAuth } from '../../context/authStore';
import { useTheme } from '../../context/themeStore';
import { logActivity } from '../../utils/appLog';
import { revalidateYear } from '../../utils/wqmSheets';
import { VeraEdgeBeam, VeraFlame } from './VeraMark';
import VeraMessage from './VeraMessage';
import './VeraChat.css';

const STORAGE_KEY = 'vera_chat_history';
const MODEL_KEY = 'wqm.vera.model';
const AUTO = 'auto';
const MAX_STORED = 30;
const HISTORY_TURNS = 8;
const NUDGE_TTL_MS = 11000;
// The server gives a model up to 57 seconds, then answers. A little longer here.
const REQUEST_TIMEOUT_MS = 62000;

const prefersReducedMotion = () => {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

// Contextual feature nudges keyed by the current view. Guidance only.
const CONTEXT_NUDGES = {
  dashboard: 'Want a quick read of this year? Ask me which waterbodies have the most guideline failures.',
  'visualization:forecast': 'I can forecast any parameter at any station. Just name the waterbody, station and parameter.',
  'visualization:heatmap': 'I can rank stations by any parameter, or list the readings behind a hot spot.',
  waterbody: 'Ask me about this waterbody: latest readings, exceedances, or a multi-year comparison.',
  'tabular-2026': "Need to fix a value? Tell me the station, parameter, month and new value and I'll prepare it for you to confirm.",
};

const ABOUT_TEXT = "I'm VERA, the Virtual Environmental Response Assistant for the EMB Region III Water Quality Monitoring System.\n\n- I look up readings, guideline exceedances and multi-year trends from the stored monitoring data.\n- I forecast parameters with the same engine and horizon as the dashboards.\n- For administrators, I prepare data changes (readings, sampling dates, stations). Nothing is saved until you click **Confirm**.\n\nEvery figure I give comes from the database, not from memory.";

const newId = () => `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const readStored = () => {
  try {
    const parsed = encryptedStorage.session.getItem(STORAGE_KEY);
    return Array.isArray(parsed) ? parsed.slice(-MAX_STORED) : [];
  } catch {
    return [];
  }
};

/**
 * A new answer types itself out, about two seconds whatever its length, with a
 * caret, then stays put. A click shows it whole at once; with reduced motion it
 * is whole from the start. Never cut inside **bold** or `code`.
 */
function TypedAnswer({ text, onTick, onDone }) {
  const full = String(text || '');
  const [shownChars, setShownChars] = useState(() => (prefersReducedMotion() ? full.length : 0));
  const done = shownChars >= full.length;
  useEffect(() => {
    if (done) {
      onDone?.();
      return undefined;
    }
    const step = Math.max(2, Math.ceil(full.length / 120));
    const id = setInterval(() => {
      setShownChars((n) => Math.min(full.length, n + step));
      onTick?.();
    }, 16);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, full]);
  let shown = full.slice(0, shownChars);
  if (!done) {
    if ((shown.match(/\*\*/g) || []).length % 2) shown = shown.slice(0, shown.lastIndexOf('**'));
    if ((shown.match(/`/g) || []).length % 2) shown = shown.slice(0, shown.lastIndexOf('`'));
  }
  return (
    <div onClick={() => setShownChars(full.length)} className={done ? undefined : 'vera-typing'} title={done ? undefined : 'Click to show it all'}>
      <VeraMessage content={shown} />
    </div>
  );
}

// ── The model chosen for the chat (developers and administrators) ────────────
/** "4h 12m", "38m", "under a minute". */
const untilText = (at, now) => {
  const ms = new Date(at).getTime() - now;
  if (!Number.isFinite(ms)) return '';
  if (ms <= 60 * 1000) return 'under a minute';
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.round((ms % 3600000) / 60000);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
};

/** "gemini-2.5-flash" → "Gemini 2.5 Flash", "openai/gpt-oss-120b" → "GPT-OSS 120B". */
const modelName = (id = '') => {
  const words = [];
  for (const word of String(id).split('/').pop().split('-')) {
    if (/^\d{8}$/.test(word)) continue;
    const last = words[words.length - 1];
    if (/^\d{1,2}$/.test(word) && /^\d+$/.test(last || '')) words[words.length - 1] = `${last}.${word}`;
    else words.push(word);
  }
  return words
    .map((w) => (/^(gpt|oss)$/i.test(w) || /^\d+[bm]$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
    .replace('GPT OSS', 'GPT-OSS');
};

const purposeOf = (model) => {
  const what = model.light ? 'Fastest' : model.paid ? 'Most capable' : 'Everyday';
  return model.paid ? `${what} · paid` : what;
};

const usedUp = (model, now) => Boolean(model?.usedUpUntil && new Date(model.usedUpUntil).getTime() > now);
const unavailable = (model, now) => model.status === 'resting' || usedUp(model, now);

/** How a model stands now: used up or resting and until when, or what is left and when it resets. */
const usageOf = (model, now) => {
  if (usedUp(model, now)) return `Used up · back in ${untilText(model.usedUpUntil, now)}`;
  if (model.status === 'resting') return `Resting · back in ${untilText(model.restingUntil, now)}`;
  const parts = [model.left != null ? `${model.left}% left` : model.limit ? `${model.today?.calls || 0}/${model.limit}` : `${model.today?.calls || 0} today`];
  if (model.resetIn) parts.push(`resets ${model.resetIn}`);
  else if (model.resetsAt) parts.push(`resets ${untilText(model.resetsAt, now)}`);
  return parts.join(' · ');
};

const FIRST_MODELS = 3;

/** Auto, the first models, "More models" for the rest; a tick on the chosen one. */
function ModelMenu({ name, models, value, clock, onPick, onClose }) {
  const listRef = useRef(null);
  const first = models.slice(0, FIRST_MODELS);
  const more = models.slice(FIRST_MODELS);
  const [showMore, setShowMore] = useState(() => more.some((m) => m.id === value));

  useEffect(() => {
    const list = listRef.current;
    (list?.querySelector('[aria-checked="true"]') || list?.querySelector('button:not(:disabled)'))?.focus();
  }, []);

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      // The chat window closes on Escape too: only the menu closes here.
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...listRef.current.querySelectorAll('button:not(:disabled)')];
    const at = items.indexOf(document.activeElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const item = (id, title, purpose, usage, off = false) => (
    <button
      key={id}
      type="button"
      role="menuitemradio"
      aria-checked={value === id}
      disabled={off}
      className={`vera-model-item${value === id ? ' is-on' : ''}${off ? ' is-off' : ''}`}
      onClick={() => onPick(id)}
    >
      <span className="vera-model-item__text">
        <span className="vera-model-item__name">{title}</span>
        <span className="vera-model-item__purpose">{purpose}</span>
        {usage ? <span className="vera-model-item__usage">{usage}</span> : null}
      </span>
      <span className="vera-model-item__tick" aria-hidden>{value === id ? <CheckOutlined /> : null}</span>
    </button>
  );
  const modelItem = (m) => item(m.id, modelName(m.model), purposeOf(m), usageOf(m, clock), unavailable(m, clock));

  return (
    <div className="vera-model-menu" role="menu" aria-label="Model" ref={listRef} onKeyDown={onKeyDown}>
      {item(AUTO, 'Auto', `${name} picks for each question`, '')}
      {first.map(modelItem)}
      {more.length > 0 && (
        <>
          <div className="vera-model-menu__rule" role="separator" />
          <button type="button" className="vera-model-more" aria-expanded={showMore} onClick={() => setShowMore((s) => !s)}>
            <span>More models</span>
            <RightOutlined className={`vera-model-more__chev${showMore ? ' is-open' : ''}`} />
          </button>
          {showMore && more.map(modelItem)}
        </>
      )}
    </div>
  );
}

export default function VeraChat({ variant = 'staff', activeMenu = '' }) {
  const isPublic = variant === 'public';
  const { user } = useAuth();
  const { theme } = useTheme();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.sm === false;

  const [status, setStatus] = useState(null);
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [messages, setMessages] = useState(() => (isPublic ? [] : readStored()));
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [thinkStage, setThinkStage] = useState(0);
  const [focused, setFocused] = useState(false);
  const [nudge, setNudge] = useState(null);

  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const launcherRef = useRef(null);
  const dockRef = useRef(null);
  const nudgeRef = useRef(null);
  const nudgeTimerRef = useRef(null);
  const abortRef = useRef(null);
  const abortReasonRef = useRef(null);
  const lastUserTextRef = useRef('');

  const name = status?.name || 'VERA';

  // The status decides whether the launcher shows at all, so it loads on mount.
  useEffect(() => {
    let cancelled = false;
    api.get(isPublic ? '/vera/public-status' : '/vera/status')
      .then(({ data }) => { if (!cancelled) setStatus(data || { enabled: false }); })
      // No assistant, quietly: never an error banner for an optional feature.
      .catch(() => { if (!cancelled) setStatus({ enabled: false }); });
    return () => { cancelled = true; };
  }, [isPublic]);

  useEffect(() => {
    if (isPublic) return;
    try {
      // A restored answer shows whole: it does not type itself out again.
      encryptedStorage.session.setItem(STORAGE_KEY, messages.slice(-MAX_STORED).map((m) => ({ ...m, typing: false })));
    } catch { /* ignore */ }
  }, [isPublic, messages]);

  // ── Model choice ──
  const [chatModels, setChatModels] = useState({ choice: false, models: [] });
  const [modelChoice, setModelChoice] = useState(() => {
    try {
      return localStorage.getItem(MODEL_KEY) || AUTO;
    } catch {
      return AUTO;
    }
  });
  const [clock, setClock] = useState(() => Date.now());
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const chooseModel = (id) => {
    setModelChoice(id);
    setModelMenuOpen(false);
    inputRef.current?.focus();
    try {
      localStorage.setItem(MODEL_KEY, id);
    } catch { /* private window: chosen for this visit only */ }
  };
  const loadModels = useCallback(async () => {
    if (isPublic || !status?.modelAvailable) return;
    try {
      const { data } = await api.get('/vera/chat-models');
      setChatModels({ choice: Boolean(data?.choice), models: data?.models || [] });
      setClock(Date.now());
    } catch {
      setChatModels({ choice: false, models: [] });
    }
  }, [isPublic, status?.modelAvailable]);
  useEffect(() => {
    if (!open || isPublic) return undefined;
    loadModels();
    const reload = setInterval(loadModels, 30000);
    const tick = setInterval(() => setClock(Date.now()), 15000);
    return () => {
      clearInterval(reload);
      clearInterval(tick);
    };
  }, [open, isPublic, loadModels]);
  const picked = chatModels.models.find((m) => m.id === modelChoice) || null;
  const chosen = picked && !usedUp(picked, clock) ? picked : null;
  const modelId = chatModels.choice && chosen ? chosen.id : AUTO;

  // ── Thinking and the flame ──
  const thinkingMessages = useMemo(() => (isPublic
    ? [`${name} is thinking…`, `${name} is checking the help library…`, `${name} is preparing the answer…`]
    : [`${name} is thinking…`, `${name} is checking the monitoring data…`, `${name} is preparing the answer…`]), [isPublic, name]);
  useEffect(() => {
    if (!sending) return undefined;
    const id = setInterval(() => setThinkStage((s) => (s + 1) % thinkingMessages.length), 2200);
    return () => {
      clearInterval(id);
      setThinkStage(0);
    };
  }, [sending, thinkingMessages.length]);

  const answering = messages.some((m) => m.typing);
  const flameState = sending
    ? ['thinking', 'searching', 'working'][thinkStage % 3]
    : answering
      ? 'working'
      : focused && draft.trim()
        ? 'listening'
        : 'burning';

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);
  useEffect(() => {
    if (open && !minimized) scrollToEnd();
  }, [open, minimized, messages, sending, scrollToEnd]);

  useEffect(() => {
    if (!open || minimized) return undefined;
    const t = setTimeout(() => inputRef.current?.focus?.(), 120);
    return () => clearTimeout(t);
  }, [open, minimized]);

  // ── Nudges (staff) ──
  const showNudge = useCallback((id, text, cta) => {
    if (!id || !text) return;
    const key = `vera_nudge_${id}`;
    try { if (encryptedStorage.session.getItem(key)) return; } catch { /* ignore */ }
    try { encryptedStorage.session.setItem(key, '1'); } catch { /* ignore */ }
    setNudge({ id, text, cta });
    if (nudgeTimerRef.current) clearTimeout(nudgeTimerRef.current);
    nudgeTimerRef.current = setTimeout(() => setNudge(null), NUDGE_TTL_MS);
  }, []);
  const dismissNudge = useCallback(() => {
    if (nudgeTimerRef.current) clearTimeout(nudgeTimerRef.current);
    setNudge(null);
  }, []);
  useEffect(() => {
    if (isPublic) return undefined;
    const onNudge = (e) => { const d = e?.detail || {}; showNudge(d.id, d.text, d.cta); };
    window.addEventListener('vera:nudge', onNudge);
    return () => window.removeEventListener('vera:nudge', onNudge);
  }, [isPublic, showNudge]);
  const enabled = Boolean(status?.enabled);
  useEffect(() => {
    if (isPublic || open || !activeMenu || !enabled) return undefined;
    const text = CONTEXT_NUDGES[activeMenu];
    if (!text) return undefined;
    const t = setTimeout(() => showNudge(`ctx_${activeMenu}`, text, true), 1400);
    return () => clearTimeout(t);
  }, [isPublic, activeMenu, open, enabled, showNudge]);
  useEffect(() => { if (open) dismissNudge(); }, [open, dismissNudge]);
  useEffect(() => () => { if (nudgeTimerRef.current) clearTimeout(nudgeTimerRef.current); }, []);
  useEffect(() => {
    if (!nudge || prefersReducedMotion()) return undefined;
    const created = [];
    const clean = (self) => { try { utils.cleanInlineStyles(self); } catch { /* ignore */ } };
    if (nudgeRef.current) created.push(animate(nudgeRef.current, { opacity: [0, 1], translateY: [10, 0], scale: [0.94, 1], duration: 360, ease: 'outBack', onComplete: clean }));
    if (dockRef.current) created.push(animate(dockRef.current, { translateY: [0, -5], duration: 900, ease: 'inOutSine', loop: 4, alternate: true, onComplete: clean }));
    return () => created.forEach((a) => { try { a.pause?.(); a.revert?.(); } catch { /* ignore */ } });
  }, [nudge]);

  const closeWindow = useCallback(() => {
    setOpen(false);
    setMinimized(false);
    if (abortRef.current) abortRef.current.abort();
    // Focus back to the launcher, so keyboard users are not stranded.
    requestAnimationFrame(() => launcherRef.current?.focus?.());
  }, []);

  // ── Asking ──
  const runRequest = useCallback(async (text, prior) => {
    setSending(true);
    abortReasonRef.current = null;
    const history = prior
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.source !== 'error' && m.source !== 'about')
      .slice(-HISTORY_TURNS)
      .map((m) => ({ role: m.role, content: m.content }));
    const controller = new AbortController();
    abortRef.current = controller;
    const timeout = setTimeout(() => { abortReasonRef.current = 'timeout'; controller.abort(); }, REQUEST_TIMEOUT_MS);
    try {
      const { data = {} } = await api.post(
        isPublic ? '/vera/public-chat' : '/vera/chat',
        { message: text, history, page: activeMenu, ...(!isPublic && modelId !== AUTO ? { model: modelId } : {}) },
        { signal: controller.signal, timeout: REQUEST_TIMEOUT_MS + 3000 },
      );
      if (data.ok && data.answer) {
        setMessages((prev) => [...prev, {
          id: newId(),
          role: 'assistant',
          content: data.answer,
          source: data.source,
          notice: data.notice,
          model: data.model || null,
          modelNote: data.modelNote || null,
          typing: true,
          actions: (data.actions || []).map((action) => ({ ...action, state: 'pending' })),
        }]);
      } else {
        setMessages((prev) => [...prev, { id: newId(), role: 'assistant', content: data.message || `Sorry, ${name} couldn't answer that right now.`, source: 'error', retry: true }]);
      }
      if (chatModels.choice) loadModels();
    } catch (err) {
      const canceled = err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError';
      const byUser = abortReasonRef.current === 'user';
      setMessages((prev) => [...prev, {
        id: newId(),
        role: 'assistant',
        content: byUser
          ? "Request cancelled. Ask me anything whenever you're ready."
          : err?.response?.data?.message || (canceled ? 'That request took too long and was stopped. You can retry.' : "I'm having trouble reaching the assistant service. You can retry."),
        source: 'error',
        retry: !byUser && err?.response?.status !== 429,
      }]);
    } finally {
      clearTimeout(timeout);
      abortRef.current = null;
      abortReasonRef.current = null;
      setSending(false);
      requestAnimationFrame(() => inputRef.current?.focus?.());
    }
  }, [isPublic, activeMenu, modelId, name, chatModels.choice, loadModels]);

  const send = useCallback((raw) => {
    const text = String(raw ?? draft).trim().slice(0, status?.maxInputChars || 1000);
    if (!text || sending) return;
    lastUserTextRef.current = text;
    const prior = messages;
    setMessages((prev) => [...prev, { id: newId(), role: 'user', content: text }]);
    setDraft('');
    runRequest(text, prior);
  }, [draft, status?.maxInputChars, sending, messages, runRequest]);

  // A screen can open the chat, optionally with a question:
  // window.dispatchEvent(new CustomEvent('vera:open', { detail: { ask } }))
  const [asked, setAsked] = useState(null);
  useEffect(() => {
    if (isPublic) return undefined;
    const onOpen = (event) => {
      setOpen(true);
      setMinimized(false);
      const question = String(event?.detail?.ask || '').trim();
      if (question) setAsked(question);
    };
    window.addEventListener('vera:open', onOpen);
    return () => window.removeEventListener('vera:open', onOpen);
  }, [isPublic]);
  useEffect(() => {
    if (!asked || sending || !enabled) return;
    setAsked(null);
    send(asked);
  }, [asked, sending, enabled, send]);

  const retryLast = useCallback(() => {
    const text = lastUserTextRef.current;
    if (!text || sending) return;
    const trimmed = messages.length && messages[messages.length - 1].source === 'error' ? messages.slice(0, -1) : messages;
    setMessages(trimmed);
    runRequest(text, trimmed.slice(0, -1));
  }, [sending, messages, runRequest]);

  const cancelRequest = useCallback(() => {
    if (abortRef.current) {
      abortReasonRef.current = 'user';
      abortRef.current.abort();
    }
  }, []);

  const clearChat = useCallback(() => {
    if (abortRef.current) abortRef.current.abort();
    setMessages([]);
    try { encryptedStorage.session.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }, []);

  // ── Confirm-before-save ──
  const setActionState = useCallback((messageId, token, patch) => {
    setMessages((prev) => prev.map((m) => (m.id !== messageId ? m : {
      ...m,
      actions: (m.actions || []).map((a) => (a.token === token ? { ...a, ...patch } : a)),
    })));
  }, []);

  // Apply a proposal, then pull the new version of that year into every view.
  const confirmAction = useCallback(async (messageId, action) => {
    setActionState(messageId, action.token, { state: 'applying', error: '' });
    try {
      const { data } = await api.post('/vera/actions/confirm', { token: action.token });
      await revalidateYear(data.year, { force: true });
      setActionState(messageId, action.token, { state: 'applied' });
      logActivity('VERA applied change', { year: data.year, change: action.summary }, user);
    } catch (err) {
      setActionState(messageId, action.token, { state: 'failed', error: err?.response?.data?.message || 'The change could not be applied.' });
    }
  }, [setActionState, user]);

  if (!enabled) return null;

  const starters = Array.isArray(status.starterQuestions) ? status.starterQuestions : [];
  const showGreeting = messages.length === 0;
  const modelOn = Boolean(status.modelAvailable);
  const openChat = () => {
    setOpen(true);
    setMinimized(false);
  };

  return (
    <div className="vera-root" data-theme={theme}>
      {!open && nudge && (
        <div className="vera-nudge" ref={nudgeRef} role="status">
          <button type="button" className="vera-nudge__close" aria-label="Dismiss" onClick={dismissNudge}>×</button>
          <VeraFlame size={32} state="breathing" theme={theme} label="" />
          <div className="vera-nudge__body">
            <p className="vera-nudge__text">{nudge.text}</p>
            {nudge.cta && (
              <button type="button" className="vera-nudge__cta" onClick={() => { dismissNudge(); openChat(); }}>Yes, guide me</button>
            )}
          </div>
        </div>
      )}

      {!open && (
        <div className="vera-launcher-dock" ref={dockRef}>
          <button
            type="button"
            ref={launcherRef}
            className="vera-launcher"
            aria-label={`Open ${name}, the ${status.fullName || 'assistant'}`}
            onClick={openChat}
          >
            <VeraEdgeBeam theme={theme} speed={0.8} />
            <VeraFlame size={isMobile ? 40 : 36} state="burning" theme={theme} glow={false} label="" />
            <span className="vera-launcher__text">
              <span className="vera-launcher__label">Ask {name}</span>
              <span className="vera-launcher__sub">
                {isPublic ? 'Sign-in and account help' : modelOn ? 'Your water quality assistant' : 'Data assistant'}
              </span>
            </span>
          </button>
        </div>
      )}

      {open && (
        <section
          className={['vera-window', minimized ? 'vera-window--min' : '', isMobile ? 'vera-window--mobile' : ''].filter(Boolean).join(' ')}
          role="dialog"
          aria-label={`${name} assistant chat`}
          onKeyDown={(e) => { if (e.key === 'Escape') closeWindow(); }}
        >
          <header className="vera-header">
            <div className="vera-header__id">
              <span className="vera-header__mark"><VeraFlame size={34} state={flameState} theme={theme} label="" /></span>
              <div className="vera-header__text">
                <div className="vera-header__name">{name}</div>
                <div className="vera-header__sub">
                  <span className={`vera-status-dot vera-status-dot--${sending ? 'busy' : modelOn ? 'online' : 'lite'}`} />
                  {sending ? 'Answering…' : modelOn ? 'Online' : isPublic ? 'Online · Help library' : 'Online · Data assistant'}
                </div>
              </div>
            </div>
            <div className="vera-header__actions">
              {!isPublic && (
                <button
                  type="button"
                  className="vera-icon-btn"
                  aria-label={`About ${name}`}
                  title={`About ${name}`}
                  onClick={() => setMessages((prev) => [...prev, { id: newId(), role: 'assistant', content: ABOUT_TEXT, source: 'about' }])}
                >
                  <QuestionCircleOutlined />
                </button>
              )}
              <button
                type="button"
                className="vera-icon-btn"
                aria-label={minimized ? 'Expand chat' : 'Minimize chat'}
                title={minimized ? 'Expand' : 'Minimize'}
                onClick={() => setMinimized((m) => !m)}
              >
                <MinusOutlined />
              </button>
              <button type="button" className="vera-icon-btn" aria-label="Close chat" title="Close" onClick={closeWindow}>
                <CloseOutlined />
              </button>
            </div>
          </header>

          {!minimized && (
            <>
              <div className="vera-fullname">{status.fullName}</div>

              <div className="vera-messages" ref={scrollRef} aria-live="polite">
                {showGreeting && (
                  <div className="vera-msg vera-msg--assistant">
                    <div className="vera-bubble"><VeraMessage content={status.greeting} /></div>
                  </div>
                )}

                {messages.map((m) => (
                  <div key={m.id} className={`vera-msg vera-msg--${m.role === 'user' ? 'user' : 'assistant'}`}>
                    <div className={`vera-bubble${m.source === 'error' ? ' vera-bubble--error' : ''}${m.role === 'assistant' && m.source !== 'error' ? ' vera-bubble--rich' : ''}`}>
                      {m.role === 'user' ? <span>{m.content}</span> : (
                        <>
                          {m.source === 'error' ? <WarningOutlined style={{ marginRight: 6 }} /> : null}
                          {m.typing ? (
                            <TypedAnswer
                              text={m.content}
                              onTick={scrollToEnd}
                              onDone={() => setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, typing: false } : x)))}
                            />
                          ) : m.source === 'error' ? <span>{m.content}</span> : <VeraMessage content={m.content} />}
                          {m.notice ? <div className="vera-notice">{m.notice}</div> : null}
                          {m.modelNote ? <div className="vera-notice">{m.modelNote}</div> : null}
                          {m.model && !m.typing ? <div className="vera-answered-by">by {modelName(m.model)}</div> : null}
                          {/* Not until the answer has finished: a change is confirmed after reading it. */}
                          {!m.typing && (m.actions || []).map((action) => (
                            <div key={action.token} className={`vera-action vera-action--${action.state}`}>
                              <div className="vera-action__title"><EditOutlined /> Proposed change</div>
                              <div className="vera-action__summary">{action.summary}</div>
                              {action.state === 'pending' && (
                                <div className="vera-action__btns">
                                  <button type="button" className="vera-action__confirm" onClick={() => confirmAction(m.id, action)}>
                                    <CheckOutlined /> Confirm
                                  </button>
                                  <button type="button" className="vera-action__discard" onClick={() => setActionState(m.id, action.token, { state: 'discarded' })}>
                                    Discard
                                  </button>
                                </div>
                              )}
                              {action.state === 'applying' && <div className="vera-action__note">Applying…</div>}
                              {action.state === 'applied' && <div className="vera-action__note vera-action__note--ok"><CheckOutlined /> Saved. Every dashboard now shows it.</div>}
                              {action.state === 'discarded' && <div className="vera-action__note">Discarded. Nothing was changed.</div>}
                              {action.state === 'failed' && <div className="vera-action__note vera-action__note--err">{action.error}</div>}
                            </div>
                          ))}
                          {m.retry && !sending ? (
                            <button type="button" className="vera-retry-btn" onClick={retryLast}><ReloadOutlined /> Retry</button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                ))}

                {sending && (
                  <div className="vera-msg vera-msg--assistant">
                    <div className="vera-bubble vera-thinking" aria-live="assertive">
                      <VeraFlame size={26} state={flameState} theme={theme} label="" className="vera-thinking__mark" />
                      <span className="vera-thinking__text">{thinkingMessages[thinkStage]}</span>
                      <button type="button" className="vera-cancel-btn" onClick={cancelRequest} aria-label="Cancel request">Cancel</button>
                    </div>
                  </div>
                )}

                {showGreeting && starters.length > 0 && (
                  <div className="vera-starters">
                    <div className="vera-starters__label">Try asking:</div>
                    {starters.map((question) => (
                      <button key={question} type="button" className="vera-starter-chip" onClick={() => send(question)} disabled={sending}>
                        {question}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {messages.length > 0 && (
                <div className="vera-quick-actions">
                  <button type="button" className="vera-quick-btn vera-quick-btn--clear" onClick={clearChat} disabled={sending}>
                    <DeleteOutlined /> Clear
                  </button>
                </div>
              )}

              <form className="vera-input-row" onSubmit={(e) => { e.preventDefault(); send(); }}>
                <textarea
                  ref={inputRef}
                  className="vera-input"
                  value={draft}
                  maxLength={status.maxInputChars || 1000}
                  rows={1}
                  placeholder={isPublic ? `Ask ${name} about signing in…` : `Ask ${name} about water quality…`}
                  aria-label={`Message to ${name}`}
                  onChange={(e) => setDraft(e.target.value)}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      send();
                    }
                  }}
                />
                {chatModels.choice && chatModels.models.length > 0 && (
                  <Popover
                    open={modelMenuOpen}
                    onOpenChange={setModelMenuOpen}
                    trigger="click"
                    placement="topRight"
                    arrow={false}
                    rootClassName="vera-model-pop"
                    getPopupContainer={(node) => node.closest('.vera-window') || document.body}
                    destroyOnHidden
                    content={<ModelMenu name={name} models={chatModels.models} value={modelId} clock={clock} onPick={chooseModel} onClose={() => setModelMenuOpen(false)} />}
                  >
                    <button
                      type="button"
                      className="vera-model-switch"
                      aria-haspopup="menu"
                      aria-expanded={modelMenuOpen}
                      aria-label={`Model: ${chosen ? modelName(chosen.model) : 'Auto'}`}
                      title={chosen ? usageOf(chosen, clock) : picked ? `${modelName(picked.model)} is used up · ${name} picks until it resets` : `${name} picks for each question`}
                    >
                      {chosen?.status === 'resting' || (picked && !chosen) ? <i className="vera-model-switch__dot" aria-hidden /> : null}
                      <span className="vera-model-switch__name">{chosen ? modelName(chosen.model) : 'Auto'}</span>
                      <DownOutlined className="vera-model-switch__chev" />
                    </button>
                  </Popover>
                )}
                <button type="submit" className="vera-send-btn" aria-label="Send message" disabled={!draft.trim() || sending}>
                  <SendOutlined />
                </button>
              </form>

              <div className="vera-disclaimer">
                <MessageOutlined />
                <span>
                  {isPublic
                    ? `${name} can't see any account. Ask the office about yours.`
                    : 'Figures come from the stored monitoring data. Changes apply only after you confirm.'}
                </span>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
